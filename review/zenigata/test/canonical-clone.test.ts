/**
 * The canonical clone's worktree machinery (DV-285): removeReviewWorktree
 * refuses targets outside the worktrees root before any git or filesystem
 * work, and the happy path deregisters the worktree and removes its
 * directory. The sweep harness exercises the happy path end-to-end; the
 * refusal paths had no direct test. Fixtures run real git against file://
 * origins, the suite's canonical-clone convention.
 */

import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  addReviewWorktree,
  ensureCanonicalClone,
  removeReviewWorktree,
} from "../src/canonical-clone.js";

const execFileAsync = promisify(execFile);

const git = async (args: string[], cwd?: string): Promise<string> => {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    maxBuffer: 64 * 1024 * 1024,
  });
  return stdout;
};

/** The registered worktree roots of a clone, from git itself. */
const listWorktrees = async (cloneDir: string): Promise<string[]> => {
  const stdout = await git(["worktree", "list", "--porcelain"], cloneDir);
  return stdout
    .split("\n")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => line.slice("worktree ".length).trim());
};

const fixtures: string[] = [];

/**
 * A bare origin with one commit, a canonical clone of it under stateDir,
 * and the worktrees root beside it.
 */
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "zenigata-clone-"));
  fixtures.push(root);
  const work = join(root, "work");
  const origin = join(root, "origin.git");
  const stateDir = join(root, "state");
  const worktreesDir = join(stateDir, "worktrees");
  await mkdir(worktreesDir, { recursive: true });

  await git(["init", "--initial-branch", "main", work]);
  await git(["config", "user.email", "fixture@example.invalid"], work);
  await git(["config", "user.name", "fixture"], work);
  await writeFile(join(work, "notes.md"), "alpha line\n");
  await git(["add", "notes.md"], work);
  await git(["commit", "-m", "base"], work);
  const sha = (await git(["rev-parse", "HEAD"], work)).trim();

  await git(["init", "--bare", origin]);
  await git(["push", origin, "main"], work);

  const cloneDir = await ensureCanonicalClone({
    stateDir,
    repo: "acme/widget",
    cloneUrl: `file://${origin}`,
  });
  return { root, worktreesDir, cloneDir, sha };
}

afterEach(async () => {
  const roots = fixtures.splice(0);
  await Promise.all(roots.map((r) => rm(r, { recursive: true, force: true })));
});

describe("removeReviewWorktree", () => {
  it("refuses a target equal to the worktrees root and removes nothing", async () => {
    const fx = await fixture();
    const registered = join(fx.worktreesDir, "dv-1-abcdef12");
    await addReviewWorktree({
      canonicalCloneDir: fx.cloneDir,
      worktreeDir: registered,
      sha: fx.sha,
    });

    await expect(
      removeReviewWorktree({
        worktreesDir: fx.worktreesDir,
        worktreeDir: fx.worktreesDir,
        canonicalCloneDir: fx.cloneDir,
      }),
    ).rejects.toThrow(
      `refusing to remove ${fx.worktreesDir}: outside ${fx.worktreesDir}`,
    );

    // The guard runs before any git or filesystem work: the registered
    // worktree still stands.
    await expect(stat(registered)).resolves.toBeDefined();
    expect(await listWorktrees(fx.cloneDir)).toContain(registered);
  });

  it("refuses a target outside the worktrees root and removes nothing", async () => {
    const fx = await fixture();
    const registered = join(fx.worktreesDir, "dv-2-abcdef12");
    await addReviewWorktree({
      canonicalCloneDir: fx.cloneDir,
      worktreeDir: registered,
      sha: fx.sha,
    });
    const outside = join(fx.root, "elsewhere");

    await expect(
      removeReviewWorktree({
        worktreesDir: fx.worktreesDir,
        worktreeDir: outside,
        canonicalCloneDir: fx.cloneDir,
      }),
    ).rejects.toThrow(
      `refusing to remove ${outside}: outside ${fx.worktreesDir}`,
    );

    await expect(stat(registered)).resolves.toBeDefined();
    expect(await listWorktrees(fx.cloneDir)).toContain(registered);
  });

  it("removes the directory and drops the registration", async () => {
    const fx = await fixture();
    const registered = join(fx.worktreesDir, "dv-3-abcdef12");
    await addReviewWorktree({
      canonicalCloneDir: fx.cloneDir,
      worktreeDir: registered,
      sha: fx.sha,
    });
    expect(await listWorktrees(fx.cloneDir)).toContain(registered);

    await removeReviewWorktree({
      worktreesDir: fx.worktreesDir,
      worktreeDir: registered,
      canonicalCloneDir: fx.cloneDir,
    });

    await expect(stat(registered)).rejects.toThrow(/ENOENT/);
    expect(await listWorktrees(fx.cloneDir)).not.toContain(registered);
    // The clone's own root registration stays.
    expect(await listWorktrees(fx.cloneDir)).toContain(fx.cloneDir);
  });
});
