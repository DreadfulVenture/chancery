// The GitHub wakes' events and mails: the poll's reads laid into the
// kernel's privacy contract (id, ref, url, status, measure — no
// free-text field; the event id is the delivered marker's key), and the
// mail builders the verdicts render.

import { mailEnvelope } from "../../../coordinate/director/director.ts";
import type { AdoptedWatch, WatchEvent } from "../kernel/kernel.ts";
import {
  foldOf,
  type CiVerdict,
  type ParsedComment,
  type ParsedNotification,
  type ParsedRecord,
  type ParsedReview,
  type ParsedTimelineEvent,
} from "./parse.ts";

// The events the source's poll answers: the poll's reads, laid onto the
// kernel's privacy contract — id, ref, url, status, measure, and no
// free-text field. The event id is the delivered marker's key.
export const reviewEventOf = (review: ParsedReview): WatchEvent => ({
  id: `r${review.id}`,
  type: "review",
  fields: [
    { kind: "id", name: "review", value: String(review.id) },
    { kind: "ref", name: "reviewer", value: review.reviewer! },
    { kind: "status", name: "review-state", value: review.state },
    ...(review.url
      ? [{ kind: "url", name: "review-url", value: review.url }]
      : []),
  ],
});

export const commentEventOf = (comment: ParsedComment): WatchEvent => ({
  id: `c${comment.id}`,
  type: "comment",
  fields: [
    { kind: "id", name: "comment", value: String(comment.id) },
    ...(comment.author
      ? [{ kind: "ref", name: "author", value: comment.author }]
      : []),
    ...(comment.url
      ? [{ kind: "url", name: "comment-url", value: comment.url }]
      : []),
  ],
});

// The review request's marker and event. The marker is the thread id
// AND the updated_at together: the feed's rows re-serve pass after
// pass — the read includes read threads, and the watcher never marks a
// thread read — so an unchanged row must not re-wake, while a thread
// whose updated_at bumps is a new marker and a new wake. The event's
// type is the request's own, never a review variant: a request aimed
// at the user is not a review. The reason rides the event (the api's
// own spelling) so the mail says what it is — a review request or a
// mention.
export const notificationMarkerOf = (row: ParsedNotification): string =>
  `n${row.threadId}@${row.updatedAt}`;

export const notificationEventOf = (row: ParsedNotification): WatchEvent => ({
  id: notificationMarkerOf(row),
  type: "review-request",
  fields: [
    { kind: "id", name: "thread", value: row.threadId },
    { kind: "status", name: "reason", value: row.reason },
    { kind: "ref", name: "pr", value: `${row.repo}#${row.number}` },
    ...(row.url ? [{ kind: "url", name: "pr-url", value: row.url }] : []),
  ],
});

// The reviewer watch's wakes (the github-reviewer kind). Each wake is
// one timeline event, the marker prefixed t so the timeline's id space
// can never collide with the other families' markers inside one row.
// The PR identity and url ride every event; the request carries who
// asked and who or what team was asked, plus the first-vs-re-request
// round when the reviews read settled it; the mention carries that the
// user was mentioned — never the comment that mentioned (free text
// stops at the parser).

export type ReviewerAim = { how: "user" } | { how: "team"; team: string };

export const reviewerRequestEventOf = (
  row: Extract<ParsedTimelineEvent, { kind: "request" }>,
  pr: string,
  aim: ReviewerAim,
  round: "first" | "re-request" | undefined,
  url: string | undefined,
): WatchEvent => ({
  id: `t${row.id}`,
  type: "review-request",
  fields: [
    { kind: "id", name: "timeline-event", value: row.id },
    { kind: "ref", name: "pr", value: pr },
    ...(row.requester
      ? [{ kind: "ref" as const, name: "requester", value: row.requester }]
      : []),
    ...(aim.how === "user"
      ? [
          {
            kind: "ref" as const,
            name: "requested-reviewer",
            value: row.reviewer!,
          },
        ]
      : [{ kind: "ref" as const, name: "requested-team", value: aim.team }]),
    ...(round
      ? [{ kind: "status" as const, name: "round", value: round }]
      : []),
    ...(url ? [{ kind: "url" as const, name: "pr-url", value: url }] : []),
  ],
});

export const reviewerMentionEventOf = (
  row: Extract<ParsedTimelineEvent, { kind: "mention" }>,
  pr: string,
  url: string | undefined,
): WatchEvent => ({
  id: `t${row.id}`,
  type: "mention",
  fields: [
    { kind: "id", name: "timeline-event", value: row.id },
    { kind: "ref", name: "pr", value: pr },
    ...(url ? [{ kind: "url", name: "pr-url", value: url }] : []),
  ],
});

// The reviewer watch's close: a silent terminal — the PR closed or
// merged dissolves the watch with no mail (the operator's explicit
// call; the github-pr watch's terminal mails, this one does not). The
// how field rides only for the dissolve's debug line.
export const reviewerClosedEventOf = (record: ParsedRecord): WatchEvent => ({
  id: "closed",
  type: "closed",
  terminal: true,
  silent: true,
  fields: [
    { kind: "id", name: "lifecycle", value: "closed" },
    {
      kind: "status",
      name: "how",
      value: record.merged ? "merged" : "closed unmerged",
    },
  ],
});

