// The GitHub boundary's parsers: the pull/issue record, the review
// rows, the comment rows, the branch head, and the head's CI (Actions
// workflow runs, check runs, and the combined commit status), zod-shaped
// at the api's own answers, plus the Link header's last-page read the
// paging walks use and the CI verdict rule.

import { z } from "zod";

// The record's boundary shape: the pull-request record (GET
// /repos/{owner}/{repo}/pulls/{number}) and the issue record (GET
// /repos/{owner}/{repo}/issues/{number}) carry the fields a wake needs.
// A shape that drifts parses to null — the pass is skipped, the wake
// never invented.
const ZPullRecord = z.looseObject({
  number: z.number(),
  state: z.string(),
  draft: z.boolean().nullish(),
  merged: z.boolean().nullish(),
  merged_at: z.string().nullish(),
  closed_at: z.string().nullish(),
  updated_at: z.string(),
  html_url: z.string().nullish(),
  head: z.looseObject({ sha: z.string().nullish() }).nullish(),
});

const ZIssueRecord = z.looseObject({
  number: z.number(),
  state: z.string(),
  closed_at: z.string().nullish(),
  updated_at: z.string(),
  html_url: z.string().nullish(),
});

// The review row's boundary shape (GET
// /repos/{owner}/{repo}/pulls/{number}/reviews). A PENDING review is an
// unsubmitted draft: dropped before anything reads it, so the draft
// never wakes and its id is never spent — the verdict that submitting
// turns it into still wakes.
const ZReviewRow = z.looseObject({
  id: z.number(),
  state: z.string(),
  submitted_at: z.string().nullish(),
  user: z.looseObject({ login: z.string().nullish() }).nullish(),
  html_url: z.string().nullish(),
});

// The issue-comment row's boundary shape (GET
// /repos/{owner}/{repo}/issues/{number}/comments). The body rides the
// wire and stops here — the parsed comment carries none of it.
const ZCommentRow = z.looseObject({
  id: z.number(),
  created_at: z.string(),
  user: z.looseObject({ login: z.string().nullish() }).nullish(),
  html_url: z.string().nullish(),
});

// The notification row's boundary shape (GET /notifications). The
// subject's title and the repository block ride the wire and stop here
// — the parsed row carries none of them. The thread id is the api's
// string id; a row that spells it numerically folds to the same string
// form.
const ZNotificationRow = z.looseObject({
  id: z.union([z.string(), z.number()]),
  reason: z.string(),
  updated_at: z.string(),
  subject: z
    .looseObject({
      title: z.string().nullish(),
      url: z.string().nullish(),
      type: z.string().nullish(),
    })
    .nullish(),
});

// The branch record's boundary shape (GET
// /repos/{owner}/{repo}/branches/{branch}): the head commit's sha.
const ZBranchRecord = z.looseObject({
  commit: z.looseObject({ sha: z.string() }),
});

// The token user's record (GET /user): the login only — the aim
// filter's spine.
const ZAuthedUser = z.looseObject({ login: z.string().nullish() });

// A team row of GET /user/teams: the three keys a team-aimed request
// can be matched by. docs.github.com, REST teams, "List teams for the
// authenticated user" documents id, name, and slug on every row.
const ZTeamRow = z.looseObject({
  id: z.number().nullish(),
  name: z.string().nullish(),
  slug: z.string().nullish(),
});

// The timeline row's boundary shape (GET
// /repos/{owner}/{repo}/issues/{number}/timeline — the issues route;
// the pulls twin answers 404). Every row carries the common event
// properties — a server id, the event name, an actor, a created_at —
// and per-type fields; only the two rows the reviewer watch wakes on
// carry fields beyond the common shape here.
//
// - review_requested (docs.github.com, REST using-the-rest-api,
//   "Issue event types", section review_requested): the common
//   properties plus review_requester (the person who requested a
//   review) and requested_reviewer (the person requested to review).
//   requested_team — which rides the wire when the request aims at a
//   team and names no individual, the live case that drove the kind
//   (verified live 2026-12) — is absent from that docs page: the
//   parser reads it loosely (id, name, slug, each optional), and the
//   match keys it yields are the source's, not the docs'.
// - mentioned: the docs' section sentence is the pin — "The `actor`
//   was `@mentioned` in an issue or pull request body"
//   (docs.github.com, same page, section mentioned; the same sentence
//   stands in go-github's issues_timeline.go comment) — and the
//   section documents no field beyond the common properties, so the
//   user the mention names rides the row's `actor`. Marked unverified
//   against a live payload: the page's generic common-properties table
//   describes `actor` as "the person who generated the event", and
//   only the section's own sentence says the actor is the person
//   mentioned. The aim filter reads actor.login accordingly.
const ZTimelineRow = z.looseObject({
  id: z.union([z.string(), z.number()]),
  event: z.string(),
  actor: z.looseObject({ login: z.string().nullish() }).nullish(),
  created_at: z.string().nullish(),
  review_requester: z.looseObject({ login: z.string().nullish() }).nullish(),
  requested_reviewer: z.looseObject({ login: z.string().nullish() }).nullish(),
  requested_team: z
    .looseObject({
      id: z.number().nullish(),
      name: z.string().nullish(),
      slug: z.string().nullish(),
    })
    .nullish(),
});

