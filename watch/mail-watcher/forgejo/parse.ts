// The Forgejo boundary's parsers: the Actions run rows and their job
// rows, the review list, and the pull-request record, zod-shaped at the
// api's own answers; the lifecycle read off a record; and the events the
// poll's shapes build from them (the privacy contract's field kinds).

import { z } from "zod";
import { TERMINAL_STATUSES } from "./webhook.ts";

// The Actions job row's boundary shape: the verdict's job line and its
// failing-job log read name these.
const ZJobRow = z.looseObject({
  id: z.number(),
  name: z.string().nullish(),
  status: z.string().nullish(),
});

// The run rows' boundary shapes: the list arrives as
// `{workflow_runs: […]}` or the bare array, and one run's record is the
// row itself. The fields a verdict needs are the strict ones; the rest
// tolerate absence, and a shape that drifts parses to null — the pass is
// skipped, the verdict never invented.
const ZRunRow = z.looseObject({
  id: z.number(),
  status: z.string(),
  head_sha: z.string().optional(),
  commit_sha: z.string().optional(),
  sha: z.string().optional(),
  title: z.string().optional(),
  html_url: z.string().optional(),
  // The run's duration: the api answers int64 nanoseconds (a number).
  // The rows' string form stays accepted, and any other shape drops the
  // leaf and keeps the row — a decorative field never vetoes a verdict.
  duration: z.union([z.number(), z.string()]).optional().catch(undefined),
  run_number: z.number().optional(),
  index_in_repo: z.number().optional(),
});
const ZRunList = z.union([
  z.array(ZRunRow),
  z.looseObject({ workflow_runs: z.array(ZRunRow) }),
]);

export const runRowOf = (row) => {
  const parsed = ZRunRow.safeParse(row);
  if (!parsed.success) return null;
  const data = parsed.data;
  if (!Number.isInteger(data.id) || !data.status.trim()) return null;
  const sha = data.head_sha ?? data.commit_sha ?? data.sha;
  return {
    id: data.id,
    status: data.status.trim(),
    ...(sha !== undefined ? { commit_sha: sha } : {}),
    ...(data.title !== undefined ? { title: data.title } : {}),
    ...(data.html_url !== undefined ? { html_url: data.html_url } : {}),
    ...(data.duration !== undefined ? { duration: data.duration } : {}),
    ...(Number.isInteger(data.index_in_repo)
      ? { index_in_repo: data.index_in_repo }
      : Number.isInteger(data.run_number)
        ? { index_in_repo: data.run_number }
        : {}),
  };
};

export const parseRunRows = (data) => {
  const list = ZRunList.safeParse(data);
  if (!list.success) return null;
  const rows = Array.isArray(list.data) ? list.data : list.data.workflow_runs;
  const parsed = rows.map(runRowOf).filter((row) => row !== null);
  // Every row dropped is a shape the mirror cannot name: the read
  // failed, the pass skips.
  if (rows.length > 0 && parsed.length === 0) return null;
  return parsed;
};

// One reviews page per registered watch, per read: the reviews surface's
// read budget (the wake never pages after; the projection and the batched
// wait's probe read the same budget). Lives beside the review list's
// parser, which every consumer of the budget shares.
export const REVIEWS_PER_READ = 50;

// The review row's boundary shape: the fields a wake carries, as the
// api's own answer. The id, the state, and the reviewer are the row's
// whole reason to exist — a row missing any of them is not a review this
// watcher can name and fails whole. The url is the one degrading leaf: a
// url that does not parse drops the leaf and keeps the row, so a
// review's wake rides without its link rather than dropping the review.
// A shape that drifts parses to null and the pass is skipped, so a poll
// that cannot read the reviews never invents one. A PENDING review is an
// unsubmitted draft: it is dropped here, so the draft never wakes the
// session and its id is never spent — the verdict that submitting turns
// it into (same id or a new one) still wakes.
const ZReviewRow = z.looseObject({
  id: z.number().int(),
  state: z
    .string()
    .transform((state) => state.trim())
    .pipe(z.string().min(1)),
  user: z.looseObject({
    login: z
      .string()
      .transform((login) => login.trim())
      .pipe(z.string().min(1)),
  }),
  html_url: z.string().min(1).optional().catch(undefined),
  submitted_at: z.string().min(1).optional().catch(undefined),
});

export const parseReviews = (data) => {
  if (!Array.isArray(data)) return null;
  const reviews = [];
  for (const row of data) {
    const answer = ZReviewRow.safeParse(row);
    if (!answer.success) continue;
    const review = answer.data;
    if (review.state.toUpperCase() === "PENDING") continue;
    reviews.push({
      id: review.id,
      state: review.state,
      reviewer: review.user.login,
      ...(review.html_url !== undefined ? { url: review.html_url } : {}),
      ...(review.submitted_at !== undefined
        ? { submittedAt: review.submitted_at }
        : {}),
    });
  }
  return reviews;
};

