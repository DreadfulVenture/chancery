// The Forgejo family's wait arm (PRJ-403): the source side of
// watcher_wait_reviews — the batch entry's validation, the arm-time
// probe, and the armed row's poll helpers, beside the Forgejo source (the
// class delegates; this module holds the pure pieces).
//
// The pending signal is the reviews page the pr-reviews poll already
// reads: an unanswered review request answers as a row with state
// REQUEST_REVIEW, carrying the requested reviewer in its user field
// (verified against Forgejo's review conversion, 2026-11-28). The
// probe classifies by ids, never row order: pending iff a request
// marker's id is greater than every verdict id on the page — the
// ticket's "a REQUEST_REVIEW marker with no verdict after it". Pending
// arms a row with the whole page spent (the backlog, markers included)
// and the unanswered requests' reviewers riding it; the verdict that
// answers a request lands as a later id for the poll to wake on. The
// wake filter takes only verdict rows by those reviewers: a fresh
// REQUEST_REVIEW row is another request, not an answer, and a verdict
// by a different reviewer is not the awaited one. PENDING drafts never
// reach either classifier — the parser drops them, so a draft submitted
// later wakes under its own id.
import {
  REVIEWS_PER_READ,
  parsePullRecord,
  parseReviews,
  prLifecycle,
} from "./parse.ts";
import { LIFECYCLE, eventValue, lifecycleEventOf } from "./mail.ts";
import type {
  AdoptedWatch,
  Debug,
  PassContext,
  WaitLatestVerdict,
  WaitProbe,
  WatchCursor,
  WatchEvent,
  WatchRowSeed,
} from "../kernel/contract.ts";

// The one kind the batch tool arms; the class serves it in kinds() so
// adoption carries its rows, and watcher_register refuses it (the
// kernel's guard): a blind register would spend its baseline across a
// currently-pending review.
export const WAIT_REVIEW_KIND = "pr-review-wait";

// The states that answer a review request. A fresh REQUEST_REVIEW row
// is another request (never the answer); anything unfamiliar stays
// silent, the family's unfamiliar-state rule.
const VERDICT_STATES = new Set(["APPROVED", "REQUEST_CHANGES", "COMMENT"]);

const verdictStateOf = (state: unknown): string | null => {
  const upper = String(state ?? "")
    .trim()
    .toUpperCase();
  return VERDICT_STATES.has(upper) ? upper : null;
};

// The batch entry's validation: the wait tool's own message prefix (the
// register tool's normalize never sees a wait entry — the kernel
// refuses the kind on its path first).
export const normalizeWaitRequest = (entry: {
  repo?: unknown;
  pr?: unknown;
}): WatchRowSeed => {
  const repo = String(entry?.repo ?? "")
    .trim()
    .toLowerCase();
  if (!/^[^/]+\/[^/]+$/.test(repo)) {
    throw new Error(
      `watcher_wait_reviews: repo must be owner/name (got ${JSON.stringify(entry?.repo)})`,
    );
  }
  const ref = String(entry?.pr ?? "").trim();
  if (!/^\d+$/.test(ref)) {
    throw new Error(
      `watcher_wait_reviews: pr must be a numeric pull request index (got ${JSON.stringify(entry?.pr)})`,
    );
  }
  return { kind: WAIT_REVIEW_KIND, repo, ref, note: null };
};

// The probe's reads — the narrow slice of the Forgejo client's reads the
// arm takes: one reviews page (and the class's close read takes the
// pull record on its own pass).
type WaitReads = {
  reviewsOf: (
    owner: string,
    name: string,
    index: number,
    limit: number,
  ) => Promise<unknown>;
};

const maxIdOf = (
  reviews: Array<NonNullable<ReturnType<typeof parseReviews>>[number]>,
) =>
  reviews.length
    ? reviews.reduce((held, row) => (row.id > held.id ? row : held))
    : null;

// The arm-time classification, the ticket's rule over one parsed page:
// pending iff a request marker's id is greater than every verdict id.
// The spend map is the whole parsed page — the backlog, markers
// included; the wake arrives as a later id.
const classifyReviews = (
  reviews: Array<NonNullable<ReturnType<typeof parseReviews>>[number]>,
): WaitProbe => {
  const latest = maxIdOf(
    reviews.filter((review) => verdictStateOf(review.state) !== null),
  );
  const unanswered = reviews.filter(
    (review) =>
      typeof review.state === "string" &&
      review.state.trim().toUpperCase() === "REQUEST_REVIEW" &&
      (latest === null || review.id > latest.id),
  );
  if (unanswered.length === 0) {
    const verdict: WaitLatestVerdict | null =
      latest === null
        ? null
        : { reviewer: latest.reviewer, state: latest.state, id: latest.id };
    return { kind: "nothing", latest: verdict };
  }
  return {
    kind: "pending",
    reviewers: [...new Set(unanswered.map((marker) => marker.reviewer))],
    spentMap: Object.fromEntries(reviews.map((review) => [review.id, true])),
  };
};