// The workflow-run list's boundary shape (GET
// /repos/{owner}/{repo}/actions/runs?head_sha=): one row per Actions
// run on the head, each carrying its latest attempt, so a re-run
// replaces the attempt it re-ran under the same id. Two runs of one
// workflow on one head (a run a concurrency group cancelled, and the one
// that replaced it) are two rows.
const ZWorkflowRunRow = z.looseObject({
  id: z.number(),
  name: z.string().nullish(),
  status: z.string(),
  conclusion: z.string().nullish(),
  workflow_id: z.number().nullish(),
  event: z.string().nullish(),
  created_at: z.string().nullish(),
  html_url: z.string().nullish(),
});

const ZWorkflowRunList = z.looseObject({
  total_count: z.number(),
  workflow_runs: z.array(z.unknown()),
});

// The check-run list's boundary shape (GET
// /repos/{owner}/{repo}/commits/{sha}/check-runs): the api's default
// filter answers the latest run per check name within one suite, so a
// re-run replaces the run it re-ran. Every Actions job is a check run
// here too, under the github-actions app.
const ZCheckRunRow = z.looseObject({
  id: z.number(),
  name: z.string().nullish(),
  status: z.string(),
  conclusion: z.string().nullish(),
  html_url: z.string().nullish(),
  started_at: z.string().nullish(),
  app: z.looseObject({ slug: z.string().nullish() }).nullish(),
});

const ZCheckRunList = z.looseObject({
  total_count: z.number(),
  check_runs: z.array(z.unknown()),
});

// The combined commit status's boundary shape (GET
// /repos/{owner}/{repo}/commits/{sha}/status): the api folds the latest
// status per context into `state`; total_count 0 means the commit
// carries no status at all, and its `state` then reads pending.
const ZCombinedStatus = z.looseObject({
  state: z.string(),
  total_count: z.number(),
  statuses: z.array(z.unknown()).nullish(),
});

const ZStatusRow = z.looseObject({
  state: z.string(),
  context: z.string().nullish(),
  target_url: z.string().nullish(),
});

// One parsed record, as the poll and the baseline carry it. `draft`,
// `merged`, and `headSha` ride only the pull-request record.
export type ParsedRecord = {
  number: number;
  state: string;
  updatedAt: string;
  url?: string;
  headSha?: string;
  draft?: boolean;
  merged?: boolean;
  mergedAt?: string;
  closedAt?: string;
};

export type ParsedReview = {
  id: number;
  state: string;
  reviewer?: string;
  submittedAt?: string;
  url?: string;
};

export type ParsedComment = {
  id: number;
  createdAt: string;
  author?: string;
  url?: string;
};

// One parsed notification row, as the kind wakes on it: the thread's
// identity, its bump time, the pull request the subject names, and the
// reason that woke it (the api's own spelling).
export type ParsedNotification = {
  threadId: string;
  updatedAt: string;
  reason: string;
  repo: string;
  number: number;
  url?: string;
};

export const parseRecord = (raw: unknown, pr: boolean): ParsedRecord | null => {
  const parsed = pr ? ZPullRecord.safeParse(raw) : ZIssueRecord.safeParse(raw);
  if (!parsed.success) return null;
  const data = parsed.data;
  if (
    !Number.isInteger(data.number) ||
    !data.state.trim() ||
    !data.updated_at.trim()
  ) {
    return null;
  }
  // The record's url prints onto one mail line, so it takes the CI
  // labels' control-character fold at parse. The guard reads the raw
  // trim — whitespace only — so an all-control url passes it: the fold
  // empties the value and the spread below drops the key. The review
  // and comment spreads land url: "" the same way; the builders' guards
  // never render it.
  const url =
    typeof data.html_url === "string" && data.html_url.trim()
      ? foldOf(data.html_url)
      : undefined;
  if (pr) {
    return {
      number: data.number,
      state: data.state.trim(),
      updatedAt: data.updated_at.trim(),
      ...(url ? { url } : {}),
      ...(typeof data.head?.sha === "string" && data.head.sha.trim()
        ? { headSha: data.head.sha.trim() }
        : {}),
      ...(typeof data.draft === "boolean" ? { draft: data.draft } : {}),
      merged: data.merged === true,
      ...(typeof data.merged_at === "string" && data.merged_at.trim()
        ? { mergedAt: data.merged_at }
        : {}),
      ...(typeof data.closed_at === "string" && data.closed_at.trim()
        ? { closedAt: data.closed_at }
        : {}),
    };
  }
  return {
    number: data.number,
    state: data.state.trim(),
    updatedAt: data.updated_at.trim(),
    ...(url ? { url } : {}),
    ...(typeof data.closed_at === "string" && data.closed_at.trim()
      ? { closedAt: data.closed_at }
      : {}),
  };
};

