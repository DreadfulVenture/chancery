import { redactSecrets } from "./redact.js";

export interface ForgejoPrShape {
  repo: string;
  pr: number;
  headSha: string;
  baseSha: string;
  headRef: string;
  baseRef: string;
  cloneUrl: string;
  title: string;
  body: string;
  isFork: boolean;
}

export interface ForgejoPostedReview {
  reviewCommentId: string;
  commentRefs: Array<{ index: number; commentId: string }>;
}

export interface ForgejoPostedReviewLookup extends ForgejoPostedReview {
  verdict: "APPROVE" | "REQUEST_CHANGES";
  body: string;
  comments: Array<{ path: string; line: number; body: string }>;
}

export interface ForgejoReviewInput {
  repo: string;
  pr: number;
  expectedHeadSha: string;
  verdict: "APPROVE" | "REQUEST_CHANGES";
  body: string;
  comments: Array<{ path: string; line: number; body: string }>;
}

/**
 * The pending side of the review-request classification (DV-620): the
 * unanswered REQUEST_REVIEW rows naming the adapter's own login. The
 * forge's state vocabulary and numeric id comparison stay inside the
 * adapter — the caller receives this translated shape alone.
 */
export interface ForgejoPendingReviewRequest {
  /** The logins the unanswered request names (the adapter's own login). */
  requestedBy: string[];
  /**
   * The newest unanswered request's review row id, opaque to the caller
   * but stable while the request stays unanswered: the token that keys a
   * sweep fire's identity and renews on a fresh request.
   */
  requestRowId: string;
  /**
   * When the request was made, RFC 3339, when the forge row carries it.
   * The caller orders its journal against this stamp; without it the
   * request stays pending but never fires.
   */
  submittedAt?: string;
}

export interface ForgejoClient {
  getPullRequest(repo: string, pr: number): Promise<ForgejoPrShape>;
  getDiff(repo: string, pr: number): Promise<string>;
  getPostedReview(
    repo: string,
    pr: number,
    headSha: string,
  ): Promise<ForgejoPostedReviewLookup | null>;
  postReview(input: ForgejoReviewInput): Promise<ForgejoPostedReview>;
  postReply(input: {
    repo: string;
    pr: number;
    inReplyTo: string;
    body: string;
  }): Promise<{ commentId: string }>;
  postFailureComment(input: {
    repo: string;
    pr: number;
    inReplyTo?: string;
    body: string;
  }): Promise<void>;
  /**
   * The repo's open pull requests, the walk the pending sweep takes.
   * The adapter drives the pagination with the end-on-an-empty-page
   * discipline: a short page is not the end, because the forge's own
   * page size governs, and the walk stops on a page that answers empty.
   */
  listOpenPullRequests(repo: string): Promise<Array<{ pr: number }>>;
  /**
   * The pending review request naming the adapter's own login, or null
   * when none is pending (the latest interaction is a verdict, or the
   * PR carries no reviews). One reviews page per read: a page that filled
   * its read cannot prove the marker's presence or absence from one read,
   * so the read refuses named rather than classify on a partial state.
   */
  getReviewRequest(
    repo: string,
    pr: number,
  ): Promise<ForgejoPendingReviewRequest | null>;
  /**
   * Remove the pending review request naming the adapter's own login
   * (DV-703): the forge leg the failed chain's post-exhaust clear pairs
   * with, so a failure comment never leaves the request pending. A
   * login the forge will not resolve leaves the removal unaddressable —
   * the call refuses named instead of clearing blind. Idempotent over
   * nothing pending.
   */
  clearReviewRequest(repo: string, pr: number): Promise<void>;
}

export class ForgejoHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "ForgejoHttpError";
  }
}

function splitRepo(repo: string): { owner: string; name: string } {
  const parts = repo.split("/");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new Error(`invalid repo "${repo}", expected owner/name`);
  }
  return { owner: parts[0], name: parts[1] };
}

function composeCloneUrl(raw: string, token: string): string {
  try {
    const url = new URL(raw);
    // Inject token for https clone; leave non-http(s) untouched.
    if (url.protocol === "https:" || url.protocol === "http:") {
      url.username = "x-access-token";
      url.password = token;
      return url.toString();
    }
    return raw;
  } catch {
    return raw;
  }
}