// The issue timeline's read budget (DV-787): one paged read family per
// pr or pr-ci watch per pass, walked to an empty page — the forge
// serves short pages as its ordinary shape, so a short page is never
// an end.
export const TIMELINE_PER_READ = 50;

// The scheduled-merge row's type word, as the deployed forge answers it
// (verified live 2026-12-09): the scheduled row the wake rides, and the
// cancel row the scheduled-merge read skips — it wakes nobody, and
// nothing spends it.
export const SCHEDULED_MERGE = "pull_scheduled_merge";
export const CANCELLED_MERGE = "pull_cancel_scheduled_merge";

// The timeline row's parsed shape: the fields the scheduled-merge read uses — the
// row's id and type, the scheduler's login (an identity pointer, when
// the row carries one), and the row's timestamp.
export type TimelineRow = {
  id: number;
  type: string;
  scheduler?: string;
  at?: string;
};

// The timeline rows' boundary parser: the rows of every event type
// share the array, so a row that drifts here fails the whole read — the
// pass retries, and a mid-window scheduled row is never silently
// buried behind a floor that later advances past it (the wake is late,
// never lost). The timestamp is the one degrading leaf: a created_at
// that is not a date drops alone, its row carrying no split point and
// no floor sight.
const ZTimelineRow = z.looseObject({
  id: z.number().int(),
  type: z.string().min(1),
  user: z
    .looseObject({ login: z.string().min(1) })
    .optional()
    .catch(undefined),
  created_at: z.string().min(1).optional().catch(undefined),
});

export const parseTimelineRows = (data): TimelineRow[] | null => {
  // The deployed forge answers an empty page as 200 with the body null
  // — the handler's nil slice marshals as null, never [] (verified live
  // 2026-12-10 on past-end pages): zero rows, the walk's end. Every
  // other non-array stays a failed read.
  if (data === null) return [];
  if (!Array.isArray(data)) return null;
  const rows: TimelineRow[] = [];
  for (const raw of data) {
    const row = ZTimelineRow.safeParse(raw);
    // A row the boundary cannot name fails the read family: no event,
    // no marker, no floor sight — a silent per-row drop would bury a
    // scheduled merge once the floor advanced past it, and hold the
    // watermark behind it forever when it is the newest row. The
    // shape-drift contract the run family holds: the pass retries.
    if (!row.success) return null;
    const parsed = row.data;
    // The timestamp carries the pending split's boundary and the read's
    // floor: a created_at that does not parse as a date drops alone (the
    // drift contract above) — a garbage word would neither split the
    // backlog honestly nor pin a floor, and a non-date floor commits a
    // malformed `since` the read can never recover from.
    const at =
      parsed.created_at !== undefined &&
      Number.isFinite(Date.parse(parsed.created_at))
        ? parsed.created_at
        : undefined;
    rows.push({
      id: parsed.id,
      type: parsed.type,
      ...(parsed.user ? { scheduler: parsed.user.login } : {}),
      ...(at !== undefined ? { at } : {}),
    });
  }
  return rows;
};

// The pull-request record's boundary shape: the pr watch's lifecycle
// read and the sweep's direct word both read it, and a shape that drifts
// parses to null — no watch is ended, no row written, by a state that
// did not parse. `mergeable` is the record's own mergeability word
// (DV-812): the forge computes it lazily, so the answer carries null
// until the recompute lands — null degrades to unknown, and any other
// shape degrades to the field's absence rather than vetoing the record.
const ZPullRecord = z.looseObject({
  state: z.string().optional(),
  merged: z.boolean().optional(),
  merged_at: z.string().nullish(),
  closed_at: z.string().nullish(),
  mergeable: z.boolean().nullish().catch(undefined),
  html_url: z.string().min(1).optional().catch(undefined),
  head: z.looseObject({ sha: z.string() }).optional(),
  base: z.looseObject({ sha: z.string().optional() }).optional(),
});

export const parsePullRecord = (data) => {
  const parsed = ZPullRecord.safeParse(data);
  if (!parsed.success) return null;
  return parsed.data;
};

// The pull request's own state, read from the record the head
// resolution already answers: the record's lifecycle fields, loosely
// shaped, since the read is a mirror of whatever the api answers there.
const ZLifecycleRecord = z.looseObject({
  state: z.string().nullish(),
  merged: z.boolean().optional(),
  merged_at: z.string().nullish(),
  closed_at: z.string().nullish(),
});

