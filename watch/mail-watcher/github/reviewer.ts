// The reviewer watch (the github-reviewer kind): its poll machinery,
// split from source.ts the way notifications.ts is. This module is the
// kind doc's home; the source class's header carries the pointer.
//
// - "github-reviewer" — one pull request by number (registered like
//   github-pr: the repo as owner/name, the ref the PR number; the
//   watch claims one owner per repo+number in its own group). What
//   wakes: the PR's timeline (GET
//   /repos/{owner}/{repo}/issues/{number}/timeline — the issues route;
//   the pulls twin 404s; verified live 2026-12: rows ascending by
//   created_at, per_page 100 honored, Link-header rel=next/rel=last
//   paging, and the page-1-plus-tail walk the reviews read performs),
//   filtered to what aimed at the token user:
//
//   - a review_requested event whose requested_reviewer is the token
//     user, or whose requested_team is a team the user belongs to —
//     the team membership case that drove the kind: a live request
//     named no individual, and the reviewer was covered only by
//     membership. The wake carries who asked (the review_requester
//     login), who or what team was asked, the first-vs-re-request
//     round where the same pass's reviews read can settle it (the
//     requested reviewer's review already in the window = a
//     re-request; a team-aimed request names no single reviewer and
//     claims no round), and the PR identity and url.
//
//   - a mentioned event naming the token user — the docs' actor
//     sentence is the pin (parse.ts's ZTimelineRow comment carries the
//     citation): the wake says the user was mentioned, and nothing of
//     the comment that did it (free text stops at the parser; the
//     event carries logins, ids, urls only).
//
//   The mail says what it is — a request or a mention, never a review
//   variant. The PR closed or merged dissolves the watch silently —
//   no terminal mail, no forget owed (the github-pr watch's terminal
//   mails; this one does not, the operator's explicit call) — the
//   dissolution read being the pulls record, the cheapest read that
//   settles both ends in one answer. The register-time baseline spends
//   the timeline's backlog; a failed register-time read stamps pending
//   with the register time and the first good read splits at it,
//   exactly like the github kinds.
//
// The identity — who "aimed at the user" means — resolves at register
// (GET /user for the login, GET /user/teams for the team match keys)
// and freezes on the row. A row that reaches a poll without it
// re-resolves lazily: once per process, cached in the source instance,
// and persisted onto the row by the source's annotate hook at the
// first marked event (the poll never writes stamps — annotate is the
// one source-to-stamp channel). The choice, against leaving such a row
// silent forever: an unresolvable identity blinds the whole kind, so
// the absence must heal, and the lazy resolve costs one read pair per
// process, not per pass. The row's own frozen set is authoritative
// when present — team changes take a re-register, the resolve-once
// rule — a cache-less row borrows the process's resolve.

import type {
  AdoptedWatch,
  Debug,
  PassContext,
  WatchCursor,
  WatchEvent,
} from "../kernel/kernel.ts";
import type { GithubPassDeps, GitHubReads } from "./reads.ts";
import {
  arrivedAfter,
  foldOf,
  parseAuthedUser,
  parseRecord,
  parseReviewRows,
  parseTeamRows,
  parseTimelineRows,
  teamKeysOf,
  type ParsedReview,
  type ParsedTimelineEvent,
} from "./parse.ts";
import {
  reviewerClosedEventOf,
  reviewerMentionEventOf,
  reviewerRequestEventOf,
  type ReviewerAim,
} from "./events.ts";

export type ReviewerDeps = GithubPassDeps & {
  identity: { login?: string; teams?: string[] };
};

type RequestRow = Extract<ParsedTimelineEvent, { kind: "request" }>;
type ParsedRecordFull = NonNullable<ReturnType<typeof parseRecord>>;