// The forge's review row that matches the head (and, when the
// authenticated login resolved, the bot's own review): the verdict
// state must be one the contract carries.
function matchForgejoReview(
  reviews: Array<Record<string, unknown>>,
  headSha: string,
  login: string | undefined,
): Record<string, unknown> | undefined {
  return reviews.find((r) => {
    const commit = String(r.commit_id ?? r.commitId ?? "");
    if (commit !== headSha) return false;
    const state = String(r.state ?? r.event ?? "").toUpperCase();
    if (state !== "APPROVED" && state !== "REQUEST_CHANGES") return false;
    if (!login) return true;
    const user = (r.user ?? {}) as Record<string, unknown>;
    return String(user.login ?? user.username ?? "") === login;
  });
}

// The matched row's verdict, in the contract's words.
function verdictOfForgejoReview(
  match: Record<string, unknown>,
): "APPROVE" | "REQUEST_CHANGES" {
  return String(match.state ?? match.event ?? "").toUpperCase() === "APPROVED"
    ? "APPROVE"
    : "REQUEST_CHANGES";
}

// ---------------------------------------------------------------------------
// The review-request classification (DV-620): the proven comparison —
// pending iff a REQUEST_REVIEW marker's id is greater than every verdict
// id on the page — with the states' vocabulary kept behind this boundary.
// ---------------------------------------------------------------------------

/** The state naming a review request; the requested reviewer rides its user field. */
const REQUEST_STATE = "REQUEST_REVIEW";
/** The states that answer a review request. A fresh request row is never the answer. */
const VERDICT_STATES = new Set(["APPROVED", "REQUEST_CHANGES", "COMMENT"]);
/** One reviews page's read budget: the walk and the refusal share it. */
export const REVIEWS_PER_READ = 50;
/** The reviews walk's page budget: pages, not rows — the pull walk's twin. */
export const REVIEW_LIST_PAGES = 10;
/** The open-pull walk's page size and its page cap. */
export const PULLS_PER_PAGE = 50;
export const PULL_LIST_PAGES = 10;

interface ParsedReviewRow {
  id: number;
  state: string;
  reviewer: string;
  submittedAt?: string;
}

// The page's rows, defensively typed: a review without an integer id, a
// state, or a reviewer is not a row this classification can name, and a
// PENDING row is an unsubmitted draft — dropped, so a draft is neither a
// marker nor a verdict and its id counts for nothing. Merges the parity
// of id spellings (id/ID) the API's own records can drift between.
function parseReviewRows(rows: unknown): ParsedReviewRow[] {
  if (!Array.isArray(rows)) return [];
  const parsed: ParsedReviewRow[] = [];
  for (const row of rows) {
    if (typeof row !== "object" || row === null) continue;
    const record = row as Record<string, unknown>;
    const id = Number(record.id ?? record.ID);
    if (!Number.isInteger(id) || id <= 0) continue;
    const state = String(record.state ?? record.State ?? "")
      .trim()
      .toUpperCase();
    if (!state || state === "PENDING") continue;
    const user =
      typeof record.user === "object" && record.user !== null
        ? (record.user as Record<string, unknown>)
        : {};
    const reviewer = String(user.login ?? user.username ?? "")
      .trim()
      .toLowerCase();
    if (!reviewer) continue;
    const submittedAt = record.submitted_at ?? record.submittedAt;
    parsed.push({
      id,
      state,
      reviewer,
      ...(typeof submittedAt === "string" && submittedAt !== ""
        ? { submittedAt }
        : {}),
    });
  }
  return parsed;
}

/**
 * The pending classification over one parsed reviews page: unanswered
 * request markers naming the adapter's own login (case-insensitive), the
 * newest one's id as the token, and its submitted stamp when the forge
 * named it. Null when nothing is pending — the latest interaction is
 * already a verdict, or the page carries no reviews at all.
 */
