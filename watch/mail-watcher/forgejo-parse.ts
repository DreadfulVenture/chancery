// The Forgejo boundary's parsers: the Actions run rows and their job
// rows, the review list, and the pull-request record, zod-shaped at the
// api's own answers; the lifecycle read off a record; and the events the
// poll's shapes build from them (the privacy contract's field kinds).

import { z } from "zod";
import { isRecord } from "./kernel.ts";
import { TERMINAL_STATUSES } from "./webhook-events.ts";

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
  duration: z.string().optional(),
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

// list_pull_reviews, one JSON record per review — the fields a wake
// carries, read defensively: a shape that drifts parses to null and the
// pass is skipped, so a poll that cannot read the reviews never invents
// one. A review without a reviewer or a state is not a review this
// watcher can name, and is left unparsed with the rest of the page. A
// PENDING review is an unsubmitted draft: it is dropped here, so the
// draft never wakes the session and its id is never spent — the verdict
// that submitting turns it into (same id or a new one) still wakes.
export const parseReviews = (data) => {
  if (!Array.isArray(data)) return null;
  const reviews = [];
  for (const row of data) {
    if (!isRecord(row)) continue;
    const id = row.id;
    const state = typeof row.state === "string" ? row.state.trim() : "";
    const reviewer =
      typeof row.user?.login === "string" ? row.user.login.trim() : "";
    if (state.toUpperCase() === "PENDING") continue;
    if (typeof id !== "number" || !Number.isInteger(id) || !state || !reviewer)
      continue;
    reviews.push({
      id,
      state,
      reviewer,
      ...(typeof row.html_url === "string" && row.html_url
        ? { url: row.html_url }
        : {}),
    });
  }
  return reviews;
};

// The pull-request record's boundary shape: the pr watch's lifecycle
// read and the sweep's direct word both read it, and a shape that drifts
// parses to null — no watch is ended, no row written, by a state that
// did not parse.
const ZPullRecord = z.looseObject({
  state: z.string().optional(),
  merged: z.boolean().optional(),
  merged_at: z.string().nullish(),
  closed_at: z.string().nullish(),
  head: z.looseObject({ sha: z.string() }).optional(),
});

export const parsePullRecord = (data) => {
  const parsed = ZPullRecord.safeParse(data);
  if (!parsed.success) return null;
  return parsed.data;
};

// The pull request's own state, read from the record the head
// resolution already answers: `closed` with `merged` is a merge,
// `closed` without one ended unmerged, and anything else — open, or a
// shape this parser does not know — reads open. A watch is never ended
// by a state that did not parse.
export const prLifecycle = (pull, debug) => {
  if (!isRecord(pull)) return null;
  const state = String(pull.state ?? "").toLowerCase();
  if (state === "open") return null;
  if (state !== "closed") {
    if (state) debug("pull.state.unfamiliar", { state });
    return null;
  }
  const merged = pull.merged === true;
  const at = merged ? pull.merged_at : pull.closed_at;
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

export const runIsTerminal = (run, debug) => {
  const status = String(run?.status ?? "").toLowerCase();
  if (TERMINAL_STATUSES.has(status)) return status;
  if (!NON_TERMINAL_STATUSES.has(status)) {
    debug("status.unfamiliar", { status, run: run?.id });
  }
  return null;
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