export const parseReviewRows = (raw: unknown): ParsedReview[] | null => {
  if (!Array.isArray(raw)) return null;
  const reviews: ParsedReview[] = [];
  let readable = 0;
  for (const row of raw) {
    const parsed = ZReviewRow.safeParse(row);
    if (!parsed.success) continue;
    readable += 1;
    const state = parsed.data.state.trim();
    const reviewer = parsed.data.user?.login;
    if (
      !Number.isInteger(parsed.data.id) ||
      !state ||
      state.toUpperCase() === "PENDING"
    )
      continue;
    if (typeof reviewer !== "string" || !reviewer.trim()) continue;
    reviews.push({
      id: parsed.data.id,
      state,
      reviewer: reviewer.trim(),
      ...(typeof parsed.data.submitted_at === "string" &&
      parsed.data.submitted_at.trim()
        ? { submittedAt: parsed.data.submitted_at.trim() }
        : {}),
      ...(typeof parsed.data.html_url === "string" &&
      parsed.data.html_url.trim()
        ? { url: foldOf(parsed.data.html_url) }
        : {}),
    });
  }
  // A non-empty page no row cleared is a drifted wire: a failed read,
  // never an empty one — an unparseable page must not spend a
  // baseline-pending row.
  if (raw.length > 0 && readable === 0) return null;
  return reviews;
};

export const parseCommentRows = (raw: unknown): ParsedComment[] | null => {
  if (!Array.isArray(raw)) return null;
  const comments: ParsedComment[] = [];
  let readable = 0;
  for (const row of raw) {
    const parsed = ZCommentRow.safeParse(row);
    if (!parsed.success) continue;
    readable += 1;
    if (!Number.isInteger(parsed.data.id) || !parsed.data.created_at.trim())
      continue;
    const author = parsed.data.user?.login;
    comments.push({
      id: parsed.data.id,
      createdAt: parsed.data.created_at.trim(),
      ...(typeof author === "string" && author.trim()
        ? { author: author.trim() }
        : {}),
      ...(typeof parsed.data.html_url === "string" &&
      parsed.data.html_url.trim()
        ? { url: foldOf(parsed.data.html_url) }
        : {}),
    });
  }
  // A non-empty page no row cleared is a drifted wire: a failed read,
  // never an empty one — an unparseable page must not spend a
  // baseline-pending row.
  if (raw.length > 0 && readable === 0) return null;
  return comments;
};

// The api's timestamps carry their offset, so they parse as absolute
// times against the host's register time; the two clocks can drift, so
// an item within the skew of the register can land on either side.
export const arrivedAfter = (
  ts: string | undefined,
  at: number | null,
): boolean => {
  if (at === null || ts === undefined) return false;
  const time = Date.parse(ts);
  return Number.isFinite(time) && time > at;
};

// A team membership's match keys, prefixed per key type so a team
// named "42" and a team whose id is 42 never fold into one key. The
// reviewer watch caches these on the row (the t:/s:/n: strings) and
// matches a timeline row's requested_team against the set — id first,
// then slug, then name: the timeline's team object is docs-absent (the
// review_requested section documents none), so the match accepts every
// key GET /user/teams answers, name last because two teams can share a
// name while a missed wake is the costlier fault.
export const teamKeysOf = (team: {
  id?: number;
  name?: string;
  slug?: string;
}): string[] => [
  ...(typeof team.id === "number" ? [`t:${team.id}`] : []),
  ...(team.slug?.trim() ? [`s:${team.slug.trim()}`] : []),
  ...(team.name?.trim() ? [`n:${team.name.trim()}`] : []),
];