export function classifyReviewRequest(
  rows: unknown,
  login: string,
): ForgejoPendingReviewRequest | null {
  const reviews = parseReviewRows(rows);
  const own = login.trim().toLowerCase();
  let latestVerdictId: number | null = null;
  for (const review of reviews) {
    if (VERDICT_STATES.has(review.state)) {
      latestVerdictId = Math.max(latestVerdictId ?? review.id, review.id);
    }
  }
  const unanswered = reviews.filter(
    (review) =>
      review.state === REQUEST_STATE &&
      review.reviewer === own &&
      review.id > (latestVerdictId ?? Number.NEGATIVE_INFINITY),
  );
  if (unanswered.length === 0) {
    return null;
  }
  const latest = [...unanswered].reduce((held, row) =>
    row.id > held.id ? row : held,
  );
  return {
    requestedBy: [...new Set(unanswered.map((row) => row.reviewer))],
    requestRowId: String(latest.id),
    ...(latest.submittedAt !== undefined
      ? { submittedAt: latest.submittedAt }
      : {}),
  };
}

export class ForgejoApiClient implements ForgejoClient {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly timeoutMs: number;
  /** In-memory idempotency backstop per (repo, pr, expectedHeadSha). */
  private readonly posted = new Map<
    string,
    { posted: ForgejoPostedReview; lookup: ForgejoPostedReviewLookup }
  >();
  private reviewCounter = 0;
  private commentCounter = 0;
  private replyCounter = 0;

