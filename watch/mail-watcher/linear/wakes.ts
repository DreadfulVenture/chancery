// The Linear boundary and the wake classification: the issues query, the
// answer's zod shapes, the parsed page, and the wake candidates the
// source settles — plus the two mail renderings a settle sends. The
// source module owns the pass and the stamp machinery; this module owns
// everything the Linear api's own shape answers for.

import { mailEnvelope } from "../../../coordinate/director/director.ts";

import { z } from "zod";

// The per-issue comments read: the latest few, enough to name a comment
// bump. A bump whose window comes back full of fresh comments — at
// least this many unspent — may carry more the read did not serve, so
// it falls back to the ticket's change wake (one wake for the bump,
// every fresh id spent beside it) instead of per-comment wakes: the
// change is said once, and nothing the read could not carry is lost
// silently.
const LN_COMMENTS_PER_ISSUE = 5;

export const ISSUES_QUERY = `query WatchedIssues($filter: IssueFilter, $first: Int, $after: String) {
  issues(first: $first, after: $after, filter: $filter, orderBy: updatedAt) {
    nodes {
      id
      identifier
      title
      url
      updatedAt
      state { name }
      comments(last: ${LN_COMMENTS_PER_ISSUE}) {
        nodes {
          id
          createdAt
          user { name }
        }
      }
    }
    pageInfo { hasNextPage endCursor }
  }
}`;

// The answer's boundary shape. Linear reports query-level failures in a
// top-level `errors` array; `data` may be null beside it. A shape that
// drifts parses to null — the pass is skipped, the wake never invented.
const ZAnswer = z.looseObject({
  data: z
    .looseObject({
      issues: z.looseObject({
        nodes: z.array(z.unknown()),
        pageInfo: z.looseObject({
          hasNextPage: z.boolean().optional(),
          endCursor: z.string().nullish(),
        }),
      }),
    })
    .nullish(),
  errors: z.array(z.unknown()).optional(),
});

// The issue node's boundary shape: the fields a wake carries. A row
// that drifts parses to a dropped row.
const ZIssueNode = z.looseObject({
  id: z.string(),
  identifier: z.string(),
  title: z.string().nullish(),
  url: z.string().nullish(),
  updatedAt: z.string(),
  state: z.looseObject({ name: z.string().nullish() }).optional(),
  comments: z.looseObject({ nodes: z.array(z.unknown()) }).nullish(),
});

// One parsed comment, as the wake carries it.
export type ParsedComment = {
  id: string;
  createdAt: string;
  author?: string;
};

// One parsed issue, as the wake carries it.
export type ParsedIssue = {
  id: string;
  identifier: string;
  title?: string;
  url?: string;
  updatedAt: string;
  stateName?: string;
  comments: ParsedComment[];
};

const parseCommentNode = (raw: unknown): ParsedComment | null => {
  const parsed = z
    .looseObject({
      id: z.string(),
      createdAt: z.string(),
      user: z.looseObject({ name: z.string().nullish() }).nullish(),
    })
    .safeParse(raw);
  if (!parsed.success) return null;
  const id = parsed.data.id.trim();
  if (!id || !parsed.data.createdAt.trim()) return null;
  const author = parsed.data.user?.name;
  return {
    id,
    createdAt: parsed.data.createdAt,
    ...(typeof author === "string" && author.trim()
      ? { author: author.trim() }
      : {}),
  };
};

const parseIssueNode = (raw: unknown): ParsedIssue | null => {
  const parsed = ZIssueNode.safeParse(raw);
  if (!parsed.success) return null;
  const id = parsed.data.id.trim();
  const identifier = parsed.data.identifier.trim();
  const updatedAt = parsed.data.updatedAt.trim();
  if (!id || !identifier || !updatedAt) return null;
  const comments: ParsedComment[] = [];
  for (const rawComment of parsed.data.comments?.nodes ?? []) {
    const comment = parseCommentNode(rawComment);
    if (comment) comments.push(comment);
  }
  const stateName = parsed.data.state?.name;
  return {
    id,
    identifier,
    updatedAt,
    ...(typeof parsed.data.title === "string" && parsed.data.title.trim()
      ? { title: parsed.data.title.trim() }
      : {}),
    ...(typeof parsed.data.url === "string" && parsed.data.url.trim()
      ? { url: parsed.data.url.trim() }
      : {}),
    ...(typeof stateName === "string" && stateName.trim()
      ? { stateName: stateName.trim() }
      : {}),
    comments,
  };
};

