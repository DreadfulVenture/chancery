// The GitHub source's REST client and its reads, one per surface. The
// source (github.ts) owns what a read means; this module owns how it
// travels: the GET, the credential, the paging walks, and the errors.

import { isRecord, type Debug, type WatchCursor } from "../kernel/kernel.ts";
import { lastPageOf } from "./parse.ts";

// The reviews page: GitHub's per_page maximum. The Link walk reaches the
// tail page past it (the newest window), never a second page before it.
const GH_REVIEWS_PER_READ = 100;
// The comments page: the newest window, newest-first on the wire.
const GH_COMMENTS_PER_READ = 50;
// The issues timeline: the live api honors per_page 100 on this route
// (verified live, 2026-12), answers ascending by created_at, and pages
// over Link headers — the reviews read's own walk.
const GH_TIMELINE_PER_READ = 100;
// The token user's teams (GET /user/teams): a bare array, paged. The
// resolve walks every page to the end so the match set is complete —
// a missed team is a missed wake — capped at five pages of 100, past
// which a user's memberships are outside the design's population.
const GH_TEAMS_PER_READ = 100;
const GH_TEAMS_PAGES = 5;
// The notifications feed: one read per pass. The user feed's own page
// ceiling is 50 (docs.github.com, REST activity notifications), and the
// api answers it sorted by most recently updated — the single page is
// the newest window.
const GH_NOTIFICATIONS_PER_READ = 50;
// The workflow-run, check-run, and status walks: per_page at the api's
// maximum, and a page cap a head's rows never plausibly pass. A head
// past the cap reads short of the api's total, and the verdict holds
// rather than guess.
const GH_LIST_PER_READ = 100;
const GH_LIST_PAGES = 5;
export const GH_LIST_CAP = GH_LIST_PER_READ * GH_LIST_PAGES;
const GH_API_TIMEOUT_MS = 15_000;
// The flat backoff when the answer carries no reset header at all.
const GH_RATE_LIMIT_FALLBACK_MS = 60_000;

export type GitHubError = Error & {
  rateLimitUntil?: number;
  status?: number;
  // A 403 that carried the api's SSO challenge header: the org's SAML
  // enforcement refusing this token — a terminal answer the way a 404
  // is, not a transient refusal. The client reads the header so the
  // source never parses one.
  sso?: boolean;
};

// The per-pass collaborators the source class hands the moved poll
// modules (record, notifications, reviewer): the reads, the debug, the
// pass-memo'd read (one read per surface key, shared with the
// lane-mates, the rate-limit note riding it), and the delivered map's
// read. Built per pass in source.ts's passDeps.
export type GithubPassDeps = {
  reads: GitHubReads;
  debug: Debug;
  memoRead: (key: string, read: () => Promise<unknown>) => Promise<unknown>;
  isSpent: (cursor: WatchCursor, id: string) => boolean;
};

function githubClient(source: { token: string; url: string }) {
  return {
    get: (path: string, params?: Record<string, string | number | undefined>) =>
      githubRequest(source, path, params),
  };
}