  constructor(opts: { baseUrl: string; token: string; timeoutMs?: number }) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.token = opts.token;
    this.timeoutMs = opts.timeoutMs ?? 30_000;
  }

  private async apiRequest(path: string, init: RequestInit): Promise<Response> {
    const response = await fetch(`${this.baseUrl}${path}`, {
      ...init,
      headers: {
        Accept: "application/json",
        ...init.headers,
        Authorization: `token ${this.token}`,
      },
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!response.ok) {
      const body = await response.text();
      throw new ForgejoHttpError(
        response.status,
        `forgejo request failed: ${init.method ?? "GET"} ${path} -> ${response.status}: ${redactSecrets(body).slice(0, 500)}`,
      );
    }
    return response;
  }

  async getPullRequest(repo: string, pr: number): Promise<ForgejoPrShape> {
    const { owner, name } = splitRepo(repo);
    const response = await this.apiRequest(
      `/api/v1/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pulls/${pr}`,
      { method: "GET" },
    );
    const raw = (await response.json()) as Record<string, unknown>;
    const head = (raw.head ?? {}) as Record<string, unknown>;
    const base = (raw.base ?? {}) as Record<string, unknown>;
    const headRepo = (head.repo ?? {}) as Record<string, unknown>;
    const cloneRaw = String(
      headRepo.clone_url ?? headRepo.ssh_url ?? raw.url ?? "",
    );
    return {
      repo,
      pr: Number(raw.number ?? pr),
      headSha: String(head.sha ?? ""),
      baseSha: String(base.sha ?? ""),
      headRef: String(head.ref ?? ""),
      baseRef: String(base.ref ?? ""),
      cloneUrl: composeCloneUrl(String(cloneRaw), this.token),
      title: String(raw.title ?? ""),
      body: String(raw.body ?? ""),
      isFork: Boolean(headRepo.fork ?? raw.from_fork ?? false),
    };
  }

  async getDiff(repo: string, pr: number): Promise<string> {
    const { owner, name } = splitRepo(repo);
    const response = await fetch(
      `${this.baseUrl}/api/v1/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pulls/${pr}.diff`,
      {
        method: "GET",
        headers: {
          Authorization: `token ${this.token}`,
          Accept: "text/plain",
        },
        signal: AbortSignal.timeout(this.timeoutMs),
      },
    );
    if (!response.ok) {
      const body = await response.text();
      throw new ForgejoHttpError(
        response.status,
        `forgejo request failed: GET /pulls/${pr}.diff -> ${response.status}: ${redactSecrets(body).slice(0, 500)}`,
      );
    }
    return response.text();
  }

  // The adapter's own login, cached for the process lifetime (DV-620
  // review thread 21926): the login is stable while the deployment's
  // token is, so one resolution serves every read. A forge refusal — a
  // dead endpoint, an answer without a login — is not cached: the next
  // read resolves again.
  private cachedLogin?: string;

  private async getAuthenticatedLogin(): Promise<string | undefined> {
    if (this.cachedLogin !== undefined) {
      return this.cachedLogin;
    }
    try {
      const response = await this.apiRequest("/api/v1/user", { method: "GET" });
      const raw = (await response.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      const login = raw.login ?? raw.username ?? raw.name;
      if (typeof login === "string" && login !== "") {
        this.cachedLogin = login;
      }
      return this.cachedLogin;
    } catch {
      return undefined;
    }
  }

  // The reviews walk: pages to an empty page, like the open-pull walk,
  // and classifies over the complete set (DV-620 review thread 21924) —
  // a walk that ends on an empty page survives any forge-level page
  // cap, because complete ends empty; a budget that ends full refuses
  // instead of classifying short of the truth. A read the forge refused
  // rides its HTTP status; a parse refusal names the answer shape.
  private async readReviewRows(
    owner: string,
    name: string,
    pr: number,
  ): Promise<unknown[]> {
    const route = (page: number) =>
      `/api/v1/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pulls/${pr}/reviews?limit=${REVIEWS_PER_READ}&page=${page}`;
    const rows: unknown[] = [];
    for (let page = 1; page <= REVIEW_LIST_PAGES; page += 1) {
      const response = await this.apiRequest(route(page), { method: "GET" });
      const pageRows = await response.json().catch(() => null);
      if (!Array.isArray(pageRows)) {
        throw new Error(
          `the reviews answer for ${owner}/${name}#${pr} page ${page} is not a review list`,
        );
      }
      rows.push(...pageRows);
      if (pageRows.length === 0) {
        return rows;
      }
    }
    throw new Error(
      `the reviews walk for ${owner}/${name}#${pr} filled its ${REVIEW_LIST_PAGES}-page budget; the set may be longer, so the pending state answers nothing rather than a partial classification`,
    );
  }

  async getReviewRequest(
    repo: string,
    pr: number,
  ): Promise<ForgejoPendingReviewRequest | null> {
    const { owner, name } = splitRepo(repo);
    // The classification filters markers by the adapter's own login; a
    // login the forge will not name leaves the marker set unfilterable,
    // so the answer would silently read settled. The read throws instead.
    const login = await this.getAuthenticatedLogin();
    if (!login) {
      throw new Error(
        "the adapter login could not be resolved; the review-request state cannot be filtered",
      );
    }
    return classifyReviewRequest(
      await this.readReviewRows(owner, name, pr),
      login,
    );
  }

  async listOpenPullRequests(repo: string): Promise<Array<{ pr: number }>> {
    const { owner, name } = splitRepo(repo);
    const ownerPath = encodeURIComponent(owner);
    const namePath = encodeURIComponent(name);
    const prs: Array<{ pr: number }> = [];
    for (let page = 1; page <= PULL_LIST_PAGES; page += 1) {
      const response = await this.apiRequest(
        `/api/v1/repos/${ownerPath}/${namePath}/pulls?state=open&page=${page}&limit=${PULLS_PER_PAGE}`,
        { method: "GET" },
      );
      let rows: unknown;
      try {
        rows = await response.json();
      } catch {
        throw new Error(
          `the open-pull list for ${repo} page ${page} is not JSON`,
        );
      }
      if (!Array.isArray(rows)) {
        throw new Error(
          `the open-pull list for ${repo} page ${page} is not a list`,
        );
      }
      for (const row of rows) {
        if (typeof row !== "object" || row === null) continue;
        const number = Number((row as Record<string, unknown>).number);
        if (!Number.isInteger(number) || number <= 0) continue;
        prs.push({ pr: number });
      }
      // The forged-for-empty end: a page that answers empty is the walk's
      // end; a short page is not, because the forge's own page size governs.
      if (rows.length === 0) {
        return prs;
      }
    }
    // Every page filled its read and the budget ended without an empty
    // page: the set may be longer, and a partial list would quietly miss
    // pull requests (the filled-page discipline the review-request read
    // holds). The walk refuses named instead of answering short of the
    // truth.
    throw new Error(
      `the open-pull walk for ${repo} filled its ${PULL_LIST_PAGES}-page budget; the set may be longer, so the walk answers nothing rather than a partial list`,
    );
  }

  async getPostedReview(
    repo: string,
    pr: number,
    headSha: string,
  ): Promise<ForgejoPostedReviewLookup | null> {
    const key = `${repo}#${pr}@${headSha}`;
    const found = this.posted.get(key);
    if (found) return found.lookup;

    // Forge-backed reconciliation path (spec: lookup what the forge has for
    // this head). Used when an in-flight post completed after the client
    // stopped waiting or across restarts/instances.
    try {
      const { owner, name } = splitRepo(repo);
      const login = await this.getAuthenticatedLogin();
      const reviews = await this.readReviewsPage(owner, name, pr);
      const match = matchForgejoReview(reviews, headSha, login);
      if (!match) return null;
      const { posted, lookup } = this.toPostedLookup(
        match,
        headSha,
        await this.readReviewComments(owner, name, pr, match),
        verdictOfForgejoReview(match),
        String(match.body ?? ""),
      );
      // Cache as idempotency/reconciliation backstop for this process.
      this.posted.set(key, { posted, lookup });
      return lookup;
    } catch {
      return null;
    }
  }

  // One PR's reviews page, empty on a parse refusal.
  private async readReviewsPage(
    owner: string,
    name: string,
    pr: number,
  ): Promise<Array<Record<string, unknown>>> {
    const reviewsRes = await this.apiRequest(
      `/api/v1/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pulls/${pr}/reviews`,
      { method: "GET" },
    );
    return (await reviewsRes.json().catch(() => [])) as Array<
      Record<string, unknown>
    >;
  }

  // One review's inline comments page, empty on a parse refusal.
  private async readReviewComments(
    owner: string,
    name: string,
    pr: number,
    match: Record<string, unknown>,
  ): Promise<Array<{ path: string; line: number; body: string }>> {
    const reviewId = String(match.id ?? match.ID ?? "");
    if (!reviewId) return [];
    try {
      const commentsRes = await this.apiRequest(
        `/api/v1/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pulls/${pr}/reviews/${encodeURIComponent(reviewId)}/comments`,
        { method: "GET" },
      );
      const rawComments = (await commentsRes.json().catch(() => [])) as Array<
        Record<string, unknown>
      >;
      return rawComments.map((c) => ({
        path: String(c.path ?? c.Path ?? ""),
        line: Number(c.line ?? c.new_position ?? c.position ?? 0),
        body: String(c.body ?? ""),
      }));
    } catch {
      return [];
    }
  }

  // The matched review's posted shape and lookup, with the process-wide
  // comment ids the refs carry.
  private toPostedLookup(
    match: Record<string, unknown>,
    headSha: string,
    comments: Array<{ path: string; line: number; body: string }>,
    verdict: "APPROVE" | "REQUEST_CHANGES",
    body: string,
  ): {
    posted: ForgejoPostedReview;
    lookup: ForgejoPostedReviewLookup;
  } {
    const reviewId = String(match.id ?? match.ID ?? "");
    const commentRefs = comments.map((_c, index) => {
      this.commentCounter += 1;
      return { index, commentId: `comment-${this.commentCounter}` };
    });
    const posted = {
      reviewCommentId: reviewId || `review-forge-${headSha}`,
      commentRefs,
    };
    const lookup: ForgejoPostedReviewLookup = {
      ...posted,
      verdict,
      body,
      comments,
    };
    return { posted, lookup };
  }

  // The forge's review creation: the review (verdict, body, head, inline
  // comments) posted best-effort, and on a forge refusal of the inline
  // comment shape one summary-only retry so verdict and body still land.
  private async createForgejoReview(
    owner: string,
    name: string,
    input: ForgejoReviewInput,
  ): Promise<{ reviewId: string; inlineCommentsLanded: boolean }> {
    const forgeEvent =
      input.verdict === "APPROVE" ? "APPROVED" : "REQUEST_CHANGES";
    const url = `/api/v1/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pulls/${input.pr}/reviews`;
    try {
      return await this.postReviewPayload(url, forgeEvent, input, true);
    } catch (error) {
      if (error instanceof ForgejoHttpError && input.comments.length > 0) {
        return await this.postReviewPayload(url, forgeEvent, input, false);
      }
      throw error;
    }
  }

  // One review-creation post: inline comments ride when asked for; the
  // forge's id (empty when the reply carried none) and whether the
  // inline comments landed answer back.
  private async postReviewPayload(
    url: string,
    forgeEvent: string,
    input: ForgejoReviewInput,
    withComments: boolean,
  ): Promise<{ reviewId: string; inlineCommentsLanded: boolean }> {
    const response = await this.apiRequest(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        event: forgeEvent,
        body: input.body,
        commit_id: input.expectedHeadSha,
        comments: withComments
          ? input.comments.map((c) => ({
              path: c.path,
              new_position: c.line,
              body: c.body,
            }))
          : undefined,
      }),
    });
    const raw = (await response.json().catch(() => ({}))) as Record<
      string,
      unknown
    >;
    return {
      reviewId: String(raw.id ?? raw.ID ?? ""),
      inlineCommentsLanded: withComments,
    };
  }
  async postReview(input: ForgejoReviewInput): Promise<ForgejoPostedReview> {
    const key = `${input.repo}#${input.pr}@${input.expectedHeadSha}`;
    const existing = this.posted.get(key);
    if (existing) {
      return existing.posted;
    }
    // Re-check head via PR shape for expected-head rule enforcement at adapter.
    const current = await this.getPullRequest(input.repo, input.pr);
    if (current.headSha !== input.expectedHeadSha) {
      throw new ForgejoHttpError(
        409,
        `expected head ${input.expectedHeadSha} but PR head is ${current.headSha}`,
      );
    }
    const { owner, name } = splitRepo(input.repo);
    const { reviewId, inlineCommentsLanded } = await this.createForgejoReview(
      owner,
      name,
      input,
    );
    this.reviewCounter += 1;
    const reviewCommentId = reviewId || `review-${this.reviewCounter}`;
    const landedComments = inlineCommentsLanded ? input.comments : [];
    const commentRefs = landedComments.map((_c, index) => {
      this.commentCounter += 1;
      return { index, commentId: `comment-${this.commentCounter}` };
    });
    const posted = { reviewCommentId, commentRefs };
    const lookup: ForgejoPostedReviewLookup = {
      ...posted,
      verdict: input.verdict,
      body: input.body,
      comments: landedComments,
    };
    this.posted.set(key, { posted, lookup });

    return posted;
  }

  async postReply(input: {
    repo: string;
    pr: number;
    inReplyTo: string;
    body: string;
  }): Promise<{ commentId: string }> {
    const { owner, name } = splitRepo(input.repo);
    // Forgejo's issue-comments API does not attach a comment to an arbitrary
    // target comment id. Preserve the contract's thread intent explicitly in
    // content so inReplyTo is never silently discarded.
    const body = `In reply to comment ${input.inReplyTo}:\n\n${input.body}`;
    const response = await this.apiRequest(
      `/api/v1/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/issues/${input.pr}/comments`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ body }),
      },
    );
    const raw = (await response.json().catch(() => ({}))) as Record<
      string,
      unknown
    >;
    const id = String(raw.id ?? raw.ID ?? "");
    if (id) return { commentId: id };
    this.replyCounter += 1;
    return { commentId: `reply-${this.replyCounter}` };
  }

  async postFailureComment(input: {
    repo: string;
    pr: number;
    inReplyTo?: string;
    body: string;
  }): Promise<void> {
    const { owner, name } = splitRepo(input.repo);
    // If a thread target is provided, preserve it explicitly in content when
    // the forge API cannot place the comment in that thread directly.
    const body =
      input.inReplyTo !== undefined
        ? `Failure in reply to comment ${input.inReplyTo}:\n\n${input.body}`
        : input.body;
    await this.apiRequest(
      `/api/v1/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/issues/${input.pr}/comments`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ body }),
      },
    );
  }

  async clearReviewRequest(repo: string, pr: number): Promise<void> {
    const { owner, name } = splitRepo(repo);
    // The removal names the adapter's own reviewer row (the same login
    // the pending classification filters by); a login the forge will
    // not name leaves the row unaddressable, so the call refuses named
    // instead of clearing blind.
    const login = await this.getAuthenticatedLogin();
    if (!login) {
      throw new Error(
        "the adapter login could not be resolved; the pending review request cannot be cleared",
      );
    }
    try {
      await this.apiRequest(
        `/api/v1/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pulls/${pr}/requested_reviewers`,
        {
          method: "DELETE",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ reviewers: [login] }),
        },
      );
    } catch (error) {
      // 404 means the named reviewer is not on the requested list —
      // nothing pending for this login: the clear is idempotent and
      // answers all the same.
      if (error instanceof ForgejoHttpError && error.status === 404) {
        return;
      }
      throw error;
    }
  }
}

export function forgejoClient(opts: {
  baseUrl: string;
  token: string;
  timeoutMs?: number;
}): ForgejoClient {
  return new ForgejoApiClient(opts);
}
