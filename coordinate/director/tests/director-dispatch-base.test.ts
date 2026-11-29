// The director suite's the dispatch contract's base validation against real git worktrees.
import assert from "node:assert/strict";
import test from "node:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import plugin from "../director.ts";
import {
  dispatchWorker,
  fakeContext,
  gitIn,
  runTool,
  seedRepo,
  sibling,
  trackedWorktrees,
} from "./fakes.ts";

test("a dispatch naming a base passes when the worktree is on a branch at that base, and records the worker", async () => {
  const repo = await seedRepo();
  const path = sibling(repo, "wt-l");
  try {
    const fixture = fakeContext([], { directory: repo });
    const cleanup = await plugin.setup(fixture.ctx);
    try {
      await runTool(fixture, "worktree_add", {
        path,
        branch: "feat/l",
        base: "main",
      });
      const head = await gitIn(repo, ["rev-parse", "HEAD"]);
      const dispatched = await dispatchWorker(fixture, {
        directory: path,
        brief: "do the slice work",
        base: "main",
      });
      // The dispatch record carries the worktree it validated.
      assert.equal(dispatched.worktree.path, path);
      assert.equal(dispatched.worktree.branch, "feat/l");
      assert.equal(dispatched.worktree.head, head);
      assert.equal(dispatched.worktree.base, "main");
      assert.equal(dispatched.worktree.baseCommit, head);
      // The store answers which session owns the worktree.
      const rows = trackedWorktrees(fixture);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].row.session, dispatched.sessionID);
      assert.equal(rows[0].row.owner, "ses-director");
      // The brief went out as usual.
      assert.equal(fixture.prompts[0].text, "do the slice work");
    } finally {
      await cleanup?.();
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a stale HEAD refuses the dispatch at the call with both commits named, and creates nothing", async () => {
  const repo = await seedRepo();
  const path = sibling(repo, "wt-m");
  try {
    const fixture = fakeContext([], { directory: repo });
    const cleanup = await plugin.setup(fixture.ctx);
    try {
      await runTool(fixture, "worktree_add", {
        path,
        branch: "feat/m",
        base: "main",
      });
      // main moves on; the worktree stays behind.
      writeFileSync(join(repo, "file.txt"), "two\n");
      await gitIn(repo, ["add", "."]);
      await gitIn(repo, ["commit", "-qm", "two"]);
      const staleHead = await gitIn(path, ["rev-parse", "HEAD"]);
      const mainHead = await gitIn(repo, ["rev-parse", "HEAD"]);
      await assert.rejects(
        dispatchWorker(fixture, {
          directory: path,
          brief: "do the slice work",
          base: "main",
        }),
        (error: Error) => {
          assert.match(
            error.message,
            new RegExp(
              `worktree ${path.replace(/\//g, "\\/")} \\(branch feat\\/m\\) HEAD ${staleHead} is not at main \\(${mainHead}\\)`,
            ),
          );
          return true;
        },
      );
      // Nothing was created and the brief never went out.
      assert.equal(fixture.created.length, 0);
      assert.equal(fixture.prompts.length, 0);
      // The row is untouched by the refused dispatch.
      const rows = trackedWorktrees(fixture);
      assert.equal(rows[0].row.session, null);
    } finally {
      await cleanup?.();
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a detached HEAD refuses the dispatch named, even when it sits exactly at the base", async () => {
  const repo = await seedRepo();
  const path = sibling(repo, "wt-n");
  try {
    const fixture = fakeContext([], { directory: repo });
    const cleanup = await plugin.setup(fixture.ctx);
    try {
      await runTool(fixture, "worktree_add", {
        path,
        branch: "feat/n",
        base: "main",
      });
      // Detach at the base commit itself: still a refusal, because
      // dispatches land on a branch.
      await gitIn(path, ["checkout", "-q", "--detach", "HEAD"]);
      const detachedHead = await gitIn(path, ["rev-parse", "HEAD"]);
      await assert.rejects(
        dispatchWorker(fixture, {
          directory: path,
          brief: "do the slice work",
          base: "main",
        }),
        (error: Error) => {
          assert.match(
            error.message,
            new RegExp(
              `worktree ${path.replace(/\//g, "\\/")} has a detached HEAD at ${detachedHead}`,
            ),
          );
          assert.match(error.message, /dispatches land on a branch/);
          return true;
        },
      );
      assert.equal(fixture.created.length, 0);
    } finally {
      await cleanup?.();
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("an unresolvable base, a non-git directory, and an omitted base each behave as named", async () => {
  const repo = await seedRepo();
  const path = sibling(repo, "wt-o");
  try {
    const fixture = fakeContext([], { directory: repo });
    const cleanup = await plugin.setup(fixture.ctx);
    try {
      await runTool(fixture, "worktree_add", {
        path,
        branch: "feat/o",
        base: "main",
      });
      // A base that does not resolve in the worktree's repo refuses
      // named, nothing created.
      await assert.rejects(
        dispatchWorker(fixture, {
          directory: path,
          brief: "do the slice work",
          base: "nosuch-ref",
        }),
        (error: Error) => {
          assert.match(error.message, /base nosuch-ref does not resolve in/);
          return true;
        },
      );
      assert.equal(fixture.created.length, 0);

      // A directory that is not a readable git worktree refuses at the
      // call, before any session exists.
      const notARepo = join(repo, "nonexistent");
      await assert.rejects(
        dispatchWorker(fixture, {
          directory: notARepo,
          brief: "do the slice work",
          base: "main",
        }),
        (error: Error) => {
          assert.match(error.message, /cannot validate the worktree at/);
          assert.match(error.message, /against base main/);
          return true;
        },
      );
      assert.equal(fixture.created.length, 0);

      // An empty-string base is refused outright.
      await assert.rejects(
        dispatchWorker(fixture, {
          directory: path,
          brief: "do the slice work",
          base: "   ",
        }),
        /base, when given, must be a ref or a sha/,
      );

      // Omitted base: today's shape — no validation, no tracking row,
      // no worktree record in the result.
      const plain = await dispatchWorker(fixture, {
        directory: path,
        brief: "do the slice work",
      });
      assert.equal("worktree" in plain, false);
      assert.equal(fixture.created.length, 1);
    } finally {
      await cleanup?.();
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

// The guidance registration: the plugin reads its agent definition, the
// three orchestration skills, and the two commands from the files that
// ride the package beside the module. It registers them through the
// host's agent, skill, and command domains at setup. The files below
// resolve beside the module, exactly as setup resolves them, so these
// tests read the shipped bytes.