// One parsed timeline row the reviewer watch can wake on. Both kinds
// carry the row's server id (the marker's key) and its created_at (the
// baseline split's point); a request carries who asked and either the
// requested reviewer or the requested team; a mention carries the user
// the docs' actor sentence names (the ZTimelineRow comment's citation).
export type ParsedTimelineEvent =
  | {
      kind: "request";
      id: string;
      createdAt?: string;
      requester?: string;
      reviewer?: string;
      team?: { id?: number; name?: string; slug?: string };
    }
  | { kind: "mention"; id: string; createdAt?: string; mentioned?: string };

// The timeline down to the rows the reviewer watch wakes on: the
// review requests and the mentions. Any other row type (a comment, a
// commit, a label) never wakes and takes no marker — the kind's
// wakes are the requests and the mentions, and a row that can never
// wake spends nothing.
//
// A non-empty page whose every row fails the row shape is a drifted
// wire, not a quiet timeline: it answers null — a failed read — so a
// baseline-pending row keeps its flag instead of spending on nothing.
export const parseTimelineRows = (
  raw: unknown,
): ParsedTimelineEvent[] | null => {
  if (!Array.isArray(raw)) return null;
  const rows: ParsedTimelineEvent[] = [];
  let readable = 0;
  for (const row of raw) {
    const parsed = ZTimelineRow.safeParse(row);
    if (!parsed.success) continue;
    readable += 1;
    const id = String(parsed.data.id).trim();
    if (!id) continue;
    const createdAt = parsed.data.created_at?.trim();
    const event = parsed.data.event.trim();
    if (event === "review_requested") {
      const reviewer = parsed.data.requested_reviewer?.login?.trim();
      const rawTeam = parsed.data.requested_team;
      const team = rawTeam
        ? {
            ...(typeof rawTeam.id === "number" ? { id: rawTeam.id } : {}),
            ...(rawTeam.name?.trim() ? { name: rawTeam.name.trim() } : {}),
            ...(rawTeam.slug?.trim() ? { slug: rawTeam.slug.trim() } : {}),
          }
        : undefined;
      rows.push({
        kind: "request",
        id,
        ...(createdAt ? { createdAt } : {}),
        ...(parsed.data.review_requester?.login?.trim()
          ? { requester: parsed.data.review_requester.login.trim() }
          : {}),
        ...(reviewer ? { reviewer } : {}),
        ...(team && Object.keys(team).length > 0 ? { team } : {}),
      });
    } else if (event === "mentioned") {
      const mentioned = parsed.data.actor?.login?.trim();
      rows.push({
        kind: "mention",
        id,
        ...(createdAt ? { createdAt } : {}),
        ...(mentioned ? { mentioned } : {}),
      });
    }
  }
  if (raw.length > 0 && readable === 0) return null;
  return rows;
};

// The token user's identity, as the reviewer watch's rows cache it:
// the login, and the team match keys (teamKeysOf's t:/s:/n: strings).
export type ParsedIdentity = { login?: string; teams?: string[] };

export const parseAuthedUser = (raw: unknown): string | null => {
  const parsed = ZAuthedUser.safeParse(raw);
  const login = parsed.success ? parsed.data.login?.trim() : undefined;
  return login ? login : null;
};

// The user's team match keys off a /user/teams page: the keys of the
// rows the boundary can name. A row that names no key at all drops; a
// row any row-shape can read — the route's rows are loose objects, so
// a drifted wire answers them — that still names no key adds nothing.
// One dropped row is the row rule. A page that is not an array, and a
// non-empty page that names no key at all, answer null — a failed read
// the callers heal by re-reading, never a settled empty set: the api
// documents id, name, and slug on every row, so a page that names
// nothing is a drifted wire, not a user with no teams. A genuinely
// empty page stays []:
export const parseTeamRows = (raw: unknown): string[] | null => {
  if (!Array.isArray(raw)) return null;
  const keys: string[] = [];
  for (const row of raw) {
    const parsed = ZTeamRow.safeParse(row);
    if (!parsed.success) continue;
    const teamKeys = teamKeysOf({
      ...(typeof parsed.data.id === "number" ? { id: parsed.data.id } : {}),
      ...(parsed.data.name?.trim() ? { name: parsed.data.name.trim() } : {}),
      ...(parsed.data.slug?.trim() ? { slug: parsed.data.slug.trim() } : {}),
    });
    if (teamKeys.length > 0) keys.push(...teamKeys);
  }
  if (raw.length > 0 && keys.length === 0) return null;
  return keys;
};

