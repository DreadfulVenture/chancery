/**
 * The pending sweep in the retired world (DV-714): the allowlist that
 * named the walk's repo scope is gone, the sweeps carry no scope, and
 * the walk rests at the idle pass. The sweep's summary still answers:
 * the status surface reads it at every render.
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createPendingSweeper,
  type PendingSweeper,
} from "../src/pending-sweep.js";
import type { Config } from "../src/config.js";
import { ForgeDouble } from "../src/adapters/forge-double.js";
import type { ReviewRequestedEvent } from "../src/pipeline.js";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

const stateDir = async (): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), "zenigata-pending-"));
  dirs.push(dir);
  return dir;
};

const iso = (epochMs: number): string => new Date(epochMs).toISOString();
const NOW = 1_700_000_000_000;

const config = (stateDirPath: string): Config =>
  ({
    listenPort: 0,
    stateDir: stateDirPath,
    worktreesDir: stateDirPath,
    allowedLogins: ["wemmick"],
    humans: [],
    adapterUrl: "http://127.0.0.1:9",
    forgeUrl: "https://forge.example",
    adapterToken: "x",
    eventToken: "x",
    opencodeUrl: "http://127.0.0.1:9",
    reviewTimeoutSeconds: 300,
    agent: "build",
    turnPollSeconds: 5,
    turnBudgetSeconds: 600,
    retentionWindowSeconds: 0,
    retryPolicy: "never",
  }) as unknown as Config;

const sweeper = (
  dir: string,
  fire: (event: ReviewRequestedEvent) => void = () => {},
): PendingSweeper =>
  createPendingSweeper({
    config: config(dir),
    forge: new ForgeDouble({ prs: {} }),
    fire,
    logger: { info: () => {}, error: (message: string) => void message },
    clock: { now: () => NOW },
  });

describe("the pending sweep with no repo scope", () => {
  it("walks nothing and reports the idle pass", async () => {
    const dir = await stateDir();
    const sent: ReviewRequestedEvent[] = [];
    const summary = await sweeper(dir, (e) => sent.push(e)).sweepOnce();
    expect(summary).toEqual({
      syncedAt: iso(NOW),
      repos: 0,
      failures: 0,
      rows: [],
    });
    expect(sent).toEqual([]);
  });

  it("hands the pass's answer to the status surface", async () => {
    const dir = await stateDir();
    const s = sweeper(dir);
    expect(s.lastSummary()).toBeNull();
    await s.sweepOnce();
    expect(s.lastSummary()?.syncedAt).toBe(iso(NOW));
    expect(s.lastSummary()?.repos).toBe(0);
  });
});