// The register-time resolve: the token user's login and team match
// keys, read once and frozen on the row (the seed carries them to the
// stamp). A read that fails is said and omitted — the PR is the
// watch's premise, not the identity, and a refusal here would gate the
// register on a read the poll can retry; the row stamps without the
// part that failed and the first poll re-resolves it.
export const reviewerIdentitySeed = async (
  reads: GitHubReads,
  debug: Debug,
  identity: { login?: string; teams?: string[] },
): Promise<{ login?: string; teams?: string[] }> => {
  const seed: { login?: string; teams?: string[] } = {};
  try {
    const login = parseAuthedUser(await reads.authedUser());
    if (login) {
      seed.login = login;
      identity.login = login;
    }
  } catch (error) {
    debug("register.identity.unread", {
      part: "login",
      error: String(error),
    });
  }
  try {
    const teams = parseTeamRows(await reads.userTeams());
    if (teams !== null) {
      seed.teams = teams;
      identity.teams = teams;
    } else {
      debug("register.identity.unread", {
        part: "teams",
        error:
          "the user-teams page named no match keys; the row carries no frozen set",
      });
    }
  } catch (error) {
    debug("register.identity.unread", {
      part: "teams",
      error: String(error),
    });
  }
  return seed;
};

// The row's identity, for a poll: the frozen cache part-wise over the
// process's resolve, reading what neither carries yet. The login is
// the match's spine — user-aimed requests, mentions, and the
// first-vs-re-request all read it — so a pass without one skips (null:
// the pass gives nothing usable, nothing takes a marker). The teams
// degrade softer: an unresolved set only suspends team-aimed matching,
// so the pass wakes on user-aimed requests and mentions while the
// team read retries on later passes; a team-aimed row takes no marker
// in between and can still wake once the set resolves.
const reviewerIdentityOf = async (
  deps: ReviewerDeps,
  watch: AdoptedWatch,
): Promise<{ login: string; teams: string[] | null } | null> => {
  const memo = deps.identity;
  if (!memo.login) {
    try {
      const login = parseAuthedUser(
        await deps.memoRead("github user", () => deps.reads.authedUser()),
      );
      if (login) memo.login = login;
    } catch (error) {
      deps.debug("reviewer.identity.unread", {
        id: watch.id,
        part: "login",
        error: String(error),
      });
    }
  }
  if (!memo.teams) {
    try {
      const teams = parseTeamRows(
        await deps.memoRead("github user teams", () => deps.reads.userTeams()),
      );
      if (teams !== null) {
        memo.teams = teams;
      } else {
        deps.debug("reviewer.identity.unread", {
          id: watch.id,
          part: "teams",
          error: "the user-teams page named no match keys",
        });
      }
    } catch (error) {
      deps.debug("reviewer.identity.unread", {
        id: watch.id,
        part: "teams",
        error: String(error),
      });
    }
  }
  const login = watch.login ?? memo.login;
  if (!login) return null;
  return { login, teams: watch.teams ?? memo.teams ?? null };
};

// The aim of a review request: the token user, a team of theirs, or
// nobody the watch covers (null — silent, and no marker taken). A row
// naming both a reviewer and a team decides on the user first. The
// team match reads the cached keys (teamKeysOf's t:/s:/n: strings);
// the label carried to the event is the row's own spelling — slug,
// then name, then the id.
const reviewerAimOf = (
  row: RequestRow,
  identity: { login: string; teams: string[] | null },
): ReviewerAim | null => {
  if (row.reviewer !== undefined && row.reviewer === identity.login) {
    return { how: "user" };
  }
  if (row.team && identity.teams) {
    const keys = teamKeysOf(row.team);
    if (keys.some((key) => identity.teams!.includes(key))) {
      // The team string prints onto the mail line (org-set text off the
      // timeline row), so it takes the control-character fold the url
      // fields take; the match keys above read the raw row.
      const team = foldOf(
        row.team.slug?.trim() ||
          row.team.name?.trim() ||
          (typeof row.team.id === "number" ? String(row.team.id) : ""),
      );
      return { how: "team", team };
    }
  }
  return null;
};

// The aims of the pass's fresh requests: the rows' ids mapped to what
// the identity covers — the only rows that can wake.
const reviewerAimsOf = (
  rows: ParsedTimelineEvent[],
  identity: { login: string; teams: string[] | null },
): Map<string, ReviewerAim> => {
  const aims = new Map<string, ReviewerAim>();
  for (const row of rows) {
    if (row.kind !== "request") continue;
    const aim = reviewerAimOf(row, identity);
    if (aim) aims.set(row.id, aim);
  }
  return aims;
};