// The pull request a notification subject's url names: the api url's
// own path — /repos/{owner}/{repo}/pulls/{number} — under whatever host
// the api answers from. Null when the path names anything else.
const pullRequestOfSubjectUrl = (
  url: string,
): { repo: string; number: number } | null => {
  let path: string;
  try {
    path = new URL(url).pathname;
  } catch {
    return null;
  }
  const match = /^\/repos\/([^/]+)\/([^/]+)\/pulls\/(\d+)$/.exec(path);
  if (!match) return null;
  const number = Number(match[3]);
  if (!Number.isInteger(number) || number <= 0) return null;
  return { repo: `${match[1]}/${match[2]}`, number };
};

// A workflow name, a check-run name, or a status context is any CI
// author's string, and it lands on one line of the verdict mail:
// control characters, newlines, and invisible format characters (bidi
// overrides, zero-width marks) fold to a space, and the label caps at
// the register note's 200 characters, counted by code point so a
// surrogate pair is never split. The fold is its own step because the
// notification subject's url takes it without the cap — a capped url
// is a broken pointer; a folded one is still one line.
export const foldOf = (raw: string): string =>
  raw.replace(/[\p{Cc}\p{Cf}]+/gu, " ").trim();

const LABEL_CAP = 200;

const labelOf = (raw: string | null | undefined): string | undefined => {
  const label = Array.from(foldOf(raw ?? ""))
    .slice(0, LABEL_CAP)
    .join("")
    .trim();
  return label || undefined;
};

// One notifications page (GET /notifications), read down to the rows
// the kind wakes on: a review request aimed at the token's own user,
// or a mention of that user — both on a pull request. The reason set
// is the two the kind serves (broadened 2026-12, after a live
// re-review ask arrived as a comment plus a mention and the thread's
// reason read mention): a row with any other reason (an authorship, a
// subscription) or any other subject type drops here, and a row that
// can never wake takes no marker. A row whose subject url does not
// name a pull request drops with it. The subject url the mail prints
// takes the CI labels' control-character fold — the pull request it
// names is read off the raw url first.
//
// A non-empty page whose every row fails the row shape is a drifted
// wire, not a healthy empty feed: it answers null — a failed read — so
// a baseline-pending row keeps its flag instead of spending on nothing.
//
// The broadened reason set wakes stale rows once on upgrade (a settled
// feed watch's spent markers are the poll's only filter — notification
// rows the old reason filter dropped took no marker, so every unread
// mention already sitting in a registered feed wakes on this build's
// first pass over it; the notifications read's row window bounds it).
// The upgrade note lives here with the split: no migration row rides
// the watch, the alternative — spending unmarked old rows at the first
// post-upgrade pass — would want a version stamp the row has no home
// for.
//
// The reason is trusted not to survive unrelated bumps — unverified.
// The wake reads a bumped review_requested row as a request arriving (a
// first or a re-request), and nothing else reads the pull request's
// requested-reviewers state, so if a thread's reason stayed
// review_requested across later activity, another bump could wake the
// kind without a request having arrived. The docs do not settle it:
// docs.github.com's REST activity notifications page says a row's
// reason corresponds to the activity that triggered the notification
// and is picked by priority when several apply to one event, and says
// nothing about a thread's reason across updates. The mail therefore
// states the request, never its arrival.
export const parseNotificationRows = (
  raw: unknown,
): ParsedNotification[] | null => {
  if (!Array.isArray(raw)) return null;
  const rows: ParsedNotification[] = [];
  let readable = 0;
  for (const row of raw) {
    const parsed = ZNotificationRow.safeParse(row);
    if (!parsed.success) continue;
    readable += 1;
    const threadId = String(parsed.data.id).trim();
    const updatedAt = parsed.data.updated_at.trim();
    const reason = parsed.data.reason.trim();
    if (!threadId || !updatedAt) continue;
    if (reason !== "review_requested" && reason !== "mention") continue;
    const subjectUrl = parsed.data.subject?.url?.trim();
    if (parsed.data.subject?.type?.trim() !== "PullRequest" || !subjectUrl) {
      continue;
    }
    const target = pullRequestOfSubjectUrl(subjectUrl);
    if (!target) continue;
    const url = foldOf(subjectUrl);
    rows.push({
      threadId,
      updatedAt,
      reason,
      repo: target.repo,
      number: target.number,
      ...(url ? { url } : {}),
    });
  }
  if (raw.length > 0 && readable === 0) return null;
  return rows;
};

export const parseBranchHead = (raw: unknown): string | null => {
  const parsed = ZBranchRecord.safeParse(raw);
  if (!parsed.success) return null;
  const sha = parsed.data.commit.sha.trim();
  return sha || null;
};

