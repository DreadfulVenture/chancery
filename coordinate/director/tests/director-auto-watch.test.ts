// The director suite's the dispatch's auto-watch leg (PRJ-581, ported
// from main's #234): the registry faked, the git legs real against
// throwaway repos, so the repo slug and branch the watch names are git's
// own answers.

import assert from "node:assert/strict";
import test from "node:test";
import { rmSync } from "node:fs";
import plugin, { autoWatchBranch } from "../director.ts";
import {
  dispatchWorker,
  fakeContext,
  gitIn,
  seedRepo,
  type ToolDef,
} from "./fakes.ts";

// PRJ-581: the dispatch's auto-watch leg. The registry is faked here; the
// git legs (branch and origin reads) run real git against throwaway repos,
// so the repo slug and branch the watch names are git's own answers.

// The watcher family's register tool, faked: the execute a test plants
// decides the reply or the failure.
const watcherRegisterTool = (execute: ToolDef["execute"]): ToolDef => ({
  name: "watcher_register",
  description: "the watcher family's register tool",
  input: {},
  execute,
});

test("dispatch auto-registers the watcher family's branch watch for the worktree's branch", async () => {
  const repo = await seedRepo();
  await gitIn(repo, [
    "remote",
    "add",
    "origin",
    "https://git.example.com/acme/widgets.git",
  ]);
  try {
    const calls: Array<{ input: unknown; context: unknown }> = [];
    const fixture = fakeContext([], {
      directory: repo,
      registry: [
        watcherRegisterTool(async (input, context) => {
          calls.push({ input, context });
          return {
            content: JSON.stringify({
              ok: true,
              existing: false,
              id: "watch-1",
            }),
          };
        }),
      ],
    });
    const cleanup = await plugin.setup(fixture.ctx);
    try {
      const dispatched = await dispatchWorker(fixture, {
        directory: repo,
        brief: "do the slice work",
      });
      assert.equal(dispatched.ok, true);
      assert.deepEqual(dispatched.watch, {
        registered: true,
        id: "watch-1",
        kind: "branch",
        repo: "acme/widgets",
        branch: "main",
        claimed: false,
        existing: false,
      });
      // The watch rides the calling director's session id — its mail
      // lands on the coordinator — and names the branch the worktree
      // sits on, the orchestrate flow's own register shape.
      assert.deepEqual(calls[0].input, {
        kind: "branch",
        repo: "acme/widgets",
        ref: "main",
        note: `auto: dispatch ${dispatched.sessionID}`,
      });
      assert.equal(
        (calls[0].context as { sessionID?: string }).sessionID,
        "ses-director",
      );
    } finally {
      await cleanup?.();
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a watch another session owns comes back claimed: the verdict rides mail to the claimer, not here", async () => {
  const repo = await seedRepo();
  await gitIn(repo, [
    "remote",
    "add",
    "origin",
    "git@git.example.com:acme/widgets.git",
  ]);
  try {
    const fixture = fakeContext([], {
      directory: repo,
      registry: [
        watcherRegisterTool(async () => ({
          content: JSON.stringify({
            ok: true,
            existing: true,
            id: "watch-0",
            claimedBy: "ses-other",
            delivery:
              "the watch is claimed: its verdict rides mail to ses-other",
          }),
        })),
      ],
    });
    const cleanup = await plugin.setup(fixture.ctx);
    try {
      const dispatched = await dispatchWorker(fixture, {
        directory: repo,
        brief: "do the slice work",
      });
      // The claimed shape stands apart from the self-owned one: the
      // coordinator reads who the verdict goes to without guessing.
      assert.deepEqual(dispatched.watch, {
        registered: true,
        id: "watch-0",
        kind: "branch",
        repo: "acme/widgets",
        branch: "main",
        claimed: true,
        claimedBy: "ses-other",
      });
      assert.equal("existing" in dispatched.watch, false);
    } finally {
      await cleanup?.();
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a registry without the watcher family degrades named and the dispatch still lands", async () => {
  const repo = await seedRepo();
  try {
    const fixture = fakeContext([], { directory: repo });
    const cleanup = await plugin.setup(fixture.ctx);
    try {
      const dispatched = await dispatchWorker(fixture, {
        directory: repo,
        brief: "do the slice work",
      });
      assert.equal(dispatched.ok, true);
      assert.equal(fixture.prompts.length, 1);
      assert.equal(dispatched.watch.registered, false);
      assert.match(dispatched.watch.reason, /no watcher_register tool/);
    } finally {
      await cleanup?.();
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a host without a registry read at all degrades named too", async () => {
  const repo = await seedRepo();
  try {
    const fixture = fakeContext([], { directory: repo });
    const cleanup = await plugin.setup(fixture.ctx);
    try {
      delete (fixture.ctx.tool as { list?: unknown }).list;
      const dispatched = await dispatchWorker(fixture, {
        directory: repo,
        brief: "do the slice work",
      });
      assert.equal(dispatched.ok, true);
      assert.equal(dispatched.watch.registered, false);
      assert.match(dispatched.watch.reason, /no tool registry list/);
    } finally {
      await cleanup?.();
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a failing watcher_register degrades named and the dispatch never bricks on it", async () => {
  const repo = await seedRepo();
  await gitIn(repo, [
    "remote",
    "add",
    "origin",
    "https://git.example.com/acme/widgets.git",
  ]);
  try {
    const fixture = fakeContext([], {
      directory: repo,
      registry: [
        watcherRegisterTool(async () => {
          throw new Error("the watcher daemon is down");
        }),
      ],
    });
    const cleanup = await plugin.setup(fixture.ctx);
    try {
      const dispatched = await dispatchWorker(fixture, {
        directory: repo,
        brief: "do the slice work",
      });
      // The worker still exists, still holds the brief; only the watch
      // says what failed.
      assert.equal(dispatched.ok, true);
      assert.equal(fixture.prompts.length, 1);
      assert.equal(dispatched.watch.registered, false);
      assert.match(dispatched.watch.reason, /watcher_register failed/);
      assert.match(dispatched.watch.reason, /the watcher daemon is down/);
    } finally {
      await cleanup?.();
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a worktree git cannot read a branch or repo from degrades named", async () => {
  // No origin remote: the watcher has no owner/name to key.
  const bare = await seedRepo();
  try {
    const fixture = fakeContext([], {
      directory: bare,
      registry: [
        watcherRegisterTool(async () => ({
          content: JSON.stringify({ ok: true, id: "watch-1" }),
        })),
      ],
    });
    const cleanup = await plugin.setup(fixture.ctx);
    try {
      const noOrigin = await dispatchWorker(fixture, {
        directory: bare,
        brief: "do the slice work",
      });
      assert.equal(noOrigin.ok, true);
      assert.equal(noOrigin.watch.registered, false);
      assert.match(noOrigin.watch.reason, /origin remote/);
    } finally {
      await cleanup?.();
    }
    // A detached HEAD: no branch to watch.
    await gitIn(bare, [
      "remote",
      "add",
      "origin",
      "https://git.example.com/acme/widgets.git",
    ]);
    await gitIn(bare, ["checkout", "--detach", "HEAD"]);
    try {
      const detached = await dispatchWorker(fixture, {
        directory: bare,
        brief: "do the slice work",
      });
      assert.equal(detached.watch.registered, false);
      assert.match(detached.watch.reason, /detached HEAD/);
    } finally {
      await cleanup?.();
    }
  } finally {
    rmSync(bare, { recursive: true, force: true });
  }
});

test("a file:// origin names no forge repo: no watch registers", async () => {
  const repo = await seedRepo();
  await gitIn(repo, ["remote", "add", "origin", `file://${repo}/nested/path`]);
  try {
    const calls: unknown[] = [];
    const fixture = fakeContext([], {
      directory: repo,
      registry: [
        watcherRegisterTool(async (input) => {
          calls.push(input);
          return { content: JSON.stringify({ ok: true, id: "watch-1" }) };
        }),
      ],
    });
    const cleanup = await plugin.setup(fixture.ctx);
    try {
      const dispatched = await dispatchWorker(fixture, {
        directory: repo,
        brief: "do the slice work",
      });
      // A slug derived from a filesystem path would key a watch no forge
      // can answer; the degrade says so instead.
      assert.equal(dispatched.ok, true);
      assert.equal(dispatched.watch.registered, false);
      assert.match(
        dispatched.watch.reason,
        /does not name an owner\/name repo/,
      );
      assert.equal(calls.length, 0);
    } finally {
      await cleanup?.();
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("the remaining named degrades: a failing registry read, a non-array one, and a reply without a watch id", async () => {
  const repo = await seedRepo();
  await gitIn(repo, [
    "remote",
    "add",
    "origin",
    "https://git.example.com/acme/widgets.git",
  ]);
  try {
    // The registry read itself throws.
    const throwing = fakeContext([], {
      directory: repo,
      registry: [watcherRegisterTool(async () => ({ content: "{}" }))],
    });
    (throwing.ctx.tool as { list: () => Promise<unknown> }).list = async () => {
      throw new Error("the kv is down");
    };
    const cleanupA = await plugin.setup(throwing.ctx);
    try {
      const dispatched = await dispatchWorker(throwing, {
        directory: repo,
        brief: "do the slice work",
      });
      assert.equal(dispatched.watch.registered, false);
      assert.match(dispatched.watch.reason, /the tool registry read failed/);
      assert.match(dispatched.watch.reason, /the kv is down/);
    } finally {
      await cleanupA?.();
    }
    // The registry read answers, but not with a list.
    const malformed = fakeContext([], {
      directory: repo,
      registry: [watcherRegisterTool(async () => ({ content: "{}" }))],
    });
    (malformed.ctx.tool as { list: () => Promise<unknown> }).list = async () =>
      "not a list";
    const cleanupB = await plugin.setup(malformed.ctx);
    try {
      const dispatched = await dispatchWorker(malformed, {
        directory: repo,
        brief: "do the slice work",
      });
      assert.equal(dispatched.watch.registered, false);
      assert.match(dispatched.watch.reason, /returned no list of tools/);
    } finally {
      await cleanupB?.();
    }
    // The register answers, but its reply carries no watch id.
    const idless = fakeContext([], {
      directory: repo,
      registry: [
        watcherRegisterTool(async () => ({
          content: JSON.stringify({ ok: true }),
        })),
      ],
    });
    const cleanupC = await plugin.setup(idless.ctx);
    try {
      const dispatched = await dispatchWorker(idless, {
        directory: repo,
        brief: "do the slice work",
      });
      assert.equal(dispatched.ok, true);
      assert.equal(dispatched.watch.registered, false);
      assert.match(dispatched.watch.reason, /returned no watch id/);
    } finally {
      await cleanupC?.();
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a hinted branch rides verbatim: the base-validated branch short-circuits the HEAD read", async () => {
  const repo = await seedRepo();
  await gitIn(repo, [
    "remote",
    "add",
    "origin",
    "https://git.example.com/acme/widgets.git",
  ]);
  try {
    const fixture = fakeContext([], {
      directory: repo,
      registry: [
        watcherRegisterTool(async () => ({
          content: JSON.stringify({ ok: true, id: "watch-1" }),
        })),
      ],
    });
    const cleanup = await plugin.setup(fixture.ctx);
    try {
      // HEAD answers "main"; the hint names the dispatch's validated
      // branch, and the watch takes the hint without consulting HEAD.
      const watch = await autoWatchBranch(
        fixture.ctx,
        "ses-worker-1",
        repo,
        "prj-581-auto-watch",
        { sessionID: "ses-director" },
        () => {},
      );
      assert.deepEqual(watch, {
        registered: true,
        id: "watch-1",
        kind: "branch",
        repo: "acme/widgets",
        branch: "prj-581-auto-watch",
        claimed: false,
        existing: false,
      });
    } finally {
      await cleanup?.();
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
