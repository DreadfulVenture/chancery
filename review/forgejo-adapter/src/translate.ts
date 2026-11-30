import { z } from "zod";

const repoPattern = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;

export const ForgeEventSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("review_requested"),
    eventId: z.string(),
    repo: z.string().regex(repoPattern, "must be owner/name"),
    pr: z.number().int().positive(),
    requesterLogin: z.string(),
    commentId: z.string(),
    text: z.string(),
  }),
  z.object({
    kind: z.literal("reply"),
    eventId: z.string(),
    repo: z.string().regex(repoPattern, "must be owner/name"),
    pr: z.number().int().positive(),
    authorLogin: z.string(),
    inReplyTo: z.string(),
    commentId: z.string(),
    text: z.string(),
  }),
]);

export type ForgeEvent = z.infer<typeof ForgeEventSchema>;

// A webhook payload row: JSON fields of unknown shape. row() narrows
// one level at a time — every field the reader descends into comes back
// as {} when absent or not an object, so the field reads stay the
// optional-chain equivalents the untyped version used.
type Row = { [key: string]: unknown };
const row = (value: unknown): Row =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Row)
    : {};

function repoFullName(payload: unknown): string | undefined {
  const repository = row(row(payload).repository);
  const full = repository.full_name;
  if (typeof full === "string" && repoPattern.test(full)) return full;
  const owner = row(repository.owner);
  const ownerLogin = owner.login ?? owner.username;
  const name = repository.name;
  if (typeof ownerLogin === "string" && typeof name === "string") {
    const candidate = `${ownerLogin}/${name}`;
    if (repoPattern.test(candidate)) return candidate;
  }
  return undefined;
}

function deliveryEventId(
  deliveryId: string | undefined,
  fallback: string,
): string {
  if (deliveryId && deliveryId.trim() !== "") return deliveryId;
  return fallback;
}

/**
 * Translate a Forgejo webhook into a contract-shaped event, or null when the
 * webhook does not map to a supported contract event. Unsupported events are
 * intentionally ignored (no third event kind is invented).
 */
export function translateForgejoWebhook(opts: {
  event: string;
  deliveryId?: string;
  payload: unknown;
}): ForgeEvent | null {
  const { event, deliveryId, payload } = opts;
  const repo = repoFullName(payload);
  if (!repo) return null;

  if (event === "pull_request") {
    return translateReviewRequested(payload, repo, deliveryId);
  }

  if (event === "pull_request_comment" || event === "issue_comment") {
    return translateComment(payload, repo, deliveryId);
  }

  return null;
}

// The pull_request event's review_requested action: the forge's
// re-request of a review. The event's identity is the forge delivery
// id, so each re-request of the same PR is a fresh event even though
// the reviewer's id never changes; the same delivery replayed stays one
// identity. commentId is metadata: the requested reviewer's forge id,
// the stable repeat in the webhook payload, carried for narration.
function translateReviewRequested(
  payload: unknown,
  repo: string,
  deliveryId: string | undefined,
): ForgeEvent | null {
  const p = row(payload);
  if (String(p.action ?? "") !== "review_requested") return null;
  const pull = row(p.pull_request);
  const pr = Number(pull.number ?? p.number);
  if (!Number.isInteger(pr) || pr <= 0) return null;
  const sender = row(p.sender);
  const requesterLogin = String(sender.login ?? sender.username ?? "unknown");
  const commentId = String(
    row(p.requested_reviewer).id ?? pull.id ?? `review-request-${pr}`,
  );
  const text = String(
    pull.title ? `review requested: ${pull.title}` : "review requested",
  );
  const translated: ForgeEvent = {
    kind: "review_requested",
    eventId: deliveryEventId(
      deliveryId,
      `pr-${repo}-${pr}-review_requested-${commentId}`,
    ),
    repo,
    pr,
    requesterLogin,
    commentId,
    text,
  };
  return ForgeEventSchema.parse(translated);
}

// The comment event's created action: only PR-related issue comments
// translate, and only into a reply when the forge payload provides a
// reply target — the contract requires inReplyTo. A top-level comment
// is ordinary chatter now: the comment-review summon command was
// removed, so no comment text names a trigger. Mentions map to
// nothing, and the forge review re-request is the trigger surface —
// zenigata reviews when a human asks.
function translateComment(
  payload: unknown,
  repo: string,
  deliveryId: string | undefined,
): ForgeEvent | null {
  const p = row(payload);
  if (String(p.action ?? "") !== "created") return null;
  const pull = row(p.pull_request);
  const issue = row(p.issue);
  const prNumber = Number(
    pull.number ?? issue.number ?? row(issue.pull_request).number,
  );
  const isPr = Boolean(p.pull_request || issue.pull_request);
  if (!isPr || !Number.isInteger(prNumber) || prNumber <= 0) return null;
  const comment = row(p.comment);
  const commentId = comment.id != null ? String(comment.id) : "";
  if (!commentId) return null;
  const inReplyToRaw =
    comment.in_reply_to_id ??
    comment.in_reply_to ??
    comment.reply_to ??
    p.in_reply_to;
  const inReplyTo = inReplyToRaw != null ? String(inReplyToRaw) : "";
  if (!inReplyTo) return null;
  const sender = row(p.sender);
  const commenter = row(comment.user);
  const translated: ForgeEvent = {
    kind: "reply",
    eventId: deliveryEventId(
      deliveryId,
      `comment-${repo}-${prNumber}-${commentId}`,
    ),
    repo,
    pr: prNumber,
    authorLogin: String(
      commenter.login ?? commenter.username ?? sender.login ?? "unknown",
    ),
    inReplyTo,
    commentId,
    text: typeof comment.body === "string" ? comment.body : "",
  };
  return ForgeEventSchema.parse(translated);
}