export type ParsedWorkflowRun = {
  id: number;
  status: string;
  name?: string;
  conclusion?: string;
  url?: string;
  workflowId?: number;
  event?: string;
  createdAt?: number;
};

// One workflow-run page: the api's total across every page, how many
// rows the read served, and the rows the boundary can name. A row it
// cannot name is dropped here and the verdict reads the shortfall as an
// incomplete read; `served` lets the note tell that from a read that
// came back with fewer rows than the total.
export const parseWorkflowRunPage = (
  raw: unknown,
): { total: number; served: number; runs: ParsedWorkflowRun[] } | null => {
  const list = ZWorkflowRunList.safeParse(raw);
  if (!list.success || !Number.isInteger(list.data.total_count)) return null;
  const runs: ParsedWorkflowRun[] = [];
  for (const row of list.data.workflow_runs) {
    const parsed = ZWorkflowRunRow.safeParse(row);
    if (!parsed.success || !Number.isInteger(parsed.data.id)) continue;
    const status = parsed.data.status.trim().toLowerCase();
    if (!status) continue;
    const name = labelOf(parsed.data.name);
    const conclusion = parsed.data.conclusion?.trim().toLowerCase();
    const url = parsed.data.html_url ? foldOf(parsed.data.html_url) : undefined;
    const workflowId = parsed.data.workflow_id;
    const event = parsed.data.event?.trim();
    const createdAt = Date.parse(parsed.data.created_at ?? "");
    runs.push({
      id: parsed.data.id,
      status,
      ...(name ? { name } : {}),
      ...(conclusion ? { conclusion } : {}),
      ...(url ? { url } : {}),
      ...(Number.isInteger(workflowId) ? { workflowId: workflowId! } : {}),
      ...(event ? { event } : {}),
      ...(Number.isFinite(createdAt) ? { createdAt } : {}),
    });
  }
  return {
    total: list.data.total_count,
    served: list.data.workflow_runs.length,
    runs,
  };
};

type ParsedCheckRun = {
  id: number;
  status: string;
  name?: string;
  conclusion?: string;
  url?: string;
  app?: string;
  startedAt?: number;
};

// One check-run page, read the way a workflow-run page is: a row the
// boundary cannot name is dropped and counts as a short read. Actions
// rows parse like any other, so the shortfall check sees the api's whole
// list.
export const parseCheckRunPage = (
  raw: unknown,
): { total: number; served: number; runs: ParsedCheckRun[] } | null => {
  const list = ZCheckRunList.safeParse(raw);
  if (!list.success || !Number.isInteger(list.data.total_count)) return null;
  const runs: ParsedCheckRun[] = [];
  for (const row of list.data.check_runs) {
    const parsed = ZCheckRunRow.safeParse(row);
    if (!parsed.success || !Number.isInteger(parsed.data.id)) continue;
    const status = parsed.data.status.trim().toLowerCase();
    if (!status) continue;
    const name = labelOf(parsed.data.name);
    const conclusion = parsed.data.conclusion?.trim().toLowerCase();
    const url = parsed.data.html_url ? foldOf(parsed.data.html_url) : undefined;
    const app = parsed.data.app?.slug?.trim();
    const startedAt = Date.parse(parsed.data.started_at ?? "");
    runs.push({
      id: parsed.data.id,
      status,
      ...(name ? { name } : {}),
      ...(conclusion ? { conclusion } : {}),
      ...(url ? { url } : {}),
      ...(app ? { app } : {}),
      ...(Number.isFinite(startedAt) ? { startedAt } : {}),
    });
  }
  return {
    total: list.data.total_count,
    served: list.data.check_runs.length,
    runs,
  };
};

export type ParsedStatus = { state: string; context?: string; url?: string };

export type ParsedCombinedStatus = {
  state: string;
  total: number;
  served: number;
  statuses: ParsedStatus[];
};

export const parseCombinedStatus = (
  raw: unknown,
): ParsedCombinedStatus | null => {
  const parsed = ZCombinedStatus.safeParse(raw);
  if (!parsed.success || !Number.isInteger(parsed.data.total_count)) {
    return null;
  }
  const state = parsed.data.state.trim().toLowerCase();
  if (!state) return null;
  const rows = parsed.data.statuses ?? [];
  const statuses: ParsedStatus[] = [];
  for (const row of rows) {
    const status = ZStatusRow.safeParse(row);
    if (!status.success) continue;
    const context = labelOf(status.data.context);
    const url = status.data.target_url
      ? foldOf(status.data.target_url)
      : undefined;
    statuses.push({
      state: status.data.state.trim().toLowerCase(),
      ...(context ? { context } : {}),
      ...(url ? { url } : {}),
    });
  }
  return {
    state,
    total: parsed.data.total_count,
    served: rows.length,
    statuses,
  };
};