export const changeEventOf = (record: ParsedRecord): WatchEvent => ({
  id: `chg@${record.updatedAt}`,
  type: "change",
  fields: [
    { kind: "id", name: "change", value: record.updatedAt },
    { kind: "status", name: "state", value: record.state },
    ...(typeof record.draft === "boolean"
      ? [
          {
            kind: "status",
            name: "draft",
            value: record.draft ? "true" : "false",
          },
        ]
      : []),
    { kind: "measure", name: "updated-at", value: record.updatedAt },
    ...(record.url ? [{ kind: "url", name: "pr-url", value: record.url }] : []),
  ],
});

// The branch watch's silent dissolve at the branch's death: a merged
// branch is not actionable news — the watch's only wake was the head's
// CI verdict, and the merge is the outcome the registering flow already
// knows. The dissolve is the whole delivery; no forget follows it. The
// how field rides only for the dissolve's debug line.
export const branchGoneEventOf = (): WatchEvent => ({
  id: "gone",
  type: "closed",
  terminal: true,
  silent: true,
  fields: [
    { kind: "id", name: "lifecycle", value: "gone" },
    { kind: "status", name: "how", value: "branch absent on the remote" },
  ],
});

// The terminal close: one mail, then the watch dissolves. The fixed id
// is the Forgejo lifecycle's pattern — the dissolve makes it once-only.
export const closedEventOf = (record: ParsedRecord): WatchEvent => {
  const at = record.merged ? record.mergedAt : record.closedAt;
  return {
    id: "closed",
    type: "closed",
    terminal: true,
    fields: [
      { kind: "id", name: "lifecycle", value: "closed" },
      {
        kind: "status",
        name: "how",
        value: record.merged ? "merged" : "closed unmerged",
      },
      ...(at ? [{ kind: "measure", name: "closed-at", value: at }] : []),
    ],
  };
};

// The head's CI verdict: one per head sha, the sha in the marker key, so
// a pushed new head arms a fresh verdict and the old head's never
// re-wakes. The failing checks ride as refs — the names CI reports them
// under, never their output.
export const ciEventOf = (
  sha: string,
  verdict: Extract<CiVerdict, { state: "done" }>,
): WatchEvent => ({
  id: `ci@${sha}`,
  type: "ci",
  fields: [
    { kind: "id", name: "ci", value: sha },
    { kind: "ref", name: "sha", value: sha },
    { kind: "status", name: "verdict", value: verdict.verdict },
    { kind: "measure", name: "workflow-runs", value: String(verdict.runs) },
    { kind: "measure", name: "statuses", value: String(verdict.statuses) },
    { kind: "measure", name: "check-runs", value: String(verdict.checks) },
    ...verdict.failing.map((name) => ({
      kind: "ref" as const,
      name: "failing",
      value: name,
    })),
    ...(verdict.failingMore > 0
      ? [
          {
            kind: "measure" as const,
            name: "failing-more",
            value: String(verdict.failingMore),
          },
        ]
      : []),
    ...(verdict.url
      ? [{ kind: "url" as const, name: "ci-url", value: verdict.url }]
      : []),
  ],
});

// The verdicts, carried by the event's fields laid back out under the
// mail builders' own names. A field the event does not carry reads as
// undefined — the same absence the REST row's optional fields had.
export const eventValue = (
  event: WatchEvent,
  name: string,
): string | undefined =>
  event.fields.find((field) => field.name === name)?.value;

const watchTarget = (watch: AdoptedWatch) =>
  watch.kind === "github-branch"
    ? `${watch.repo} branch ${watch.ref}`
    : watch.kind === "github-notifications"
      ? `the ${watch.ref} feed`
      : `${watch.repo}#${watch.ref}`;

const watchHead = (watch: AdoptedWatch) =>
  `watch ${watch.id} — ${watch.kind} ${watchTarget(watch)}${watch.note ? ` — ${watch.note}` : ""}`;

const surface = (kind: string) => (kind === "github-pr" ? "PR" : "issue");

export const reviewMail = (watch: AdoptedWatch, event: WatchEvent): string => {
  const lines = [
    "GitHub mail — PR review",
    watchHead(watch),
    "",
    `review ${eventValue(event, "review")} by ${eventValue(event, "reviewer")} — ${eventValue(event, "review-state")} on ${watch.repo}#${watch.ref}`,
  ];
  if (eventValue(event, "review-url"))
    lines.push(`url ${eventValue(event, "review-url")}`);
  return mailEnvelope(lines);
};

export const commentMail = (watch: AdoptedWatch, event: WatchEvent): string => {
  const lines = [
    `GitHub mail — ${surface(watch.kind)} comment`,
    watchHead(watch),
    "",
    `${watch.repo}#${watch.ref} — comment ${eventValue(event, "comment")}`,
  ];
  if (eventValue(event, "author"))
    lines.push(`by ${eventValue(event, "author")}`);
  if (eventValue(event, "comment-url"))
    lines.push(`url ${eventValue(event, "comment-url")}`);
  return mailEnvelope(lines);
};

