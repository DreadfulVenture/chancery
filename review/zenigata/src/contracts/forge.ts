/**
 * The forge-agnostic contract the bot consumes. No type, field, or method
 * names a forge: the deployment's adapter implements it, and the in-repo
 * test double implements the same shapes. The interface spec for adapter
 * authors lives in review/zenigata/docs/forge-adapter.md.
 */

import { z } from "zod";

export type Verdict = "APPROVE" | "REQUEST_CHANGES";

export interface PrShape {
  repo: string;
  pr: number;
  headSha: string;
  baseSha: string;
  headRef: string;
  /** The PR's base branch. Refs, not SHAs, are what git fetch can rely on. */
  baseRef: string;
  /** A URL the bot may git-clone; the adapter composes any credentials. */
  cloneUrl: string;
  title: string;
  body: string;
  isFork: boolean;
}

export interface InlineComment {
  path: string;
  line: number;
  body: string;
}

export interface ReviewPayload {
  repo: string;
  pr: number;
  /** The head the review was produced against; the adapter refuses the post on mismatch. */
  expectedHeadSha: string;
  verdict: Verdict;
  body: string;
  comments: InlineComment[];
}

/** Comment references are opaque strings in the forge's own id space. */
export interface PostedReview {
  reviewCommentId: string;
  /** Maps the index of each inline comment in ReviewPayload.comments to its posted id. */
  commentRefs: Array<{ index: number; commentId: string }>;
}

/**
 * What the reconciliation lookup returns for a review the bot posted
 * against one head: the posted ids plus the verdict, body, and comments
 * exactly as they landed on the forge. The reply index needs the body and
 * comments, and the journal records the verdict.
 */
export interface PostedReviewLookup extends PostedReview {
  verdict: Verdict;
  body: string;
  comments: InlineComment[];
}

/**
 * A review request the forge still owes a verdict on (DV-620): the sweep
 * reads this answered against each open pull request. The adapter runs
 * the forge's own state vocabulary and id comparison; this shape is what
 * crosses the boundary.
 */
export interface PendingReviewRequest {
  /** The adapter's own login, when the unanswered request names it. */
  requestedBy: string[];
  /**
   * The unanswered request's row id, opaque and stable while the request
   * stays unanswered: the token the pending sweep keys its fire on, and
   * the signal of a fresh generation when it moves.
   */
  requestRowId: string;
  /**
   * When the request was made, ISO 8601, when the forge named it. The
   * sweep orders its journal against this stamp; without it the request
   * stays pending but never fires.
   */
  submittedAt?: string;
}

export interface ForgeAdapter {
  /**
   * The pull request's shape. `opts.signal` is a client-side-only abort
   * (the run's deadline); the wire contract is unchanged.
   */
  getPullRequest(
    repo: string,
    pr: number,
    opts?: { signal?: AbortSignal },
  ): Promise<PrShape>;
  /**
   * The bot's own review for one (repo, pr, headSha), or null when no
   * review by the bot exists for that head. The failure path runs it to
   * reconcile an in-flight post the client abandoned: an adapter that
   * already received the request may still complete it, and this call is
   * how the run finds out what actually landed. `opts.signal` bounds the
   * call the same way as the other reads.
   */
  getPostedReview(
    repo: string,
    pr: number,
    headSha: string,
    opts?: { signal?: AbortSignal },
  ): Promise<PostedReviewLookup | null>;
  /** The unified diff of the PR against its base. */
  getDiff(repo: string, pr: number): Promise<string>;
  /**
   * Post the review. `opts.signal` is a client-side-only abort: the bot
   * may abandon the in-flight request when its own run deadline fires.
   * The HTTP wire contract is unchanged.
   */
  postReview(
    review: ReviewPayload,
    opts?: { signal?: AbortSignal },
  ): Promise<PostedReview>;
  postReply(input: {
    repo: string;
    pr: number;
    inReplyTo: string;
    body: string;
  }): Promise<{ commentId: string }>;
  /** A failure comment carries no verdict and never carries labels. */
  postFailureComment(input: {
    repo: string;
    pr: number;
    inReplyTo?: string;
    body: string;
  }): Promise<void>;
  /**
   * The repo's open pull requests, the pending sweep's walk. The adapter
   * drives the pagination and answers the walk's whole set.
   */
  listOpenPullRequests(
    repo: string,
    opts?: { signal?: AbortSignal },
  ): Promise<Array<{ pr: number }>>;
  /**
   * The pending review request naming the bot's own login, or null when
   * none is pending — the sweep's one classification read per pull
   * request. A read that cannot prove the answer throws; the sweep
   * refuses that pull request named rather than classify blind.
   */
  getReviewRequest(
    repo: string,
    pr: number,
    opts?: { signal?: AbortSignal },
  ): Promise<PendingReviewRequest | null>;
  /**
   * Clear the pending review request naming the adapter's own login
   * (DV-703): the failed chain's post-exhaust leg, so the program's
   * error comment does not leave the request pending and a fresh
   * re-request generates a new request row the instant re-arm accepts.
   * Idempotent: nothing pending clears nothing and answers all the same.
   */
  clearReviewRequest(
    repo: string,
    pr: number,
    opts?: { signal?: AbortSignal },
  ): Promise<void>;
}

/**
 * Events the adapter delivers to the bot's intake (POST /v1/events,
 * authenticated with the inbound token). Comment ids are opaque strings.
 */
export type ForgeEvent =
  | {
      kind: "review_requested";
      eventId: string;
      repo: string;
      pr: number;
      requesterLogin: string;
      commentId: string;
      text: string;
    }
  | {
      kind: "reply";
      eventId: string;
      repo: string;
      pr: number;
      authorLogin: string;
      inReplyTo: string;
      commentId: string;
      text: string;
    };

/**
 * A repo is `owner/name` from a safe character set: these strings reach
 * metrics labels, slugs, and filesystem paths downstream, so anything
 * outside this shape is refused at intake.
 */
export const REPO_PATTERN = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;

/** The canonical intake schema; the double re-exports it for its fixtures. */
export const ForgeEventSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("review_requested"),
    eventId: z.string(),
    repo: z.string().regex(REPO_PATTERN, "must be owner/name"),
    pr: z.number().int().positive(),
    requesterLogin: z.string(),
    commentId: z.string(),
    text: z.string(),
  }),
  z.object({
    kind: z.literal("reply"),
    eventId: z.string(),
    repo: z.string().regex(REPO_PATTERN, "must be owner/name"),
    pr: z.number().int().positive(),
    authorLogin: z.string(),
    inReplyTo: z.string(),
    commentId: z.string(),
    text: z.string(),
  }),
]);

// The bot's own fire marker (DV-784): the intake schema above doesn't
// name it, so a delivered event can't claim it. The head sha a fire
// carries rides the same boundary (DV-713's head-keyed reconcile): the
// boot's fire records the head it fired for, the schema strips it from
// the wire, and the delivered branch's `headSha?: undefined` mirrors
// the strip in the type.
export type InternalOrigin = "internal";

export type ReviewRequestedEvent =
  | (Extract<ForgeEvent, { kind: "review_requested" }> & {
      origin?: undefined;
      headSha?: undefined;
    })
  | (Extract<ForgeEvent, { kind: "review_requested" }> & {
      origin: InternalOrigin;
      headSha?: string;
    });