// A completed workflow run or check run passes on these conclusions;
// every other conclusion on a completed run (failure, cancelled,
// timed_out, stale, startup_failure, or none at all) fails it. A
// workflow run's action_required never reaches the judgment: it holds
// the verdict as awaiting approval. A check run's action_required fails
// it, because only a person clears it and holding would wait on nobody.
const PASSING_CONCLUSIONS = new Set(["success", "neutral", "skipped"]);
const FAILING_STATES = new Set(["failure", "error"]);
// The mail names at most this many failing workflows, checks, and
// contexts and counts the rest.
const FAILING_NAMES_CAP = 10;

// Actions reports each job as a check run under this app; the workflow
// runs already judge those jobs.
const ACTIONS_APP = "github-actions";

export type CiSurface = "workflow-runs" | "check-runs" | "statuses";

export type CiVerdict =
  | { state: "none" }
  | { state: "pending" }
  | { state: "awaiting-approval" }
  | { state: "incomplete"; surface: CiSurface }
  | {
      state: "done";
      verdict: "success" | "failure";
      runs: number;
      checks: number;
      statuses: number;
      failing: string[];
      failingMore: number;
      url?: string;
    };

const shortSurface = (
  runs: { total: number; runs: ParsedWorkflowRun[] },
  checks: { total: number; runs: ParsedCheckRun[] },
  status: ParsedCombinedStatus,
): CiSurface | null => {
  if (runs.runs.length < runs.total) return "workflow-runs";
  if (checks.runs.length < checks.total) return "check-runs";
  if (status.statuses.length < status.total) return "statuses";
  return null;
};

// Every run except a cancelled one that a later run of the same workflow
// and event replaced, later by created_at with the higher id breaking a
// tie (created_at stays put when a run is re-run; run_started_at moves).
// A run with no workflow id is always judged, since nothing proves
// another run replaced it.
const judgedRuns = (runs: ParsedWorkflowRun[]): ParsedWorkflowRun[] => {
  const order = (r: ParsedWorkflowRun) => [r.createdAt ?? -Infinity, r.id];
  const keyOf = (r: ParsedWorkflowRun) => `${r.workflowId}\n${r.event ?? ""}`;
  const latest = new Map<string, ParsedWorkflowRun>();
  for (const run of runs) {
    if (run.workflowId === undefined) continue;
    const held = latest.get(keyOf(run));
    const [heldAt, heldId] = held ? order(held) : [-Infinity, -Infinity];
    const [runAt, runId] = order(run);
    if (!held || runAt > heldAt || (runAt === heldAt && runId > heldId)) {
      latest.set(keyOf(run), run);
    }
  }
  return runs.filter(
    (run) =>
      run.workflowId === undefined ||
      run.conclusion !== "cancelled" ||
      latest.get(keyOf(run)) === run,
  );
};

// The third-party check runs, judged the way workflow runs are: a
// cancelled one drops out when a later run of the same app and check
// name exists, later by start time with the higher id breaking a tie. A
// run with no name or no app slug is always judged, since nothing proves
// another run replaced it.
const judgedChecks = (runs: ParsedCheckRun[]): ParsedCheckRun[] => {
  const order = (r: ParsedCheckRun) => [r.startedAt ?? -Infinity, r.id];
  const keyOf = (r: ParsedCheckRun) => `${r.app}\n${r.name}`;
  const named = (r: ParsedCheckRun) =>
    r.app !== undefined && r.name !== undefined;
  const latest = new Map<string, ParsedCheckRun>();
  for (const run of runs) {
    if (!named(run)) continue;
    const held = latest.get(keyOf(run));
    const [heldAt, heldId] = held ? order(held) : [-Infinity, -Infinity];
    const [runAt, runId] = order(run);
    if (!held || runAt > heldAt || (runAt === heldAt && runId > heldId)) {
      latest.set(keyOf(run), run);
    }
  }
  return runs.filter(
    (run) =>
      !named(run) ||
      run.conclusion !== "cancelled" ||
      latest.get(keyOf(run)) === run,
  );
};