export const changeMail = (watch: AdoptedWatch, event: WatchEvent): string => {
  const lines = [
    `GitHub mail — ${surface(watch.kind)} change`,
    watchHead(watch),
    "",
    `${watch.repo}#${watch.ref} — changed`,
    `state ${eventValue(event, "state")}`,
  ];
  if (eventValue(event, "draft") === "true") lines.push("draft");
  if (eventValue(event, "updated-at"))
    lines.push(`updated at ${eventValue(event, "updated-at")}`);
  if (eventValue(event, "pr-url"))
    lines.push(`url ${eventValue(event, "pr-url")}`);
  return mailEnvelope(lines);
};

// The feed's wake mail: what it is — a review request or a mention,
// per the row's reason; never a review variant. The line states the
// request, never its arrival: the wake reads a bumped review_requested
// row, and the parser's comment carries the reason-trust caveat. The
// subject url is the api row's own pointer; the PR title the feed
// carries has nowhere to ride and must not. The url and the repo name
// it carries ride the wire, so both take the CI labels'
// control-character fold — one clean line each, no smuggled line break.
export const reviewRequestMail = (
  watch: AdoptedWatch,
  event: WatchEvent,
): string => {
  const mention = eventValue(event, "reason") === "mention";
  const lines = [
    mention ? "GitHub mail — mention" : "GitHub mail — review request",
    watchHead(watch),
    "",
    `${mention ? "mention of you" : "review request for you"} on ${foldOf(eventValue(event, "pr") ?? "")}`,
  ];
  if (eventValue(event, "pr-url"))
    lines.push(`url ${foldOf(eventValue(event, "pr-url")!)}`);
  return mailEnvelope(lines);
};

// The reviewer watch's mails: what it is — a request or a mention,
// never a review variant. A user-aimed request reads "review request
// for you" (or "review re-request" when the round settled on a
// re-request); a team-aimed one names the team; a mention reads
// "mention of you". The who-asked line names the requester's login;
// a mention's row carries no asker at all (the docs' actor sentence
// names the mentioned user, and the comment that did the mentioning is
// free text that stops at the parser).
export const reviewerRequestMail = (
  watch: AdoptedWatch,
  event: WatchEvent,
): string => {
  const team = eventValue(event, "requested-team");
  const reRequested = eventValue(event, "round") === "re-request";
  const lines = [
    "GitHub mail — review request",
    watchHead(watch),
    "",
    `${
      team
        ? `review request for your team ${team}`
        : reRequested
          ? "review re-request for you"
          : "review request for you"
    } on ${eventValue(event, "pr") ?? `${watch.repo}#${watch.ref}`}`,
  ];
  if (eventValue(event, "requester"))
    lines.push(`asked by ${eventValue(event, "requester")}`);
  if (eventValue(event, "round"))
    lines.push(`round ${eventValue(event, "round")}`);
  if (eventValue(event, "pr-url"))
    lines.push(`url ${eventValue(event, "pr-url")}`);
  return mailEnvelope(lines);
};

export const reviewerMentionMail = (
  watch: AdoptedWatch,
  event: WatchEvent,
): string => {
  const lines = [
    "GitHub mail — mention",
    watchHead(watch),
    "",
    `mention of you on ${eventValue(event, "pr") ?? `${watch.repo}#${watch.ref}`}`,
  ];
  if (eventValue(event, "pr-url"))
    lines.push(`url ${eventValue(event, "pr-url")}`);
  return mailEnvelope(lines);
};

export const ciMail = (watch: AdoptedWatch, event: WatchEvent): string => {
  const failing = event.fields
    .filter((field) => field.name === "failing")
    .map((field) => field.value);
  const more = eventValue(event, "failing-more");
  const lines = [
    "GitHub mail — CI verdict",
    watchHead(watch),
    "",
    `${watchTarget(watch)} — CI ${eventValue(event, "verdict")} on ${eventValue(event, "sha")}`,
    `workflow runs ${eventValue(event, "workflow-runs")}, statuses ${eventValue(event, "statuses")}, check runs ${eventValue(event, "check-runs")}`,
  ];
  if (failing.length > 0) {
    lines.push(
      `failing: ${failing.join(", ")}${more ? ` (and ${more} more)` : ""}`,
    );
  }
  if (eventValue(event, "ci-url"))
    lines.push(`url ${eventValue(event, "ci-url")}`);
  return mailEnvelope(lines);
};

export const closedMail = (watch: AdoptedWatch, event: WatchEvent): string => {
  const at = eventValue(event, "closed-at");
  const lines = [
    "GitHub mail — watch closed",
    watchHead(watch),
    "",
    at
      ? `PR ${watch.repo}#${watch.ref} closed: ${eventValue(event, "how")} at ${at}`
      : `PR ${watch.repo}#${watch.ref} closed: ${eventValue(event, "how")}`,
  ];
  return mailEnvelope(lines);
};
