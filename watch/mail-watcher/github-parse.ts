// The GitHub boundary's parsers: the pull/issue record, the review
// rows, the comment rows, the branch head, and the head's CI (check runs,
// check suites, and the combined commit status), zod-shaped at the api's own answers,
// plus the Link header's last-page read the paging walks use and the CI
// verdict rule.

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

// The branch record's boundary shape (GET
// /repos/{owner}/{repo}/branches/{branch}): the head commit's sha.
const ZBranchRecord = z.looseObject({
  commit: z.looseObject({ sha: z.string() }),
});

// The check-run list's boundary shape (GET
// /repos/{owner}/{repo}/commits/{sha}/check-runs): the api's default
// filter answers the latest run per check name within one suite, so a
// re-run replaces the run it re-ran, but two suites on the head (a
// workflow run a concurrency group cancelled, and the one that replaced
// it) each keep a run of the same name.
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

// The check-suite list's boundary shape (GET
// /repos/{owner}/{repo}/commits/{sha}/check-suites): one suite per app
// (per workflow, for Actions), present before any run of it exists.
const ZCheckSuiteRow = z.looseObject({
  id: z.number(),
  status: z.string().nullish(),
  conclusion: z.string().nullish(),
  latest_check_runs_count: z.number().nullish(),
  app: z.looseObject({ slug: z.string().nullish() }).nullish(),
});

const ZCheckSuiteList = z.looseObject({
  total_count: z.number(),
  check_suites: z.array(z.unknown()),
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
  const url =
    typeof data.html_url === "string" && data.html_url.trim()
      ? data.html_url.trim()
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
  for (const row of raw) {
    const parsed = ZReviewRow.safeParse(row);
    if (!parsed.success) continue;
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
        ? { url: parsed.data.html_url.trim() }
        : {}),
    });
  }
  return reviews;
};

export const parseCommentRows = (raw: unknown): ParsedComment[] | null => {
  if (!Array.isArray(raw)) return null;
  const comments: ParsedComment[] = [];
  for (const row of raw) {
    const parsed = ZCommentRow.safeParse(row);
    if (!parsed.success) continue;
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
        ? { url: parsed.data.html_url.trim() }
        : {}),
    });
  }
  return comments;
};

export const parseBranchHead = (raw: unknown): string | null => {
  const parsed = ZBranchRecord.safeParse(raw);
  if (!parsed.success) return null;
  const sha = parsed.data.commit.sha.trim();
  return sha || null;
};

export type ParsedCheckRun = {
  id: number;
  status: string;
  name?: string;
  conclusion?: string;
  url?: string;
  app?: string;
  startedAt?: number;
};

// A check-run name or a status context is any workflow author's string,
// and it lands on one line of the verdict mail: control characters,
// newlines, and invisible format characters (bidi overrides, zero-width
// marks) fold to a space, and the label caps at the register note's 200
// characters, counted by code point so a surrogate pair is never split.
const LABEL_CAP = 200;

const labelOf = (raw: string | null | undefined): string | undefined => {
  const folded = (raw ?? "").replace(/[\p{Cc}\p{Cf}]+/gu, " ").trim();
  const label = Array.from(folded).slice(0, LABEL_CAP).join("").trim();
  return label || undefined;
};

// One check-run page: the api's total across every page, how many rows
// the read served, and the rows the boundary can name. A row it cannot
// name is dropped here and the verdict reads the shortfall as an
// incomplete read; `served` lets the note tell that from a read that
// came back with fewer rows than the total.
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
    const url = parsed.data.html_url?.trim();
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

export type ParsedCheckSuite = {
  id: number;
  status: string;
  conclusion?: string;
  app?: string;
  runs: number;
};