// The head's CI verdict over three reads: the Actions workflow runs on
// the head, the check runs that apps other than Actions post on it (a
// review bot, a security scanner), and its combined commit status. The
// check-run read also lists every Actions job; those rows count toward
// the read's completeness and then drop out, so Actions is judged once,
// by its workflow runs. No run, no third-party check, and no status is
// no CI yet; any run or check not completed (queued, in_progress,
// waiting, requested, pending), or a combined status still pending,
// holds the verdict; a read short of the api's own total cannot prove
// the head finished and holds it too. Otherwise the head fails when any
// run, check, or status failed, and passes when none did.
//
// A fork pull request's runs wait for a maintainer as completed runs
// concluded action_required, with no jobs. Approving re-runs the same
// run id as its next attempt, so the row moves on its own and the
// verdict holds until it does. Awaiting approval is its own state rather
// than pending because nothing moves without a person, and the debug
// line should say so.
//
// A cancelled run drops out of the verdict when a later run of the same
// workflow and event exists; every other run is judged. A concurrency
// group that cancels a run for a newer one on the same head leaves the
// cancelled row beside its replacement, and judging it would fail a head
// whose CI passed. The key carries the event because a workflow on both
// push and pull_request runs twice on one head, in separate concurrency
// groups, and one event's success proves nothing about the other's
// cancel. An older failure beside a newer success of the same workflow
// still fails the head, and so does a cancelled run that is the latest
// of its workflow.
export const ciVerdictOf = (
  workflow: { total: number; runs: ParsedWorkflowRun[] },
  checkList: { total: number; runs: ParsedCheckRun[] },
  status: ParsedCombinedStatus,
): CiVerdict => {
  const short = shortSurface(workflow, checkList, status);
  if (short) return { state: "incomplete", surface: short };
  if (workflow.runs.some((run) => run.conclusion === "action_required")) {
    return { state: "awaiting-approval" };
  }
  const thirdParty = checkList.runs.filter((run) => run.app !== ACTIONS_APP);
  if (workflow.total === 0 && thirdParty.length === 0 && status.total === 0) {
    return { state: "none" };
  }
  const runs = judgedRuns(workflow.runs);
  const checks = judgedChecks(thirdParty);
  if (
    runs.some((run) => run.status !== "completed") ||
    checks.some((run) => run.status !== "completed")
  ) {
    return { state: "pending" };
  }
  if (status.total > 0 && status.state === "pending") {
    return { state: "pending" };
  }
  return finishedVerdict(runs, checks, status);
};

// The verdict on a head whose every run, check, and status has finished.
const finishedVerdict = (
  runs: ParsedWorkflowRun[],
  checks: ParsedCheckRun[],
  status: ParsedCombinedStatus,
): Extract<CiVerdict, { state: "done" }> => {
  const failingRuns = runs.filter(
    (run) => !PASSING_CONCLUSIONS.has(run.conclusion ?? ""),
  );
  const failingChecks = checks.filter(
    (run) => !PASSING_CONCLUSIONS.has(run.conclusion ?? ""),
  );
  const failingStatuses =
    status.total > 0
      ? status.statuses.filter((row) => FAILING_STATES.has(row.state))
      : [];
  const statusFailed = status.total > 0 && FAILING_STATES.has(status.state);
  const failed =
    failingRuns.length > 0 ||
    failingChecks.length > 0 ||
    failingStatuses.length > 0 ||
    statusFailed;
  // One workflow on two events fails as two runs of one name; the mail
  // lists the name once.
  const names = [
    ...new Set([
      ...failingRuns.map((run) => run.name ?? `workflow run ${run.id}`),
      ...failingChecks.map((run) => run.name ?? `check run ${run.id}`),
      ...failingStatuses.map((row) => row.context ?? "a commit status"),
    ]),
  ];
  const url =
    failingRuns.find((run) => run.url)?.url ??
    failingChecks.find((run) => run.url)?.url ??
    failingStatuses.find((row) => row.url)?.url;
  return {
    state: "done",
    verdict: failed ? "failure" : "success",
    runs: runs.length,
    checks: checks.length,
    statuses: status.total,
    failing: names.slice(0, FAILING_NAMES_CAP),
    failingMore: Math.max(0, names.length - FAILING_NAMES_CAP),
    ...(url ? { url } : {}),
  };
};

// The Link header's rel="last" page: the walk's tail. Null when the
// answer carries no Link (the whole list fit one page) or no readable
// page number in it.
export const lastPageOf = (link: string | null): number | null => {
  if (!link) return null;
  const segment = link
    .split(",")
    .map((part) => part.trim())
    .find((part) => /rel="last"/.test(part));
  if (!segment) return null;
  const target = /<([^>]*)>/.exec(segment)?.[1];
  const page = target ? /[?&]page=(\d+)/.exec(target)?.[1] : undefined;
  const parsed = page === undefined ? NaN : Number(page);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
};
