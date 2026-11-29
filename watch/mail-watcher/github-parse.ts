// The GitHub boundary's parsers: the pull/issue record, the review
// rows, and the comment rows, zod-shaped at the api's own answers, plus
// the Link header's last-page read the paging walks use.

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

// One parsed record, as the poll and the baseline carry it. `draft` and
// `merged` ride only the pull-request record.
export type ParsedRecord = {
  number: number;
  state: string;
  updatedAt: string;
  url?: string;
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
