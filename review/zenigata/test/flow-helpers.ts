/**
 * The flow suite's shared scaffolding: the harness registry and its
 * after-each cleanup, the metrics read, the journal's run records, the
 * review worktree paths, and the clone's registered worktree list.
 */

import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, expect } from "vitest";
import { worktreeDirName } from "../src/review/git.js";
import { PR, REPO, intakeUrl, startHarness, type Harness } from "./helpers.js";

const execFileAsync = promisify(execFile);

export async function fetchMetrics(harness: Harness): Promise<string> {
  const response = await fetch(`${intakeUrl(harness)}/metrics`);
  expect(response.status).toBe(200);
  return response.text();
}

/**
 * The journal's run records: everything except the intake's accepted-start
 * lines and the rearm chain's scheduling lines (DV-703). One enqueued review
 * journals a review-start line before its run writes any outcome, and a
 * failed run's chain journals a schedule line, so tests that assert run
 * outcomes read the filtered list; the start and schedule lines themselves
 * are asserted raw.
 */
export const runRecords = (
  h: Harness,
): Promise<Array<Record<string, unknown>>> =>
  (async () => {
    const rows = (await h.journal()) as Array<Record<string, unknown>>;
    return rows.filter(
      (r) =>
        r.type !== "review-start" &&
        r.type !== "rearm-scheduled" &&
        r.type !== "rearm-cancelled",
    );
  })();

export const worktreeDir = (harness: Harness): string =>
  join(harness.config.worktreesDir, worktreeDirName(REPO, PR));

/** The registered worktree roots of a canonical clone, from git itself. */
export const listWorktrees = async (cloneDir: string): Promise<string[]> => {
  const { stdout } = await execFileAsync("git", [
    "-C",
    cloneDir,
    "worktree",
    "list",
    "--porcelain",
  ]);
  return stdout
    .split("\n")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => line.slice("worktree ".length).trim());
};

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

// ---------------------------------------------------------------------------
// Scenarios
// ---------------------------------------------------------------------------