// One check-suite page, read the way a check-run page is: a row the
// boundary cannot name is dropped and counts as a short read.
export const parseCheckSuitePage = (
  raw: unknown,
): { total: number; served: number; suites: ParsedCheckSuite[] } | null => {
  const list = ZCheckSuiteList.safeParse(raw);
  if (!list.success || !Number.isInteger(list.data.total_count)) return null;
  const suites: ParsedCheckSuite[] = [];
  for (const row of list.data.check_suites) {
    const parsed = ZCheckSuiteRow.safeParse(row);
    if (!parsed.success || !Number.isInteger(parsed.data.id)) continue;
    const status = parsed.data.status?.trim().toLowerCase();
    if (!status) continue;
    const conclusion = parsed.data.conclusion?.trim().toLowerCase();
    const app = parsed.data.app?.slug?.trim();
    suites.push({
      id: parsed.data.id,
      status,
      ...(conclusion ? { conclusion } : {}),
      ...(app ? { app } : {}),
      runs: parsed.data.latest_check_runs_count ?? 0,
    });
  }
  return {
    total: list.data.total_count,
    served: list.data.check_suites.length,
    suites,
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
    const url = status.data.target_url?.trim();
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

// A completed check run passes on these conclusions; every other
// conclusion on a completed run (failure, cancelled, timed_out,
// action_required, stale, startup_failure, or none at all) fails it.
const PASSING_CONCLUSIONS = new Set(["success", "neutral", "skipped"]);
const FAILING_STATES = new Set(["failure", "error"]);
// The mail names at most this many failing checks and counts the rest.
const FAILING_NAMES_CAP = 10;

const ACTIONS_APP = "github-actions";

export type CiSurface = "check-runs" | "check-suites" | "statuses";

export type CiVerdict =
  | { state: "none" }
  | { state: "pending" }
  | { state: "awaiting-approval" }
  | { state: "incomplete"; surface: CiSurface }
  | {
      state: "done";
      verdict: "success" | "failure";
      checks: number;
      statuses: number;
      failing: string[];
      failingMore: number;
      url?: string;
    };

const actionsOwed = (suites: {
  total: number;
  suites: ParsedCheckSuite[];
}): "awaiting-approval" | "pending" | null => {
  const actions = suites.suites.filter((suite) => suite.app === ACTIONS_APP);
  const awaiting = (suite: ParsedCheckSuite) =>
    suite.conclusion === "action_required" && suite.runs === 0;
  if (actions.some(awaiting)) return "awaiting-approval";
  if (actions.some((suite) => suite.status !== "completed")) return "pending";
  return null;
};

const shortSurface = (
  checks: { total: number; runs: ParsedCheckRun[] },
  status: ParsedCombinedStatus,
  suites: { total: number; suites: ParsedCheckSuite[] },
): CiSurface | null => {
  if (checks.runs.length < checks.total) return "check-runs";
  if (suites.suites.length < suites.total) return "check-suites";
  if (status.statuses.length < status.total) return "statuses";
  return null;
};

// Every run except a cancelled one that a later run of the same app and
// check name replaced, later by start time with the higher id breaking a
// tie. A run with no name or no app slug is always judged: two slugless
// runs could come from different apps, so neither proves it replaced the
// other.
const judgedRuns = (runs: ParsedCheckRun[]): ParsedCheckRun[] => {
  const order = (r: ParsedCheckRun) => [r.startedAt ?? -Infinity, r.id];
  const keyOf = (r: ParsedCheckRun) =>
    r.app === undefined ? `#${r.id}` : `${r.app}\n${r.name}`;
  const latest = new Map<string, ParsedCheckRun>();
  for (const run of runs) {
    if (run.name === undefined) continue;
    const held = latest.get(keyOf(run));
    const [heldAt, heldId] = held ? order(held) : [-Infinity, -Infinity];
    const [runAt, runId] = order(run);
    if (!held || runAt > heldAt || (runAt === heldAt && runId > heldId)) {
      latest.set(keyOf(run), run);
    }
  }
  return runs.filter(
    (run) =>
      run.name === undefined ||
      run.conclusion !== "cancelled" ||
      latest.get(keyOf(run)) === run,
  );
};

// The head's CI verdict over both surfaces: a repo can report through
// check runs, commit statuses, or both. No check run and no status is no
// CI yet; any run not completed, or a combined status still pending,
// holds the verdict; a check-run, check-suite, or status read short of
// the api's own total cannot prove the head finished and holds it too.
// Otherwise the head fails when any check run or status failed, and
// passes when none did.
//
// A cancelled check run drops out of the verdict when a later run of the
// same app and name exists; every other run is judged. The head's run
// list keeps a run from every suite, so a workflow run that a
// concurrency group cancelled leaves its cancelled jobs beside the
// replacement run's jobs of the same names; judging those would fail a
// head whose CI passed. The rule stays that narrow because Actions names
// a check run after its job alone: two workflows with a job of the same
// name share a name, so dropping every older same-named run would let
// one workflow's success hide the other's failure or unfinished run. A
// cancelled run that is the latest of its name still fails the head.
//
// The check suites catch Actions CI that is owed but has no run yet: a
// workflow still queued, or one a maintainer has to approve (a fork pull
// request's runs complete as action_required with zero check runs until
// someone approves them). Only Actions suites hold the verdict, and an
// action_required suite only while it has no run: one whose run
// concluded action_required is already a failing check run. Other
// installed apps routinely leave a queued suite with zero runs on every
// commit for good, so holding on theirs would hang the watch forever;
// their real results arrive as check runs, which the verdict already
// reads. Awaiting approval is its own state rather than pending because
// nothing moves without a person, and the debug line should say so.
export const ciVerdictOf = (
  checks: { total: number; runs: ParsedCheckRun[] },
  status: ParsedCombinedStatus,
  suites: { total: number; suites: ParsedCheckSuite[] },
): CiVerdict => {
  const short = shortSurface(checks, status, suites);
  if (short) return { state: "incomplete", surface: short };
  const owed = actionsOwed(suites);
  if (owed) return { state: owed };
  if (checks.total === 0 && status.total === 0) return { state: "none" };
  const runs = judgedRuns(checks.runs);
  if (runs.some((run) => run.status !== "completed")) {
    return { state: "pending" };
  }
  if (status.total > 0 && status.state === "pending") {
    return { state: "pending" };
  }
  const failingRuns = runs.filter(
    (run) => !PASSING_CONCLUSIONS.has(run.conclusion ?? ""),
  );
  const failingStatuses =
    status.total > 0
      ? status.statuses.filter((row) => FAILING_STATES.has(row.state))
      : [];
  const statusFailed = status.total > 0 && FAILING_STATES.has(status.state);
  const failed =
    failingRuns.length > 0 || failingStatuses.length > 0 || statusFailed;
  const names = [
    ...failingRuns.map((run) => run.name ?? `check run ${run.id}`),
    ...failingStatuses.map((row) => row.context ?? "a commit status"),
  ];
  const url =
    failingRuns.find((run) => run.url)?.url ??
    failingStatuses.find((row) => row.url)?.url;
  return {
    state: "done",
    verdict: failed ? "failure" : "success",
    checks: runs.length,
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
