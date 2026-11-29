// The director suite's the worktree lifecycle against real git repositories.
import assert from "node:assert/strict";
import test, { after } from "node:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import plugin from "../director.ts";
import {
  dispatchWorker,
  fakeContext,
  gitIn,
  removeRepoRoots,
  runTool,
  seedRepo,
  sibling,
  trackedWorktrees,
} from "./fakes.ts";

after(() => {
  removeRepoRoots();
});

test("worktree_add creates the worktree on a new branch at the base and tracks it", async () => {
  const repo = await seedRepo();
  const path = sibling(repo, "wt-a");
  try {
    const fixture = fakeContext([], { directory: repo });
    const cleanup = await plugin.setup(fixture.ctx);
    try {
      const head = await gitIn(repo, ["rev-parse", "HEAD"]);
      const added = await runTool(fixture, "worktree_add", {
        path,
        branch: "feat/x",
        base: "main",
      });
      assert.equal(added.ok, true);
      assert.equal(added.branch, "feat/x");
      assert.equal(added.head, head);
      assert.equal(added.base, "main");
      assert.equal(added.repo, repo);
      // The worktree really exists, on the branch, at the base.
      assert.equal(
        await gitIn(path, ["rev-parse", "--abbrev-ref", "HEAD"]),
        "feat/x",
      );
      assert.equal(await gitIn(path, ["rev-parse", "HEAD"]), head);
      // The row carries the module's claims.
      const rows = trackedWorktrees(fixture);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].row.path, path);
      assert.equal(rows[0].row.repo, repo);
      assert.equal(rows[0].row.owner, "ses-director");
      assert.equal(rows[0].row.session, null);
      assert.equal(rows[0].row.baseCommit, head);
      assert.equal(typeof rows[0].row.createdAt, "number");
    } finally {
      await cleanup?.();
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("worktree_add checks out an existing branch, and a named base must be exactly its tip", async () => {
  const repo = await seedRepo();
  const path = sibling(repo, "wt-e");
  try {
    const fixture = fakeContext([], { directory: repo });
    const cleanup = await plugin.setup(fixture.ctx);
    try {
      await gitIn(repo, ["branch", "feat/e", "main"]);
      const head = await gitIn(repo, ["rev-parse", "HEAD"]);
      // The branch exists: it is checked out, base omitted.
      const added = await runTool(fixture, "worktree_add", {
        path,
        branch: "feat/e",
      });
      assert.equal(added.branch, "feat/e");
      assert.equal(added.head, head);
      assert.equal(
        await gitIn(path, ["rev-parse", "--abbrev-ref", "HEAD"]),
        "feat/e",
      );

      // main moves on; a fresh existing branch sits exactly at its tip:
      // base matches and the add goes through.
      writeFileSync(join(repo, "file.txt"), "two\n");
      await gitIn(repo, ["add", "."]);
      await gitIn(repo, ["commit", "-qm", "two"]);
      await gitIn(repo, ["branch", "feat/e2", "main"]);
      const path2 = sibling(repo, "wt-e2");
      const matched = await runTool(fixture, "worktree_add", {
        path: path2,
        branch: "feat/e2",
        base: "main",
      });
      assert.equal(matched.ok, true);

      // main moves on again: the same call now refuses, naming both
      // sides — feat/e2 is one commit behind main.
      writeFileSync(join(repo, "file.txt"), "three\n");
      await gitIn(repo, ["add", "."]);
      await gitIn(repo, ["commit", "-qm", "three"]);
      const staleHead = await gitIn(repo, ["rev-parse", "feat/e2"]);
      const mainHead = await gitIn(repo, ["rev-parse", "HEAD"]);
      const path3 = sibling(repo, "wt-e3");
      await assert.rejects(
        runTool(fixture, "worktree_add", {
          path: path3,
          branch: "feat/e2",
          base: "main",
        }),
        (error: Error) => {
          assert.match(
            error.message,
            new RegExp(
              `worktree_add failed: branch feat\\/e2 is at ${staleHead}, not at main \\(${mainHead}\\)`,
            ),
          );
          assert.match(
            error.message,
            /Completed steps: resolved the repository at .+; branch feat\/e2 exists; checking it out\./,
          );
          return true;
        },
      );
      assert.equal(trackedWorktrees(fixture).length, 2);
      assert.ok(!existsSync(path3));
    } finally {
      await cleanup?.();
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("worktree_add failures are named with the steps completed, and track nothing", async () => {
  const repo = await seedRepo();
  try {
    const fixture = fakeContext([], { directory: repo });
    const cleanup = await plugin.setup(fixture.ctx);
    try {
      // A base that does not resolve refuses before anything runs.
      await assert.rejects(
        runTool(fixture, "worktree_add", {
          path: sibling(repo, "wt-f"),
          branch: "feat/f",
          base: "nosuch-ref",
        }),
        (error: Error) => {
          assert.match(
            error.message,
            /worktree_add failed: git rev-parse --verify nosuch-ref\^\{commit\} in/,
          );
          assert.match(error.message, /fatal:/);
          assert.match(
            error.message,
            /Completed steps: resolved the repository at/,
          );
          return true;
        },
      );
      assert.equal(trackedWorktrees(fixture).length, 0);

      // No repo input falls to the session's directory, which is not a
      // repository here: the failure names what ran.
      const empty = mkdtempSync(join(tmpdir(), "director-empty-"));
      try {
        const emptyFixture = fakeContext([], { directory: empty });
        const emptyCleanup = await plugin.setup(emptyFixture.ctx);
        try {
          await assert.rejects(
            runTool(emptyFixture, "worktree_add", {
              path: sibling(repo, "wt-g"),
              branch: "feat/g",
            }),
            (error: Error) => {
              assert.match(
                error.message,
                /worktree_add failed: git rev-parse --git-dir/,
              );
              assert.match(error.message, /not a git repository/);
              assert.match(error.message, /Completed steps: none\./);
              return true;
            },
          );
        } finally {
          await emptyCleanup?.();
        }
      } finally {
        rmSync(empty, { recursive: true, force: true });
      }
    } finally {
      await cleanup?.();
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("worktree_list reports the live state: fresh, then behind main, then carrying its own work", async () => {
  const repo = await seedRepo();
  const path = sibling(repo, "wt-b");
  try {
    const fixture = fakeContext([], { directory: repo });
    const cleanup = await plugin.setup(fixture.ctx);
    try {
      await runTool(fixture, "worktree_add", {
        path,
        branch: "feat/y",
        base: "main",
      });
      const fresh = await runTool(fixture, "worktree_list", {});
      assert.equal(fresh.ok, true);
      assert.equal(fresh.count, 1);
      const row = fresh.worktrees[0];
      assert.equal(row.state, "live");
      assert.equal(row.branch, "feat/y");
      assert.equal(row.upToDate, true);
      assert.equal(row.dirty, false);
      // The branch sits exactly at main: merged in the ancestor sense.
      assert.equal(row.merged, true);
      assert.equal(row.stale, false);
      assert.equal(row.owner, "ses-director");
      assert.equal(row.session, null);

      // main moves on: the worktree's head falls behind the base —
      // stale, and its landed branch is merged.
      writeFileSync(join(repo, "file.txt"), "two\n");
      await gitIn(repo, ["add", "."]);
      await gitIn(repo, ["commit", "-qm", "two"]);
      const behind = await runTool(fixture, "worktree_list", {});
      assert.equal(behind.worktrees[0].upToDate, false);
      assert.equal(behind.worktrees[0].stale, true);
      assert.equal(behind.worktrees[0].merged, true);

      // The branch grows unlanded work: neither at the base nor merged.
      writeFileSync(join(path, "feature.txt"), "work\n");
      await gitIn(path, ["add", "."]);
      await gitIn(path, ["commit", "-qm", "feature work"]);
      const ahead = await runTool(fixture, "worktree_list", {});
      assert.equal(ahead.worktrees[0].upToDate, false);
      assert.equal(ahead.worktrees[0].stale, false);
      assert.equal(ahead.worktrees[0].merged, false);
      // Committed, so the tree is clean again.
      assert.equal(ahead.worktrees[0].dirty, false);
    } finally {
      await cleanup?.();
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("worktree_list carries dirty, missing, and baseless rows honestly", async () => {
  const repo = await seedRepo();
  const path = sibling(repo, "wt-c");
  const bare = sibling(repo, "wt-c2");
  try {
    const fixture = fakeContext([], { directory: repo });
    const cleanup = await plugin.setup(fixture.ctx);
    try {
      // A baseless add: the lifecycle questions a base grounds stay null.
      await runTool(fixture, "worktree_add", { path, branch: "feat/c" });
      // A dirty tree.
      await runTool(fixture, "worktree_add", {
        path: bare,
        branch: "feat/c2",
        base: "main",
      });
      writeFileSync(join(bare, "uncommitted.txt"), "dirty\n");
      const listed = await runTool(fixture, "worktree_list", {});
      assert.equal(listed.count, 2);
      const baseless = listed.worktrees.find(
        (row: { path: string }) => row.path === path,
      );
      assert.equal(baseless.base, null);
      assert.equal(baseless.upToDate, null);
      assert.equal(baseless.merged, null);
      assert.equal(baseless.stale, null);
      assert.equal(baseless.dirty, false);
      const dirty = listed.worktrees.find(
        (row: { path: string }) => row.path === bare,
      );
      assert.equal(dirty.dirty, true);
      assert.equal(dirty.upToDate, true);

      // The repo disappears from under a row: the row renders missing
      // with an error named, and the read does not fail wholesale.
      const vanish = sibling(repo, "wt-c3");
      await runTool(fixture, "worktree_add", {
        path: vanish,
        branch: "feat/c3",
        base: "main",
      });
      const rows = trackedWorktrees(fixture);
      const vanishRow = rows.find((found) => found.row.path === vanish)!;
      vanishRow.row.repo = join(repo, "gone");
      await fixture.ctx.storage.set(vanishRow.key, vanishRow.row);
      const after = await runTool(fixture, "worktree_list", {});
      const missing = after.worktrees.find(
        (row: { path: string }) => row.path === vanish,
      );
      assert.equal(missing.state, "missing");
      assert.equal(missing.head, null);
      assert.match(
        missing.error,
        /no worktree at|cannot change to|not a git repository|ENOENT/,
      );
      // The other rows still render.
      assert.equal(after.count, 3);
      assert.equal(
        after.worktrees.filter((row: { state: string }) => row.state === "live")
          .length,
        2,
      );
    } finally {
      await cleanup?.();
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("worktree_remove takes a clean tracked worktree down and drops its row", async () => {
  const repo = await seedRepo();
  const path = sibling(repo, "wt-d");
  try {
    const fixture = fakeContext([], { directory: repo });
    const cleanup = await plugin.setup(fixture.ctx);
    try {
      await runTool(fixture, "worktree_add", {
        path,
        branch: "feat/z",
        base: "main",
      });
      const removed = await runTool(fixture, "worktree_remove", { path });
      assert.equal(removed.ok, true);
      assert.equal(removed.removed, path);
      assert.equal(removed.branch, "feat/z");
      assert.equal(removed.liveSessionCheck, "list");
      // The worktree is gone from disk and from the tracked set; the
      // branch survives in the repo.
      assert.ok(!existsSync(path));
      assert.equal((await runTool(fixture, "worktree_list", {})).count, 0);
      assert.equal(trackedWorktrees(fixture).length, 0);
      assert.ok(
        (await gitIn(repo, ["branch", "--list", "feat/z"])).includes("feat/z"),
      );
    } finally {
      await cleanup?.();
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("worktree_remove refuses uncommitted work named, and the row survives", async () => {
  const repo = await seedRepo();
  const path = sibling(repo, "wt-h");
  try {
    const fixture = fakeContext([], { directory: repo });
    const cleanup = await plugin.setup(fixture.ctx);
    try {
      await runTool(fixture, "worktree_add", {
        path,
        branch: "feat/h",
        base: "main",
      });
      writeFileSync(join(path, "dirty.txt"), "uncommitted\n");
      await assert.rejects(
        runTool(fixture, "worktree_remove", { path }),
        (error: Error) => {
          assert.match(error.message, /carries uncommitted work/);
          assert.match(error.message, /removal never discards silently/);
          return true;
        },
      );
      assert.equal(trackedWorktrees(fixture).length, 1);
      assert.ok(existsSync(path));

      // Committed: the same call now removes.
      await gitIn(path, ["add", "."]);
      await gitIn(path, ["commit", "-qm", "the dirty work"]);
      const removed = await runTool(fixture, "worktree_remove", { path });
      assert.equal(removed.ok, true);
      assert.equal(trackedWorktrees(fixture).length, 0);
    } finally {
      await cleanup?.();
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("worktree_remove refuses a live owning session, and lets go once its turn has ended", async () => {
  const repo = await seedRepo();
  const path = sibling(repo, "wt-i");
  try {
    const fixture = fakeContext([], { directory: repo });
    const cleanup = await plugin.setup(fixture.ctx);
    try {
      await runTool(fixture, "worktree_add", {
        path,
        branch: "feat/i",
        base: "main",
      });
      // The dispatch binds the worker session to the row and validates
      // the worktree at the call.
      const dispatched = await dispatchWorker(fixture, {
        directory: path,
        brief: "do the slice work",
        base: "main",
      });
      // The host's session.list serves the same rows session.get does:
      // the fake mirrors that from the sessions map, so the check sees
      // the dispatched worker.
      fixture.ctx.session.list = async () => ({
        data: [...fixture.sessions.values()].map((row) => structuredClone(row)),
        cursor: {},
      });
      // A fresh dispatch has ended no turn: removal refuses, naming the
      // session and the waiting-on-first-turn state.
      await assert.rejects(
        runTool(fixture, "worktree_remove", { path }),
        (error: Error) => {
          assert.match(error.message, /live session/);
          assert.match(
            error.message,
            new RegExp(
              `${dispatched.sessionID} \\(idle, never ended a turn\\)`,
            ),
          );
          assert.match(error.message, /never drops a worktree out from under/);
          return true;
        },
      );
      assert.equal(trackedWorktrees(fixture).length, 1);

      // The turn ends: the same call removes.
      fixture.sessions.set(dispatched.sessionID, {
        ...fixture.sessions.get(dispatched.sessionID)!,
        time: { created: 1, updated: 5, busy: 100, idle: 110 },
      });
      const removed = await runTool(fixture, "worktree_remove", { path });
      assert.equal(removed.ok, true);
      assert.equal(removed.liveSessionCheck, "list");
      assert.equal(trackedWorktrees(fixture).length, 0);

      // A session merely idling in the path does not block, but a busy
      // one does: the check is over every session the host lists.
      const late = await runTool(fixture, "worktree_add", {
        path,
        branch: "feat/i",
        base: "main",
      });
      assert.equal(late.ok, true);
      fixture.sessions.set("ses-loiterer", {
        id: "ses-loiterer",
        agent: "build",
        location: { directory: path },
        time: { created: 1, updated: 5, busy: 90, idle: 100 },
      });
      fixture.sessions.set("ses-sprinter", {
        id: "ses-sprinter",
        agent: "build",
        location: { directory: path },
        time: { created: 1, updated: 9, busy: 120, idle: 110 },
      });
      await assert.rejects(
        runTool(fixture, "worktree_remove", { path }),
        (error: Error) => {
          assert.match(error.message, /ses-sprinter \(busy\)/);
          assert.ok(!error.message.includes("ses-loiterer"));
          return true;
        },
      );
    } finally {
      await cleanup?.();
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("worktree_remove without a session.list checks the tracked session instead, and says so", async () => {
  const repo = await seedRepo();
  const path = sibling(repo, "wt-j");
  try {
    const fixture = fakeContext([], { directory: repo });
    const cleanup = await plugin.setup(fixture.ctx);
    try {
      await runTool(fixture, "worktree_add", {
        path,
        branch: "feat/j",
        base: "main",
      });
      const dispatched = await dispatchWorker(fixture, {
        directory: path,
        brief: "do the slice work",
        base: "main",
      });
      // No enumeration surface on this host: the check falls back to the
      // row's tracked session.
      delete fixture.ctx.session.list;
      await assert.rejects(
        runTool(fixture, "worktree_remove", { path }),
        (error: Error) => {
          assert.match(
            error.message,
            new RegExp(
              `${dispatched.sessionID} \\(idle, never ended a turn\\)`,
            ),
          );
          return true;
        },
      );
      fixture.sessions.set(dispatched.sessionID, {
        ...fixture.sessions.get(dispatched.sessionID)!,
        time: { created: 1, updated: 5, busy: 100, idle: 110 },
      });
      const removed = await runTool(fixture, "worktree_remove", { path });
      assert.equal(removed.ok, true);
      assert.equal(removed.liveSessionCheck, "tracked");
    } finally {
      await cleanup?.();
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("worktree_remove walks past the old 10-page cap: a live session parked late refuses named", async () => {
  const repo = await seedRepo();
  const path = sibling(repo, "wt-u");
  try {
    const fixture = fakeContext([], { directory: repo });
    const cleanup = await plugin.setup(fixture.ctx);
    try {
      await runTool(fixture, "worktree_add", {
        path,
        branch: "feat/u",
        base: "main",
      });
      // Twelve pages: filler sessions on every page the old 10-page walk
      // could reach, and ses-late-worker sighted three times — an
      // already-ended copy on page 2, live copies on pages 10 and 11. The
      // walk must exhaust the list, filter each page as it arrives, and
      // refuse naming that session once. Dedupe rides what the walk
      // found, never the sightings: the ended copy masks nothing, and a
      // live session the host listed twice renders one refusal entry —
      // the old 10-page walk stopped with a cursor pending before any of
      // these pages (PRJ-472's live occurrence; zenigata review 579).
      let calls = 0;
      const filler = (page: number) => ({
        id: `ses-filler-${page}`,
        agent: "build",
        location: { directory: `/tmp/worktree-filler-${page}` },
        time: { created: 1, updated: 1, idle: 2 },
      });
      fixture.ctx.session.list = async (input?: { cursor?: string }) => {
        const page = input?.cursor === undefined ? 0 : Number(input.cursor);
        calls += 1;
        const data: unknown[] = [filler(page)];
        if (page === 2)
          data.push({
            id: "ses-late-worker",
            agent: "build",
            location: { directory: path },
            time: { created: 1, updated: 3, idle: 4 },
          });
        if (page === 10 || page === 11)
          data.push({
            id: "ses-late-worker",
            agent: "build",
            location: { directory: path },
            time: { created: 1, updated: 9, busy: 20, idle: 10 },
          });
        return {
          data,
          cursor: page < 11 ? { next: String(page + 1) } : {},
        };
      };
      await assert.rejects(
        runTool(fixture, "worktree_remove", { path }),
        (error: Error) => {
          // Deduped-found rendering: one live session, named once — not
          // the doubled count an un-deduped walk renders, not the bound
          // refusal, and never a proceed.
          assert.match(error.message, /1 live session/);
          assert.ok(!error.message.includes("2 live session"));
          assert.equal(error.message.split("ses-late-worker").length - 1, 1);
          // The refusal names what the walk found, not the bound: the
          // whole list was read, each page filtered as it arrived.
          assert.ok(!error.message.includes("partial session list"));
          return true;
        },
      );
      assert.equal(calls, 12);
      assert.equal(trackedWorktrees(fixture).length, 1);
      assert.ok(existsSync(path));
    } finally {
      await cleanup?.();
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("worktree_remove proceeds when the exhausted walk carries no live session in any late page", async () => {
  const repo = await seedRepo();
  const path = sibling(repo, "wt-v");
  try {
    const fixture = fakeContext([], { directory: repo });
    const cleanup = await plugin.setup(fixture.ctx);
    try {
      await runTool(fixture, "worktree_add", {
        path,
        branch: "feat/v",
        base: "main",
      });
      // Twelve pages of filler sessions, none of them in the tree: the
      // walk drains the whole cursor chain and removal goes.
      let calls = 0;
      fixture.ctx.session.list = async (input?: { cursor?: string }) => {
        const page = input?.cursor === undefined ? 0 : Number(input.cursor);
        calls += 1;
        return {
          data: [
            {
              id: `ses-filler-${page}`,
              agent: "build",
              location: { directory: `/tmp/worktree-filler-${page}` },
              time: { created: 1, updated: 1, idle: 2 },
            },
          ],
          cursor: page < 11 ? { next: String(page + 1) } : {},
        };
      };
      const removed = await runTool(fixture, "worktree_remove", { path });
      assert.equal(removed.ok, true);
      assert.equal(removed.removed, path);
      assert.equal(removed.liveSessionCheck, "list");
      // The walk ran past the old 10-page cap and drained the cursor.
      assert.equal(calls, 12);
      assert.equal(trackedWorktrees(fixture).length, 0);
    } finally {
      await cleanup?.();
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("worktree_remove refuses when the walk never exhausts, failing named at the bound", async () => {
  const repo = await seedRepo();
  const path = sibling(repo, "wt-t");
  try {
    const fixture = fakeContext([], { directory: repo });
    const cleanup = await plugin.setup(fixture.ctx);
    try {
      await runTool(fixture, "worktree_add", {
        path,
        branch: "feat/t",
        base: "main",
      });
      // A pathological host: every page serves an empty page and another
      // cursor. The walk runs to its bound and the removal refuses named —
      // the check never acts on a partial session list (PRJ-393 review
      // 225's shape, carried to the session walk by PRJ-472).
      fixture.ctx.session.list = async () => ({
        data: [],
        cursor: { next: "cursor-never-ends" },
      });
      await assert.rejects(
        runTool(fixture, "worktree_remove", { path }),
        (error: Error) => {
          assert.match(
            error.message,
            /did not exhaust within the 10000-page cap/,
          );
          assert.match(
            error.message,
            /refusing to act on a partial session list/,
          );
          return true;
        },
      );
      assert.equal(trackedWorktrees(fixture).length, 1);
      assert.ok(existsSync(path));
    } finally {
      await cleanup?.();
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("worktree_remove refuses an untracked path, and prunes a row whose worktree is already gone", async () => {
  const repo = await seedRepo();
  const raw = sibling(repo, "wt-raw");
  const path = sibling(repo, "wt-k");
  try {
    const fixture = fakeContext([], { directory: repo });
    const cleanup = await plugin.setup(fixture.ctx);
    try {
      // A worktree the module did not create or adopt: refused, the claims
      // it would need do not exist.
      await gitIn(repo, ["worktree", "add", "--detach", raw, "main"]);
      await assert.rejects(
        runTool(fixture, "worktree_remove", { path: raw }),
        (error: Error) => {
          assert.match(error.message, /no tracked worktree at/);
          assert.match(error.message, /removes only what it tracks/);
          return true;
        },
      );

      // A tracked worktree removed behind the module's back: the row prunes
      // instead of removing.
      await runTool(fixture, "worktree_add", {
        path,
        branch: "feat/k",
        base: "main",
      });
      await gitIn(repo, ["worktree", "remove", path]);
      const pruned = await runTool(fixture, "worktree_remove", { path });
      assert.equal(pruned.ok, true);
      assert.equal(pruned.pruned, path);
      assert.match(pruned.note, /stale tracking row was dropped/);
      assert.equal(trackedWorktrees(fixture).length, 0);
    } finally {
      await cleanup?.();
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