// One GET per read, the adapter's credential in the header (Bearer).
// The client is stateless. The error names the route and the status —
// never the url's tail beyond the route and never the token;
// server-controlled text (a status reason phrase, an error body) is kept
// out of the error the way the other clients keep it. A rate-limited
// answer marks its error with the api's own reset moment so the source
// can hold its reads without parsing the status.
const githubRequest = async (
  source: { token: string; url: string },
  path: string,
  params?: Record<string, string | number | undefined>,
): Promise<{ status: number; headers: Headers; body: unknown }> => {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params ?? {})) {
    if (value !== undefined) query.set(key, String(value));
  }
  const qs = query.toString();
  let response: Response;
  try {
    response = await fetch(`${source.url}${path}${qs ? `?${qs}` : ""}`, {
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${source.token}`,
      },
      signal: AbortSignal.timeout(GH_API_TIMEOUT_MS),
    });
  } catch (error) {
    throw new Error(`GET ${path} → ${(error as Error)?.message ?? error}`);
  }
  const text = await response.text().catch(() => "");
  if (!response.ok) {
    throw await githubRefusal(path, response);
  }
  try {
    return {
      status: response.status,
      headers: response.headers,
      body: JSON.parse(text),
    };
  } catch {
    throw new Error(`GET ${path} → an unparseable JSON answer`);
  }
};

// The refusal's error, marked with the rate-limit reset moment when the
// api names one (an absent header parses as NaN, not 0 — Number(null)
// is 0 and 0 is finite, so the flat-minute fallback below would never
// fire and a proxy stripping the header while forwarding remaining: 0
// would leave no backoff at all).
const githubRefusal = async (
  path: string,
  response: Response,
): Promise<GitHubError> => {
  const error = new Error(
    `GET ${path} → HTTP ${response.status}`,
  ) as GitHubError;
  error.status = response.status;
  if (response.status === 403 && response.headers.has("x-github-sso")) {
    error.sso = true;
  }
  if (response.status === 403 || response.status === 429) {
    const remaining = response.headers.get("x-ratelimit-remaining");
    const resetHeader = response.headers.get("x-ratelimit-reset");
    const reset = resetHeader === null ? NaN : Number(resetHeader);
    if (remaining === "0" && Number.isFinite(reset)) {
      error.rateLimitUntil = reset * 1000;
    } else if (remaining === "0") {
      error.rateLimitUntil = Date.now() + GH_RATE_LIMIT_FALLBACK_MS;
    }
  }
  return error;
};

// The reads, one per surface, built over the client. Each throws named
// on a failure — the route and the status, never the credential — and
// the reviews read walks to the Link header's tail page.
export type GitHubReads = {
  record: (
    owner: string,
    repo: string,
    number: number,
    pr: boolean,
  ) => Promise<unknown>;
  reviews: (owner: string, repo: string, number: number) => Promise<unknown>;
  comments: (owner: string, repo: string, number: number) => Promise<unknown>;
  // The issues timeline (the pulls twin of this route answers 404 —
  // the timeline lives on the issues route only).
  timeline: (owner: string, repo: string, number: number) => Promise<unknown>;
  // The token user's identity reads: the login, and the teams the
  // reviewer watch matches team-aimed requests against.
  authedUser: () => Promise<unknown>;
  userTeams: () => Promise<unknown>;
  notifications: () => Promise<unknown>;
  branch: (owner: string, repo: string, name: string) => Promise<unknown>;
  workflowRuns: (owner: string, repo: string, sha: string) => Promise<unknown>;
  checkRuns: (owner: string, repo: string, sha: string) => Promise<unknown>;
  combinedStatus: (
    owner: string,
    repo: string,
    sha: string,
  ) => Promise<unknown>;
};

export const readsOf = (config: {
  token: string;
  url: string;
}): GitHubReads => {
  const client = githubClient(config);
  return {
    ...recordReadsOf(client),
    timeline: timelineReadOf(client),
    authedUser: authedUserReadOf(client),
    userTeams: userTeamsReadOf(client),
    notifications: notificationsReadOf(client),
    ...ciReadsOf(client),
  };
};

// The per-record reads: the pull/issue record, its reviews pages, and
// its comments page — the surfaces a github-pr or github-issue watch
// polls, and the register-time baseline reads.
const recordReadsOf = (
  client: ReturnType<typeof githubClient>,
): Pick<GitHubReads, "record" | "reviews" | "comments"> => {
  const record = async (
    owner: string,
    repo: string,
    number: number,
    pr: boolean,
  ) => {
    const answer = await client.get(
      pr
        ? `/repos/${owner}/${repo}/pulls/${number}`
        : `/repos/${owner}/${repo}/issues/${number}`,
    );
    return answer.body;
  };

  const reviews = async (owner: string, repo: string, number: number) => {
    const route = `/repos/${owner}/${repo}/pulls/${number}/reviews`;
    const first = await client.get(route, { per_page: GH_REVIEWS_PER_READ });
    const last = lastPageOf(first.headers.get("link"));
    if (last === null || last <= 1) return first.body;
    const tail = await client.get(route, {
      per_page: GH_REVIEWS_PER_READ,
      page: last,
    });
    return tail.body;
  };

  const comments = async (owner: string, repo: string, number: number) => {
    const answer = await client.get(
      `/repos/${owner}/${repo}/issues/${number}/comments`,
      {
        per_page: GH_COMMENTS_PER_READ,
        sort: "created",
        direction: "desc",
      },
    );
    return answer.body;
  };

  return { record, reviews, comments };
};

// The issues timeline, the reviewer watch's read (GET
// /repos/{owner}/{repo}/issues/{number}/timeline — the issues route;
// the pulls twin answers 404). Verified live 2026-12: rows answer
// ascending by created_at, per_page 100 is honored, and paging rides
// the Link header's rel=next/rel=last — so the read is the reviews
// read's own page-1-plus-tail walk: the tail page is the newest window
// the api serves, and a row the window dropped wakes late if a later
// read brings it back, the marker keeping every wake to one.
const timelineReadOf = (client: ReturnType<typeof githubClient>) => {
  return async (owner: string, repo: string, number: number) => {
    const route = `/repos/${owner}/${repo}/issues/${number}/timeline`;
    const first = await client.get(route, { per_page: GH_TIMELINE_PER_READ });
    const last = lastPageOf(first.headers.get("link"));
    if (last === null || last <= 1) return first.body;
    const tail = await client.get(route, {
      per_page: GH_TIMELINE_PER_READ,
      page: last,
    });
    return tail.body;
  };
};

// The token user's own record (GET /user): the login the reviewer
// watch's aim filter matches against (docs.github.com, REST users,
// "Get the authenticated user").
const authedUserReadOf = (client: ReturnType<typeof githubClient>) => {
  return async () => {
    const answer = await client.get("/user");
    return answer.body;
  };
};

// The token user's team memberships (GET /user/teams — docs.github.com,
// REST teams, "List teams for the authenticated user"): a bare array,
// paged, walked to the end so the match set is complete (a missed team
// is a missed wake), capped at GH_TEAMS_PAGES pages. A non-array page
// throws — a drifted wire mid-walk must not answer a short set that
// reads as the user's whole membership.
const userTeamsReadOf = (client: ReturnType<typeof githubClient>) => {
  return async () => {
    const rows: unknown[] = [];
    for (let page = 1; page <= GH_TEAMS_PAGES; page += 1) {
      const answer = await client.get("/user/teams", {
        per_page: GH_TEAMS_PER_READ,
        page,
      });
      if (!Array.isArray(answer.body)) {
        throw new Error("GET /user/teams → a page that is not an array");
      }
      rows.push(...answer.body);
      if (answer.body.length < GH_TEAMS_PER_READ) break;
    }
    return rows;
  };
};

// The token user's notifications feed, one read per pass. The read
// asks the api's all=true: the default answers the unread rows only,
// and a request the token user reads in their own GitHub ui must not
// leave the feed before the watcher's next poll sees it — read threads
// stay in the answer. The watcher never marks a thread read; the
// user's unread state stays theirs. The user feed's own page ceiling
// is 50 (docs.github.com, REST activity notifications), and the api
// answers it sorted by most recently updated — unverified against the
// docs; the page states no order, and the newest-window reading leans
// on it. The single page is the
// newest window, and the window has a miss cost: a burst past 50 can
// push the oldest row past it before a poll sees that row, and it
// never wakes.
const notificationsReadOf = (client: ReturnType<typeof githubClient>) => {
  return async () => {
    const answer = await client.get("/notifications", {
      all: "true",
      per_page: GH_NOTIFICATIONS_PER_READ,
    });
    return answer.body;
  };
};

const ciReadsOf = (
  client: ReturnType<typeof githubClient>,
): Pick<
  GitHubReads,
  "branch" | "workflowRuns" | "checkRuns" | "combinedStatus"
> => {
  // A deleted branch answers null, not a throw: the watch keeps its row
  // and skips the pass, as the Forgejo branch watch does.
  const branch = async (owner: string, repo: string, name: string) => {
    const path = name.split("/").map(encodeURIComponent).join("/");
    try {
      const answer = await client.get(
        `/repos/${owner}/${repo}/branches/${path}`,
      );
      return answer.body;
    } catch (error) {
      if ((error as GitHubError)?.status === 404) return null;
      throw error;
    }
  };

  // exclude_pull_requests only trims each row's payload; nothing reads
  // the pull_requests field.
  const workflowRuns = (owner: string, repo: string, sha: string) =>
    listPages(client, `/repos/${owner}/${repo}/actions/runs`, "workflow_runs", {
      head_sha: sha,
      exclude_pull_requests: "true",
    });

  // GitHub refuses this route to a fine-grained personal access token.
  // The refusal fails the read like any other, so a deployment on such a
  // token sees a named error instead of a verdict blind to the checks.
  const checkRuns = (owner: string, repo: string, sha: string) =>
    listPages(
      client,
      `/repos/${owner}/${repo}/commits/${sha}/check-runs`,
      "check_runs",
    );

  const combinedStatus = (owner: string, repo: string, sha: string) =>
    listPages(
      client,
      `/repos/${owner}/${repo}/commits/${sha}/status`,
      "statuses",
    );

  return { branch, workflowRuns, checkRuns, combinedStatus };
};

// Every page up to the cap, folded into one answer under the api's own
// total, so the verdict can tell a short read from a finished head. The
// first page's other fields ride the answer (the combined status's
// folded state).
const listPages = async (
  client: ReturnType<typeof githubClient>,
  route: string,
  key: "workflow_runs" | "check_runs" | "statuses",
  params: Record<string, string> = {},
): Promise<unknown> => {
  let first: Record<string, unknown> | undefined;
  const rows: unknown[] = [];
  for (let page = 1; page <= GH_LIST_PAGES; page += 1) {
    const answer = await client.get(route, {
      ...params,
      per_page: GH_LIST_PER_READ,
      page,
    });
    const body = answer.body;
    const pageRows = isRecord(body) ? body[key] : undefined;
    if (!isRecord(body) || !Array.isArray(pageRows)) return body;
    first ??= body;
    rows.push(...pageRows);
    const total = first.total_count;
    if (
      pageRows.length < GH_LIST_PER_READ ||
      typeof total !== "number" ||
      rows.length >= total
    ) {
      break;
    }
  }
  return { ...first, [key]: rows };
};
