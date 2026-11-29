// The GitHub wakes' events and mails: the poll's reads laid into the
// kernel's privacy contract (id, ref, url, status, measure — no
// free-text field; the event id is the delivered marker's key), and the
// four mail builders the verdicts render — byte for byte today's mails.

import { mailEnvelope } from "../../coordinate/director/director.ts";
import type { AdoptedWatch, WatchEvent } from "./kernel.ts";
import type {
  ParsedComment,
  ParsedRecord,
  ParsedReview,
} from "./github-parse.ts";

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

// The terminal close: one mail, then the watch dissolves. The fixed id
// is the forge lifecycle's pattern — the dissolve makes it once-only.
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

// The verdicts, carried by the event's fields laid back out under the
// mail builders' own names. A field the event does not carry reads as
// undefined — the same absence the REST row's optional fields had.
export const eventValue = (
  event: WatchEvent,
  name: string,
): string | undefined =>
  event.fields.find((field) => field.name === name)?.value;

const watchHead = (watch: AdoptedWatch) =>
  `watch ${watch.id} — ${watch.kind} ${watch.repo}#${watch.ref}${watch.note ? ` — ${watch.note}` : ""}`;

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