// The first-vs-re-request round, settled only where the same read's
// reviews can settle it: a user-aimed request whose requested
// reviewer's review is already in the reviews read's window is a
// re-request; none there is a first request. A team-aimed request
// names no single reviewer and claims no round. The window limit is
// the reviews read's own (page 1 plus the Link tail): a review that
// fell off the window reads as a first request — the same named trade
// the reviews read's comment carries.
const reviewerRoundOf = (
  reviews: ParsedReview[],
  row: RequestRow,
  aim: ReviewerAim,
): "first" | "re-request" | undefined => {
  if (aim.how !== "user" || row.reviewer === undefined) return undefined;
  return reviews.some((review) => review.reviewer === row.reviewer)
    ? "re-request"
    : "first";
};

// The reviews read behind the round, taken only when a fresh
// user-aimed request needs settling — the same memo key a github-pr
// watch on the number reads. A failed read answers null: the pass
// skips and nothing takes a marker, so a request never delivers with
// an unsettled round.
const reviewerReviewsOf = async (
  deps: ReviewerDeps,
  watch: AdoptedWatch,
  pass: PassContext,
  aims: ReviewerAim[],
): Promise<ParsedReview[] | null> => {
  if (!aims.some((aim) => aim.how === "user")) return [];
  const [owner, repo] = watch.repo.split("/");
  const rows = parseReviewRows(
    await deps.memoRead(`github reviews ${watch.repo}#${watch.ref}`, () =>
      deps.reads.reviews(owner, repo, Number(watch.ref)),
    ),
  );
  if (rows === null) {
    deps.debug("reviewer.reviews.unparsed", { id: watch.id });
  }
  return rows;
};

// The wake event for one timeline row that passed the aim filter —
// the shared body of the fresh pass and the split. A request carries
// its round (settled where the reviews read can); a mention carries
// that the user was mentioned.
const reviewerWakeOf = (
  row: ParsedTimelineEvent,
  identity: { login: string },
  aims: Map<string, ReviewerAim>,
  reviews: ParsedReview[],
  pr: string,
  prUrl: string | undefined,
): WatchEvent[] => {
  if (row.kind === "request") {
    const aim = aims.get(row.id);
    if (!aim) return [];
    return [
      reviewerRequestEventOf(
        row,
        pr,
        aim,
        reviewerRoundOf(reviews, row, aim),
        prUrl,
      ),
    ];
  }
  return row.mentioned === identity.login
    ? [reviewerMentionEventOf(row, pr, prUrl)]
    : [];
};

// The open watch's fresh events: the timeline rows neither marker
// spent, filtered to the aims the identity covers — a request aimed
// elsewhere and a mention of someone else drop here without a marker,
// so the delivered map only ever grows with the wakes it carried.
const reviewerFreshEvents = async (
  deps: ReviewerDeps,
  watch: AdoptedWatch,
  cursor: WatchCursor,
  pass: PassContext,
  identity: { login: string; teams: string[] | null },
  rows: ParsedTimelineEvent[],
  prUrl: string | undefined,
): Promise<WatchEvent[] | null> => {
  const fresh = rows.filter((row) => !deps.isSpent(cursor, `t${row.id}`));
  const aims = reviewerAimsOf(fresh, identity);
  const reviews = await reviewerReviewsOf(deps, watch, pass, [
    ...aims.values(),
  ]);
  if (reviews === null) return null;
  const pr = `${watch.repo}#${watch.ref}`;
  return fresh.flatMap((row) =>
    reviewerWakeOf(row, identity, aims, reviews, pr, prUrl),
  );
};

