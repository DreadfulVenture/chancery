/**
 * The status suite's shared scaffolding: the harness registry and its
 * after-each cleanup, the capturing log, the status and page reads, the
 * projection row count, the gated and hanging session-driver wraps, and
 * the seeded journal records.
 */

import { DatabaseSync } from "node:sqlite";
import { afterEach, expect } from "vitest";
import type { Logger } from "../src/ctx.js";
import type { SessionDriver } from "../src/contracts/session.js";
import type {
  JournalLine,
  JournalRecord,
  ReviewRecord,
} from "../src/journal.js";
import { REPO, intakeUrl, startHarness, type Harness } from "./helpers.js";

const harnesses: Harness[] = [];

export async function harness(
  options: Parameters<typeof startHarness>[0],
): Promise<Harness> {
  const h = await startHarness(options);
  harnesses.push(h);
  return h;
}

afterEach(async () => {
  await Promise.all(harnesses.splice(0).map((h) => h.handle.close()));
});

const capturingLog = (): { logger: Logger; lines: string[] } => {
  const lines: string[] = [];
  return {
    logger: {
      info: (message) => lines.push(message),
      error: (message) => lines.push(message),
    },
    lines,
  };
};

const fetchStatus = async (harness: Harness): Promise<StatusData> => {
  const response = await fetch(`${intakeUrl(harness)}/status`);
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toContain("application/json");
  return (await response.json()) as StatusData;
};

/** The page feed: the UI app's data source, /page's full data model. */
const fetchPage = async (harness: Harness): Promise<PageData> => {
  const response = await fetch(`${intakeUrl(harness)}/page`);
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toContain("application/json");
  return (await response.json()) as PageData;
};

/** The rows the projection file holds, counted through plain SQL. */
const countRows = (path: string): number => {
  const db = new DatabaseSync(path);
  try {
    return (db.prepare("SELECT COUNT(*) AS n FROM runs").get() as { n: number })
      .n;
  } finally {
    db.close();
  }
};

/** Wrap the session driver so its first prompt parks on a gate. */
const gated =
  (gate: Promise<void>) =>
  (inner: SessionDriver): SessionDriver => ({
    createSession: (directory, agent, opts) =>
      inner.createSession(directory, agent, opts),
    prompt: (sessionId, text, opts) =>
      gate.then(() => inner.prompt(sessionId, text, opts)),
    readOutput: (sessionId, opts) => inner.readOutput(sessionId, opts),
    transcript: (sessionId, opts) => inner.transcript(sessionId, opts),
    dispose: (sessionId) => inner.dispose(sessionId),
  });

/**
 * Wrap the session driver so its transcript read hangs until the bound
 * aborts it: the promise settles only through the signal, so a test can
 * tell a cancelled read (the signal reached the driver) from an
 * abandoned one (the promise never settles).
 */
const hangingTranscript =
  (onAbort: () => void) =>
  (inner: SessionDriver): SessionDriver => ({
    createSession: (directory, agent, opts) =>
      inner.createSession(directory, agent, opts),
    prompt: (sessionId, text, opts) => inner.prompt(sessionId, text, opts),
    readOutput: (sessionId, opts) => inner.readOutput(sessionId, opts),
    transcript: (sessionId, opts) =>
      new Promise((_, reject) => {
        opts?.signal?.addEventListener("abort", () => {
          onAbort();
          reject(new Error("the transcript read was aborted"));
        });
      }),
    dispose: (sessionId) => inner.dispose(sessionId),
  });

/** One terminal review record for a pre-seeded journal. */
const settledRecord = (
  n: number,
  verdict: string | undefined,
): ReviewRecord => ({
  ts: `2026-11-16T10:00:${String(n).padStart(2, "0")}.000Z`,
  type: "review",
  reviewId: `rev-${n}`,
  repo: REPO,
  pr: n,
  eventId: `evt-w${n}`,
  commentId: `c-${n}`,
  requester: "example-user",
  phases: [{ phase: "intake", durationMs: n }],
  inlineComments: 0,
  humanizer: { changed: false },
  ...(verdict === undefined ? {} : { verdict }),
  outcome: verdict === undefined ? "failed" : "posted",
  ...(verdict === undefined
    ? { failure: { stage: "blind", message: `run ${n} failed` } }
    : {}),
});

/** The posted shape, fattened to `body` bytes so the records are big. */
const fatRecord = (n: number, bodyChars: number): ReviewRecord => ({
  ts: `2026-11-16T11:00:${String(n).padStart(2, "0")}.000Z`,
  type: "review",
  reviewId: `rev-fat-${n}`,
  repo: REPO,
  pr: n,
  eventId: `evt-fat-${n}`,
  commentId: `c-${n}`,
  requester: "example-user",
  phases: [{ phase: "intake", durationMs: n }],
  inlineComments: 0,
  humanizer: { changed: false },
  verdict: "APPROVE",
  outcome: "posted",
  body: "x".repeat(bodyChars),
  comments: [],
  posted: { reviewCommentId: `rc-${n}`, commentRefs: [] },
});

export {
  capturingLog,
  fetchStatus,
  fetchPage,
  countRows,
  gated,
  hangingTranscript,
  settledRecord,
  fatRecord,
};

/** A Clock the test moves in whole steps, so each stamp is a known value. */
export const ledgerClock = () => {
  let now = 1_000_000;
  return {
    now: () => now,
    advance: (ms: number) => {
      now += ms;
    },
  };
};

/** One journaled start for the projection's unit fixtures. */
export const unitStart = (eventId: string, ts: string): JournalRecord => ({
  ts,
  type: "review-start",
  eventId,
  repo: REPO,
  pr: 9,
  commentId: "c-9",
  eventKind: "review_requested",
});

/** One terminal review record for the projection's unit fixtures. */
export const unitTerminal = (
  eventId: string,
  ts: string,
  over: Partial<ReviewRecord> = {},
): ReviewRecord => ({
  ts,
  type: "review",
  reviewId: `rev-${eventId}`,
  repo: REPO,
  pr: 9,
  eventId,
  commentId: "c-9",
  requester: "example-user",
  phases: [{ phase: "intake", durationMs: 3 }],
  inlineComments: 0,
  humanizer: { changed: false },
  outcome: "posted",
  ...over,
});

/** Walk-shaped lines, as the boot walk yields them. */
export const asLines = (values: unknown[]): JournalLine[] =>
  values.map((value, index) => ({
    line: index + 1,
    label: `journal line ${index + 1}`,
    value,
  }));

/** The projection's raw row state, read through plain SQL. */
export const states = (path: string): Array<Record<string, unknown>> => {
  const db = new DatabaseSync(path);
  try {
    return db.prepare("SELECT * FROM runs").all() as Array<
      Record<string, unknown>
    >;
  } finally {
    db.close();
  }
};

export const projectionClock = () => {
  let now = 1731753600000;
  return { now: () => now++ };
};

export const ledgerStart = (eventId: string): ReviewStartRecord => ({
  ts: "2026-11-16T09:00:00.000Z",
  type: "review-start",
  eventId,
  repo: REPO,
  pr: 9,
  commentId: "c-9",
  eventKind: "review_requested",
});