// One issues page, parsed at the Linear boundary. Null when the answer
// is not an issues page (a query-level error included — said as the
// read's failure), and when the page claims more without carrying a
// cursor to walk with: a walk the answer leaves un pageable is a drift
// the pass cannot serve, not a list end. A node that fails to name
// itself is left out of the page and counted in `dropped` — the
// caller holds its window for the drop. The `served` count is the raw
// node count the answer carried; `dropped` is what the boundary could
// not name.
export function parseIssuePage(answer: unknown): {
  rows: ParsedIssue[];
  served: number;
  dropped: number;
  more: boolean;
  endCursor?: string;
} | null {
  const parsed = ZAnswer.safeParse(answer);
  if (!parsed.success) return null;
  if (parsed.data.errors && parsed.data.errors.length > 0) return null;
  const issues = parsed.data.data?.issues;
  if (!issues) return null;
  const rows: ParsedIssue[] = [];
  let dropped = 0;
  for (const raw of issues.nodes) {
    const issue = parseIssueNode(raw);
    if (issue) rows.push(issue);
    else dropped += 1;
  }
  const hasNext = issues.pageInfo.hasNextPage === true;
  const endCursor = issues.pageInfo.endCursor;
  if (hasNext && typeof endCursor !== "string") return null;
  return {
    rows,
    served: issues.nodes.length,
    dropped,
    more: hasNext,
    ...(typeof endCursor === "string" ? { endCursor } : {}),
  };
}

// One wake, classified from a changed issue: a comment wake (one per
// new comment, the comment's id the once-only marker) or the issue's
// own change wake (the bump's moment the marker). `alsoMark` carries
// the change marker a comment wake spends alongside its own, so the
// same bump never wakes twice.
export type ParsedWake = {
  kind: "comment" | "change";
  id: string;
  issue: ParsedIssue;
  comment?: ParsedComment;
  alsoMark: string[];
};

/**
 * The wake candidates from one read: the issues the read served,
 * filtered again after the read against the same `since` the wire
 * asked for (the temporal filter is never leaned on the wire alone —
 * the PagerDuty statuses[] rule), then classified per issue. The
 * candidates carry no delivered-marker filter — the settle loop owns
 * at-most-once, and a spent id must stay a candidate so a wake whose
 * write failed can still be found and its owed mail delivered. A
 * comment newer than the cursor is the bump: one candidate per
 * comment id, each carrying the bump's change marker in alsoMark, so
 * the bump mails once. The ticket's own change candidate rides behind
 * them and skips once that marker is spent — and wakes by itself when
 * no comment accounts for the bump (a spent comment's edit, a plain
 * edit, a state move). A window that comes back full of fresh
 * comments — at least the read's whole window — may carry more the
 * read did not serve, so it collapses to the single change candidate
 * carrying every fresh id in alsoMark: the change is said once, and
 * no comment the window could not carry is lost silently.
 */
export const classifyWakes = (
  issues: ParsedIssue[],
  sinceMs: number,
): ParsedWake[] => {
  const wakes: ParsedWake[] = [];
  for (const issue of issues) {
    const bumpedAt = Date.parse(issue.updatedAt);
    if (!Number.isFinite(bumpedAt) || bumpedAt < sinceMs) continue;
    const changeId = `${issue.id}:${issue.updatedAt}`;
    const freshByTime: ParsedComment[] = [];
    for (const comment of issue.comments) {
      const at = Date.parse(comment.createdAt);
      if (!Number.isFinite(at) || at < sinceMs) continue;
      freshByTime.push(comment);
    }
    if (freshByTime.length >= LN_COMMENTS_PER_ISSUE) {
      wakes.push({
        kind: "change",
        id: changeId,
        issue,
        alsoMark: freshByTime.map((comment) => comment.id),
      });
      continue;
    }
    for (const comment of freshByTime) {
      wakes.push({
        kind: "comment",
        id: comment.id,
        issue,
        comment,
        alsoMark: [changeId],
      });
    }
    wakes.push({ kind: "change", id: changeId, issue, alsoMark: [] });
  }
  return wakes;
};

// The change wake: one per bumped issue, carried by the ticket's own
// words — its identifier, its current state, its title, its url, the
// bump's moment. A wake is a prompt, not a diff: the woken session
// fetches the ticket's content when it acts.
export function changeMail(
  entry: LinearProjectEntry,
  rowId: string,
  wake: ParsedWake,
): string {
  const issue = wake.issue;
  const lines = [
    "Linear mail — ticket change",
    `watch ${rowId} — linear ${entry.project}${
      entry.note ? ` — ${entry.note}` : ""
    }`,
    "",
    `${issue.identifier} — changed`,
  ];
  if (issue.stateName) lines.push(`state ${issue.stateName}`);
  if (issue.title) lines.push(`title ${issue.title}`);
  if (issue.url) lines.push(`url ${issue.url}`);
  lines.push(`updated at ${issue.updatedAt}`);
  return mailEnvelope(lines);
}

// The comment wake: one per new comment id, carried by the ticket it
// landed on and the comment's author and moment. The comment's body
// never rides the mail — the woken session reads it in Linear.
export function commentMail(
  entry: LinearProjectEntry,
  rowId: string,
  wake: ParsedWake,
): string {
  const issue = wake.issue;
  const comment = wake.comment!;
  const lines = [
    "Linear mail — ticket comment",
    `watch ${rowId} — linear ${entry.project}${
      entry.note ? ` — ${entry.note}` : ""
    }`,
    "",
    `${issue.identifier} — comment ${comment.id}`,
  ];
  if (comment.author)
    lines.push(`by ${comment.author} at ${comment.createdAt}`);
  else lines.push(`at ${comment.createdAt}`);
  if (issue.url) lines.push(`url ${issue.url}`);
  return mailEnvelope(lines);
}