// The baseline-pending pass's split at the register time: a waking
// candidate whose created_at is past it arrived after the watch and
// wakes (through the same aim filter); the rest is the backlog, spent
// and waking nobody. A row with no parseable time is spent; a stamp
// with no register time never reaches this split — the kernel holds it
// before polling.
const reviewerSplit = async (
  deps: ReviewerDeps,
  watch: AdoptedWatch,
  cursor: WatchCursor,
  pass: PassContext,
  identity: { login: string; teams: string[] | null },
  rows: ParsedTimelineEvent[],
  prUrl: string | undefined,
): Promise<WatchEvent[] | null> => {
  const arrived = (ts: string | undefined) =>
    arrivedAfter(ts, cursor.baselineAt);
  const waking = rows.filter(
    (row) => !deps.isSpent(cursor, `t${row.id}`) && arrived(row.createdAt),
  );
  const aims = reviewerAimsOf(waking, identity);
  const reviews = await reviewerReviewsOf(deps, watch, pass, [
    ...aims.values(),
  ]);
  if (reviews === null) return null;
  const pr = `${watch.repo}#${watch.ref}`;
  return rows.flatMap((row): WatchEvent[] => {
    if (deps.isSpent(cursor, `t${row.id}`)) return [];
    // The backlog side: spent at its marker alone — a minimal event,
    // the id the only field the spend needs, the aim playing no part
    // (pre-register rows never wake, whatever they aimed at).
    if (!arrived(row.createdAt)) {
      return [
        {
          id: `t${row.id}`,
          type: row.kind === "request" ? "review-request" : "mention",
          fields: [
            { kind: "id" as const, name: "timeline-event", value: row.id },
          ],
          baseline: true,
        },
      ];
    }
    return reviewerWakeOf(row, identity, aims, reviews, pr, prUrl);
  });
};

// The dissolution read: the pulls record is the cheapest read that
// settles both ends in one answer — state closed plus merged (the
// issues record carries the state but never merged) — and it is the
// same memo key a github-pr watch on the number reads, so a lane
// takes the record read once. The timeline itself never carries the
// merged/closed state.
const reviewerRecordOf = async (
  deps: ReviewerDeps,
  watch: AdoptedWatch,
  owner: string,
  repo: string,
  number: number,
): Promise<ParsedRecordFull | null> => {
  const recordKey = `github record pulls ${watch.repo}#${number}`;
  const record = parseRecord(
    await deps.memoRead(recordKey, () =>
      deps.reads.record(owner, repo, number, true),
    ),
    true,
  );
  if (!record) {
    deps.debug("record.unparsed", { id: watch.id, kind: watch.kind, number });
  }
  return record;
};

// The reviewer watch's pass: the pulls record first (the dissolution
// read — see reviewerRecordOf), then the identity, then the timeline.
export const reviewerPoll = async (
  deps: ReviewerDeps,
  watch: AdoptedWatch,
  cursor: WatchCursor,
  pass: PassContext,
): Promise<WatchEvent[] | null> => {
  const [owner, repo] = watch.repo.split("/");
  const number = Number(watch.ref);
  const record = await reviewerRecordOf(deps, watch, owner, repo, number);
  if (!record) return null;
  // The pending pass reads no close (the github kinds' named trade: a
  // pull request closed by then reports it on the next pass), so the
  // close check waits behind the split.
  if (!cursor.baselinePending && record.state === "closed") {
    return [reviewerClosedEventOf(record)];
  }
  const identity = await reviewerIdentityOf(deps, watch);
  if (identity === null) return null;
  const rows = parseTimelineRows(
    await deps.memoRead(`github timeline ${watch.repo}#${number}`, () =>
      deps.reads.timeline(owner, repo, number),
    ),
  );
  if (rows === null) {
    deps.debug("reviewer.timeline.unparsed", { id: watch.id, number });
    return null;
  }
  if (cursor.baselinePending) {
    return reviewerSplit(deps, watch, cursor, pass, identity, rows, record.url);
  }
  return reviewerFreshEvents(
    deps,
    watch,
    cursor,
    pass,
    identity,
    rows,
    record.url,
  );
};

// The register-time baseline spend: the timeline's rows, spent at
// their markers — the whole backlog, whether or not it would have
// matched (pre-register events never wake). The record read and its
// refusal gate stay in source.ts's readBaseline.
export const reviewerBaselineSpend = async (
  reads: GitHubReads,
  owner: string,
  repo: string,
  number: number,
): Promise<Record<string, boolean> | null> => {
  const rows = parseTimelineRows(await reads.timeline(owner, repo, number));
  if (rows === null) return null;
  return Object.fromEntries(rows.map((row) => [`t${row.id}`, true]));
};