// The arm-time read: one reviews page, one live read per entry. A read
// Forgejo will not answer — an outage, an answer the parser cannot
// name — throws for the per-PR error entry, so nothing arms blind.
export const waitProbeOf = async (
  reads: WaitReads,
  debug: Debug,
  seed: WatchRowSeed,
): Promise<WaitProbe> => {
  const [owner, repo] = seed.repo.split("/");
  let data: unknown;
  try {
    data = await reads.reviewsOf(
      owner,
      repo,
      Number(seed.ref),
      REVIEWS_PER_READ,
    );
  } catch (error) {
    debug("wait.probe.unread", { pr: seed.ref, error: String(error) });
    // A 404 is the forge host answering for itself: the pull request is
    // not there. Name the two honest readings — a typo'd or foreign
    // repo, the batched wait being pointed at a GitHub pull request it
    // cannot serve (it reads the forge host this watcher serves, never
    // GitHub) — instead of letting the bare 404 stand alone.
    const absent = (error as { status?: number } | null)?.status === 404;
    throw new Error(
      `watcher_wait_reviews: the reviews read for ${seed.repo}#${seed.ref} failed: ${(error as Error)?.message ?? error}${
        absent
          ? " — the pull request is absent on the forge host this watcher serves: the repo is not on that host, or this is a GitHub pull request, which the batched wait cannot arm (it reads the forge host only) — register a github-pr watch instead"
          : ""
      }`,
    );
  }
  const reviews = parseReviews(data);
  if (!reviews) {
    throw new Error(
      `watcher_wait_reviews: the reviews answer for ${seed.repo}#${seed.ref} did not parse as a review list`,
    );
  }
  // A page that filled its read cannot prove the marker's presence or
  // absence from one read (older rows may follow) — the arm refuses
  // named, the discipline the projection's review_log holds on a filled
  // page, rather than arm on a partial state.
  if (Array.isArray(data) && data.length >= REVIEWS_PER_READ) {
    throw new Error(
      `watcher_wait_reviews: the reviews page for ${seed.repo}#${seed.ref} filled its ${REVIEWS_PER_READ}-row read; the pending state cannot be read from one page, so nothing arms`,
    );
  }
  return classifyReviews(reviews);
};

// The armed row's wake filter, over the events the reviews machinery
// answered (the webhook drain included): the first fresh verdict state
// by one of the row's requested reviewers, terminal — one mail, then
// the row dissolves. Everything else on the page is silence the row
// keeps.
export const waitWakeOf = (
  watch: AdoptedWatch,
  events: unknown,
): WatchEvent[] => {
  if (!Array.isArray(events)) return [];
  const reviewers = Array.isArray(watch.reviewers) ? watch.reviewers : [];
  if (reviewers.length === 0) return [];
  for (const event of events) {
    if (verdictStateOf(eventValue(event, "review-state")) === null) continue;
    if (!reviewers.includes(String(eventValue(event, "reviewer") ?? ""))) {
      continue;
    }
    return [{ ...(event as WatchEvent), terminal: true }];
  }
  return [];
};

// The pieces the class hands its wait pass: its reviews machinery (the
// page read and the webhook drain), its record read, and its debug —
// the members the Forgejo source makes public for this hand-over.
type WaitPollHost = {
  pollReviews(
    watch: AdoptedWatch,
    cursor: WatchCursor,
    pass: PassContext,
    owner: string,
    repo: string,
    fresh?: boolean,
  ): Promise<unknown>;
  reads: {
    prRecord: (owner: string, name: string, index: number) => Promise<unknown>;
  };
  debug: Debug;
};

// The armed row's pass: the reviews machinery answers first — a fresh
// verdict state by one of the row's requested reviewers wakes, terminal,
// one mail, then the row dissolves; the verdict outranks the close in
// one pass. No verdict: the close read — a closed pull request ends the
// wait with its one lifecycle mail through the same terminal machinery.
// The pass's two reads are not one snapshot: the close read can answer
// state the reviews page predates (the approval that caused the merge
// lands on Forgejo between them). A stale page wakes nobody, so
// before the close dissolves the row the reviews page is re-read fresh,
// past this pass's memo — a verdict Forgejo already carries outranks
// the close that would lose it. The ingested review deliveries (PRJ-542)
// ride the reused reviews machinery, so a webhook-delivered verdict
// wakes without the poll gap.
export const waitPollOf = async (
  host: WaitPollHost,
  watch: AdoptedWatch,
  cursor: WatchCursor,
  pass: PassContext,
  owner: string,
  repo: string,
): Promise<unknown> => {
  const reviews = await host.pollReviews(watch, cursor, pass, owner, repo);
  const wake = waitWakeOf(watch, reviews);
  if (wake.length > 0) return wake;
  const close = await waitCloseOf(
    host.reads.prRecord,
    host.debug,
    cursor,
    owner,
    repo,
    Number(watch.ref),
  );
  if (close === null || close.length === 0) return close;
  const fresh = await host.pollReviews(watch, cursor, pass, owner, repo, true);
  const freshWake = waitWakeOf(watch, fresh);
  if (freshWake.length > 0) return freshWake;
  return close;
};

// The armed row's close read: a closed pull request ends the wait —
// one lifecycle mail (merged, or closed unmerged), then the row
// dissolves on its terminal delivery. A verdict landing the same pass
// outranks the close (the caller checks the wake first, and re-reads
// the reviews fresh before the close delivers). The unread
// record throws — the pass skips, the row stays, the outage discipline;
// a record that parses open answers null, the row keeps polling.
export const waitCloseOf = async (
  prRecord: (owner: string, name: string, index: number) => Promise<unknown>,
  debug: Debug,
  cursor: WatchCursor,
  owner: string,
  repo: string,
  index: number,
): Promise<WatchEvent[] | null> => {
  const pull = parsePullRecord(await prRecord(owner, repo, index));
  if (!pull) {
    debug("pr.record.unparsed", { pr: index });
    return null;
  }
  const life = prLifecycle(pull, debug);
  if (!life) return null;
  // The pr watch's one-terminal-mail rule: a close already marked
  // delivers no second mail — the heal pass finds the spent marker and
  // rides the dissolve.
  if (Object.prototype.hasOwnProperty.call(cursor.delivered, LIFECYCLE)) {
    return [];
  }
  return [lifecycleEventOf(life)];
};