// `closed` with `merged` is a merge, `closed` without one ended
// unmerged, and anything else — open, or a state this classifier does
// not know — reads open. A watch is never ended by a state that did not
// parse.
export const prLifecycle = (pull, debug) => {
  const record = ZLifecycleRecord.safeParse(pull);
  if (!record.success) return null;
  const state = String(record.data.state ?? "").toLowerCase();
  if (state === "open") return null;
  if (state !== "closed") {
    if (state) debug("pull.state.unfamiliar", { state });
    return null;
  }
  const merged = record.data.merged === true;
  const at = merged ? record.data.merged_at : record.data.closed_at;
  return {
    how: merged ? "merged" : "closed unmerged",
    ...(typeof at === "string" && at ? { at } : {}),
  };
};

const NON_TERMINAL_STATUSES = new Set([
  "running",
  "waiting",
  "pending",
  "blocked",
]);

// The run row's status, as the api answers it: a string, lowercased for
// the sets' vocabulary. Anything else degrades to the empty status and
// reads unfamiliar, the way a missing field would.
const ZRunStatus = z.string();

export const runIsTerminal = (run, debug) => {
  const parsed = ZRunStatus.safeParse(run?.status ?? "");
  const status = (parsed.success ? parsed.data : "").toLowerCase();
  if (TERMINAL_STATUSES.has(status)) return status;
  if (!NON_TERMINAL_STATUSES.has(status)) {
    debug("status.unfamiliar", { status, run: run?.id });
  }
  return null;
};

// The open-PR list page's boundary shape (DV-796): the fields the repo
// watch's diff needs — the PR's identity, the head sha it wakes pushes
// by, and the url the wake mails. The identity is `index`, with
// `number` accepted as the flavor some surfaces carry. Loose, so a
// future Forgejo field still loads; the fields a sighting needs before
// the diff can name it are the strict ones. A row missing any of them
// is not a pull request this watcher can name and fails whole; the url
// is the one degrading leaf — a row without one keeps standing. Rows in
// a state other than open are skipped, not dropped: the wire carries
// state=open and the parser keeps that vocabulary client-side too.
const ZPullListRow = z.looseObject({
  index: z.number().int().positive().optional(),
  number: z.number().int().positive().optional(),
  state: z.string(),
  head: z.looseObject({ sha: z.string().min(1) }).optional(),
  html_url: z.string().min(1).optional().catch(undefined),
  // The two timestamps the diff and the pending split read (DV-796's
  // review): created_at splits a baseline-pending pass at the register
  // time, updated_at keeps the newest row per PR when a mid-walk push
  // shows the same PR on two pages. Either absent degrades: the row
  // stays a sighting with no honest split or recency word.
  created_at: z.string().min(1).optional().catch(undefined),
  updated_at: z.string().min(1).optional().catch(undefined),
});

// The repo's open-PR list page, parsed. Returns null when the answer is
// not a pull-request array at all, or when no row in it names a pull
// request — either way the read failed and the caller skips its pass or
// refuses its register; an unread list never reads as an empty board.
export type OpenPrRow = {
  pr: number;
  headSha: string;
  url?: string;
  createdAt?: string;
  updatedAt?: string;
};

export const parseOpenPrRows = (data): OpenPrRow[] | null => {
  if (!Array.isArray(data)) return null;
  const rows: OpenPrRow[] = [];
  for (const raw of data) {
    const parsed = ZPullListRow.safeParse(raw);
    if (!parsed.success) continue;
    const row = parsed.data;
    const pr = row.index ?? row.number;
    const sha = row.head?.sha;
    if (!Number.isInteger(pr) || pr <= 0 || !sha) continue;
    if (row.state.trim().toLowerCase() !== "open") continue;
    rows.push({
      pr,
      headSha: sha,
      ...(row.html_url !== undefined ? { url: row.html_url } : {}),
      ...(row.created_at !== undefined ? { createdAt: row.created_at } : {}),
      ...(row.updated_at !== undefined ? { updatedAt: row.updated_at } : {}),
    });
  }
  if (data.length > 0 && rows.length === 0) return null;
  return rows;
};

// The Actions job rows' boundary shape and the verdict's job line: the
// states the verdict reads, capped by JOBS_READ_CAP at the read.
export const jobsOf = (data) => {
  const list = z
    .union([z.array(ZJobRow), z.looseObject({ jobs: z.array(ZJobRow) })])
    .safeParse(data);
  if (!list.success) return null;
  const rows = Array.isArray(list.data) ? list.data : list.data.jobs;
  return rows.map((row) => ({
    id: row.id,
    name: row.name ?? null,
    status: row.status ?? null,
  }));
};
