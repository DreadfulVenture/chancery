/**
 * The pending sweep's unit-test scaffolding: the tmp state-dir registry
 * and its after-each cleanup, the frozen clock's stamps, the journal
 * record seeds, the unit double factory, and the sweeper under test.
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach } from "vitest";
import {
  SWEEP_REQUESTER_LOGIN,
  createPendingSweeper,
  type PendingSweepSummary,
  type PendingSweeper,
} from "../src/pending-sweep.js";
import type { Config } from "../src/config.js";
import { ForgeDouble, type SeededPr } from "../src/adapters/forge-double.js";
import type { ReviewRequestedEvent } from "../src/pipeline.js";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

export const stateDir = async (): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), "zenigata-pending-"));
  dirs.push(dir);
  return dir;
};

export const iso = (epochMs: number): string => new Date(epochMs).toISOString();
export const HOUR = 3600_000;
export const NOW = 1_700_000_000_000;

/** A review event or start record the journal might carry. */
export const reviewRecord = (
  ts: string,
  over: Partial<{ type: string; outcome: string }> = {},
): Record<string, unknown> => ({
  ts,
  type: over.type ?? "review",
  reviewId: "r-1",
  eventId: "evt-1",
  repo: "acme/widget",
  pr: 1,
  requester: "wemmick",
  phases: [],
  inlineComments: 0,
  outcome: over.outcome ?? "posted",
});

export const config = (stateDirPath: string): Config =>
  ({
    listenPort: 0,
    stateDir: stateDirPath,
    worktreesDir: stateDirPath,
    allowedLogins: [SWEEP_REQUESTER_LOGIN, "wemmick"],
    humans: [],
    adapterUrl: "http://127.0.0.1:9",
    forgeUrl: "https://forge.example",
    adapterToken: "x",
    eventToken: "x",
    opencodeUrl: "http://127.0.0.1:9",
    memoryUrl: "http://127.0.0.1:9",
    reviewTimeoutSeconds: 300,
    agent: "build",
    turnPollSeconds: 5,
    turnBudgetSeconds: 600,
    retentionWindowSeconds: 0,
    retryPolicy: "never",
  }) as unknown as Config;

/** A seeded PR the unit double never reads beyond its key. */
const barePr = (repo: string, pr: number): SeededPr => ({
  repo,
  pr,
  headSha: "head",
  baseSha: "base",
  headRef: "feature",
  baseRef: "main",
  cloneUrl: "https://forge.example/.git",
  title: "t",
  body: "b",
  isFork: false,
  diff: "diff",
});

/** A unit double: PRs seeded for the list walk, pending states set per test. */
export function forgeWithPending(
  prs: Array<{ repo: string; pr: number }> = [{ repo: "acme/widget", pr: 1 }],
): ForgeDouble {
  const seeded: Record<string, SeededPr> = {};
  for (const { repo, pr } of prs) {
    seeded[`${repo}#${pr}`] = barePr(repo, pr);
  }
  return new ForgeDouble({ prs: seeded });
}

/**
 * The audit seed: one old journal record naming a repo, the history the
 * sweeps' walk scope comes from. Its stamp sits two hours back, older
 * than every pending marker the tests make, so the stamp leg never
 * holds a generation on it.
 */
export const auditSeed = (
  repo = "acme/widget",
  pr = 1,
): Record<string, unknown> => ({
  ts: iso(NOW - 2 * HOUR),
  type: "review",
  reviewId: `audit-${repo}-${pr}`,
  eventId: `audit-${repo}-${pr}`,
  repo,
  pr,
  requester: "wemmick",
  phases: [],
  inlineComments: 0,
  outcome: "posted",
});

export const sweeper = (
  forge: ForgeDouble | (SeededPr extends never ? never : object),
  opts: {
    dir: string;
  },
  fire: (event: ReviewRequestedEvent) => void,
): PendingSweeper =>
  createPendingSweeper({
    config: config(opts.dir),
    forge: forge as Parameters<typeof createPendingSweeper>[0]["forge"],
    fire,
    logger: { info: () => {}, error: (message: string) => void message },
    clock: { now: () => NOW },
  });

export const pending = (
  requestRowId: string,
  submittedAt?: string,
): {
  requestedBy: string[];
  requestRowId: string;
  submittedAt?: string;
} => ({
  requestedBy: ["zenigata"],
  requestRowId,
  ...(submittedAt ? { submittedAt } : {}),
});

export const fired = (
  summary: PendingSweepSummary,
): PendingSweepSummary["rows"] =>
  summary.rows.filter((row) => row.status === "fired");
