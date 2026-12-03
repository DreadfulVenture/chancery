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

// The watcher family's projection tool, faked: the board a test plants
// decides the branch-to-PR resolution the pr-reviews leg reads.
const forgejoStateTool = (execute: ToolDef["execute"]): ToolDef => ({
  name: "forgejo_state",
  description: "the watcher family's projection tool",
  input: {},
  execute,
});

// A dispatch whose registry carries both watcher tools: the register
// calls it made, the watch reply, and the board reads.
async function dispatchedWithBoard(
  board: unknown,
  overrides: {
    register?: ToolDef["execute"];
    state?: ToolDef["execute"];
  } = {},
) {
  const repo = await seedRepo();
  await gitIn(repo, [
    "remote",
    "add",
    "origin",
    "https://git.example.com/acme/widgets.git",
  ]);
  try {
    const calls: Array<Record<string, unknown>> = [];
    const fixture = fakeContext([], {
      directory: repo,
      registry: [
        watcherRegisterTool(async (input, context) => {
          calls.push(input as Record<string, unknown>);
          const execute =
            overrides.register ??
            (async (raw: unknown) => {
              const kind = (raw as { kind?: string }).kind;
              return {
                content: JSON.stringify({
                  ok: true,
                  existing: false,
                  id: kind === "pr-reviews" ? "watch-2" : "watch-1",
                }),
              };
            });
          return execute(input, context);
        }),
        ...(overrides.state === undefined
          ? [
              forgejoStateTool(async () => ({
                content: JSON.stringify(board),
              })),
            ]
          : [forgejoStateTool(overrides.state)]),
      ],
    });
    const cleanup = await plugin.setup(fixture.ctx);
    try {
      const dispatched = await dispatchWorker(fixture, {
        directory: repo,
        brief: "do the slice work",
      });
      return { dispatched, calls };
    } finally {
      await cleanup?.();
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}

const openPrRow = (over: Record<string, unknown> = {}) => ({
  pr: 275,
  state: "open",
  headRef: "main",
  headSha: "a".repeat(40),
  baseRef: "main",
  baseSha: "b".repeat(40),
  title: "the branch's pull request",
  syncedAt: new Date().toISOString(),
  ...over,
});

test("a dispatched branch with an open pull request registers the pr-reviews watch too", async () => {
  const { dispatched, calls } = await dispatchedWithBoard({
    ok: true,
    prs: [openPrRow()],
  });
  assert.equal(dispatched.ok, true);
  // The branch watch keyed on the branch; the pr-reviews watch keyed on
  // the pull request the projection named for that branch.
  assert.deepEqual(calls, [
    {
      kind: "branch",
      repo: "acme/widgets",
      ref: "main",
      note: `auto: dispatch ${dispatched.sessionID}`,
    },
    {
      kind: "pr-reviews",
      repo: "acme/widgets",
      ref: "275",
      note: `auto: dispatch ${dispatched.sessionID}`,
    },
  ]);
  assert.deepEqual(dispatched.watch.prReviews, {
    registered: true,
    id: "watch-2",
    pr: 275,
    base: "b".repeat(40),
    claimed: false,
    existing: false,
  });
});

test("a pr-reviews watch another session owns comes back claimed in the reply", async () => {
  const { dispatched, calls } = await dispatchedWithBoard(
    { ok: true, prs: [openPrRow()] },
    {
      register: async (input) => {
        const kind = (input as { kind?: string }).kind;
        if (kind !== "pr-reviews") {
          return {
            content: JSON.stringify({
              ok: true,
              id: "watch-1",
              existing: false,
            }),
          };
        }
        return {
          content: JSON.stringify({
            ok: true,
            id: "watch-2",
            claimedBy: "ses-reviewer",
          }),
        };
      },
    },
  );
  const pr = dispatched.watch as {
    prReviews?: { registered: true; claimed: boolean; claimedBy?: string };
  };
  assert.equal(pr.prReviews?.registered, true);
  assert.equal(pr.prReviews?.claimed, true);
  assert.equal(pr.prReviews?.claimedBy, "ses-reviewer");
  assert.equal(calls.length, 2);
});

test("no open pull request for the branch degrades named, the branch watch stays", async () => {
  const { dispatched, calls } = await dispatchedWithBoard({
    ok: true,
    prs: [openPrRow({ headRef: "other-branch", pr: 300 })],
  });
  assert.equal(dispatched.ok, true);
  assert.equal(dispatched.watch.registered, true);
  assert.equal(dispatched.watch.prReviews.registered, false);
  assert.match(
    dispatched.watch.prReviews.reason,
    /no open pull request for branch main on acme\/widgets/,
  );
  assert.equal(calls.length, 1);
});

test("a board with no open rows says the repo may not have synced yet", async () => {
  const { dispatched } = await dispatchedWithBoard({ ok: true, prs: [] });
  assert.equal(dispatched.watch.prReviews.registered, false);
  assert.match(
    dispatched.watch.prReviews.reason,
    /0 open rows — the repo may not have synced yet/,
  );
});

test("an unavailable projection degrades named with the projection's own words", async () => {
  const { dispatched, calls } = await dispatchedWithBoard({
    ok: false,
    error:
      "the pr-state projection is unavailable: Failed query: select ... from pr_state",
  });
  assert.equal(dispatched.watch.prReviews.registered, false);
  assert.match(
    dispatched.watch.prReviews.reason,
    /the pr-state projection is unavailable: Failed query/,
  );
  // The register tool saw the branch watch only.
  assert.equal(calls.length, 1);
});

test("a throwing forgejo_state degrades named", async () => {
  const { dispatched } = await dispatchedWithBoard(undefined, {
    state: async () => {
      throw new Error("the watcher daemon is down");
    },
  });
  assert.equal(dispatched.watch.prReviews.registered, false);
  assert.match(dispatched.watch.prReviews.reason, /forgejo_state failed/);
  assert.match(dispatched.watch.prReviews.reason, /the watcher daemon is down/);
});

test("two open pull requests on the same branch is ambiguous and degrades named", async () => {
  const { dispatched, calls } = await dispatchedWithBoard({
    ok: true,
    prs: [openPrRow(), openPrRow({ pr: 277 })],
  });
  assert.equal(dispatched.watch.prReviews.registered, false);
  assert.match(
    dispatched.watch.prReviews.reason,
    /matches 2 open pull requests/,
  );
  assert.match(dispatched.watch.prReviews.reason, /275, 277/);
  assert.equal(calls.length, 1);
});

test("a matched row older than the staleness bound degrades named, the register never sees the pr", async () => {
  const { dispatched, calls } = await dispatchedWithBoard({
    ok: true,
    prs: [
      openPrRow({ syncedAt: new Date(Date.now() - 120_000).toISOString() }),
    ],
  });
  assert.equal(dispatched.watch.registered, true);
  assert.equal(dispatched.watch.prReviews.registered, false);
  // The row may name a pull request that closed since the pass stamped
  // it: the bound says the row is stale, the next dispatch re-resolves,
  // and no watch arms against a surface that cannot wake.
  assert.match(dispatched.watch.prReviews.reason, /is stale/);
  assert.match(
    dispatched.watch.prReviews.reason,
    /the next dispatch on this branch re-resolves/,
  );
  assert.equal(calls.length, 1);
});

test("the no-open-PR degrade names the next dispatch as the born-later carrier", async () => {
  const { dispatched } = await dispatchedWithBoard({
    ok: true,
    prs: [openPrRow({ headRef: "other-branch" })],
  });
  assert.equal(dispatched.watch.prReviews.registered, false);
  assert.match(
    dispatched.watch.prReviews.reason,
    /a pull request born later is the next dispatch's re-resolution/,
  );
});

test("a failing pr-reviews register degrades named, the dispatch never bricks", async () => {
  const { dispatched, calls } = await dispatchedWithBoard(
    { ok: true, prs: [openPrRow()] },
    {
      register: async (input) => {
        if ((input as { kind?: string }).kind === "pr-reviews") {
          throw new Error("the watcher daemon is down");
        }
        return { content: JSON.stringify({ ok: true, id: "watch-1" }) };
      },
    },
  );
  assert.equal(dispatched.ok, true);
  assert.equal(dispatched.watch.registered, true);
  assert.equal(dispatched.watch.prReviews.registered, false);
  assert.match(
    dispatched.watch.prReviews.reason,
    /watcher_register failed for the pr-reviews watch on pr 275/,
  );
  assert.match(dispatched.watch.prReviews.reason, /the watcher daemon is down/);
  // Both register attempts happened: the branch watch landed, the
  // pr-reviews watch threw.
  assert.equal(calls.length, 2);
});

test("a github-branch watch resolves no pull request from the forgejo projection", async () => {
  let stateCalls = 0;
  const repo = await seedRepo();
  await gitIn(repo, [
    "remote",
    "add",
    "origin",
    "https://github.com/acme/widgets.git",
  ]);
  try {
    const fixture = fakeContext([], {
      directory: repo,
      registry: [
        watcherRegisterTool(async () => ({
          content: JSON.stringify({ ok: true, id: "gh-1" }),
        })),
        forgejoStateTool(async () => {
          stateCalls += 1;
          return { content: JSON.stringify({ ok: true, prs: [openPrRow()] }) };
        }),
      ],
    });
    const cleanup = await plugin.setup(fixture.ctx);
    try {
      const dispatched = await dispatchWorker(fixture, {
        directory: repo,
        brief: "do the slice work",
      });
      assert.equal(dispatched.watch.kind, "github-branch");
      assert.equal(dispatched.watch.prReviews.registered, false);
      assert.match(
        dispatched.watch.prReviews.reason,
        /the forgejo_state projection serves Forgejo repos only/,
      );
      // The projection was never consulted: a GitHub board is not a
      // Forgejo one.
      assert.equal(stateCalls, 0);
    } finally {
      await cleanup?.();
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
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
        prReviews: {
          registered: false,
          reason:
            "the branch's open pull request is not resolved: no forgejo_state tool on this host (looked for a tool named *forgejo_state)",
        },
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
        prReviews: {
          registered: false,
          reason:
            "the branch's open pull request is not resolved: no forgejo_state tool on this host (looked for a tool named *forgejo_state)",
        },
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

test("a github.com origin registers the watcher's github-branch kind in the same shape", async () => {
  for (const origin of [
    "https://github.com/acme/widgets.git",
    "git@github.com:acme/widgets.git",
    "ssh://git@ssh.github.com:443/acme/widgets.git",
  ]) {
    const repo = await seedRepo();
    await gitIn(repo, ["remote", "add", "origin", origin]);
    try {
      const calls: unknown[] = [];
      const fixture = fakeContext([], {
        directory: repo,
        registry: [
          watcherRegisterTool(async (input) => {
            calls.push(input);
            return {
              content: JSON.stringify({
                ok: true,
                existing: false,
                id: "gh-1",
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
        assert.deepEqual(
          dispatched.watch,
          {
            registered: true,
            id: "gh-1",
            kind: "github-branch",
            repo: "acme/widgets",
            branch: "main",
            claimed: false,
            existing: false,
            prReviews: {
              registered: false,
              reason:
                "the branch's open pull request is not resolved for a github-branch watch — the forgejo_state projection serves Forgejo repos only",
            },
          },
          origin,
        );
        assert.deepEqual(
          calls[0],
          {
            kind: "github-branch",
            repo: "acme/widgets",
            ref: "main",
            note: `auto: dispatch ${dispatched.sessionID}`,
          },
          origin,
        );
      } finally {
        await cleanup?.();
      }
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }
});

test("an origin on a hosted service neither source watches degrades named and registers nothing", async () => {
  const repo = await seedRepo();
  await gitIn(repo, [
    "remote",
    "add",
    "origin",
    "https://gitlab.com/acme/widgets.git",
  ]);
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
      assert.equal(dispatched.ok, true);
      assert.equal(dispatched.watch.registered, false);
      assert.match(dispatched.watch.reason, /on gitlab\.com, which neither/);
      assert.equal(calls.length, 0);
    } finally {
      await cleanup?.();
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("an origin whose owner or name carries a query, a fragment, or a character outside GitHub's set degrades named and registers nothing", async () => {
  for (const origin of [
    "https://github.com/acme/widgets.git?ref=main",
    "https://github.com/acme/widgets#readme",
    "git@github.com:acme/wid%67ets.git",
  ]) {
    const repo = await seedRepo();
    await gitIn(repo, ["remote", "add", "origin", origin]);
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
        assert.equal(dispatched.ok, true, origin);
        assert.equal(dispatched.watch.registered, false, origin);
        assert.match(
          dispatched.watch.reason,
          /does not name an owner\/name repo the watcher can key/,
          origin,
        );
        assert.equal(calls.length, 0, origin);
      } finally {
        await cleanup?.();
      }
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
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
        "dv-581-auto-watch",
        { sessionID: "ses-director" },
        () => {},
      );
      assert.deepEqual(watch, {
        registered: true,
        id: "watch-1",
        kind: "branch",
        repo: "acme/widgets",
        branch: "dv-581-auto-watch",
        claimed: false,
        existing: false,
        prReviews: {
          registered: false,
          reason:
            "the branch's open pull request is not resolved: no forgejo_state tool on this host (looked for a tool named *forgejo_state)",
        },
      });
    } finally {
      await cleanup?.();
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

// The auto-watch leg for one origin under the given plugin options: the
// reply, the register calls it made, and its debug lines.
async function watchForOrigin(origin: string, options?: object) {
  const repo = await seedRepo();
  await gitIn(repo, ["remote", "add", "origin", origin]);
  try {
    const calls: unknown[] = [];
    const lines: Array<{ op: string; attrs: Record<string, unknown> }> = [];
    const fixture = fakeContext([], {
      directory: repo,
      registry: [
        watcherRegisterTool(async (input) => {
          calls.push(input);
          return { content: JSON.stringify({ ok: true, id: "watch-1" }) };
        }),
      ],
    });
    fixture.ctx.options = options;
    const watch = await autoWatchBranch(
      fixture.ctx,
      "ses-worker-1",
      repo,
      "main",
      { sessionID: "ses-director" },
      (op, attrs) => lines.push({ op, attrs }),
    );
    return { watch, calls, lines };
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}

test("www.github.com registers github-branch, and bitbucket.org degrades named", async () => {
  const github = await watchForOrigin("https://www.github.com/acme/widgets");
  assert.equal(github.watch.registered, true);
  assert.equal((github.watch as { kind?: string }).kind, "github-branch");
  const bitbucket = await watchForOrigin("git@bitbucket.org:acme/widgets.git");
  assert.equal(bitbucket.watch.registered, false);
  assert.match(
    (bitbucket.watch as { reason: string }).reason,
    /on bitbucket\.org, which neither/,
  );
  assert.equal(bitbucket.calls.length, 0);
});

test("with forgejoHosts unset, an unknown hosted origin such as codeberg.org falls through to a Forgejo branch watch", async () => {
  const { watch, calls } = await watchForOrigin(
    "https://codeberg.org/acme/widgets.git",
  );
  assert.equal(watch.registered, true);
  assert.equal((watch as { kind?: string }).kind, "branch");
  assert.equal(calls.length, 1);
});

test("with forgejoHosts set, a listed host gets the Forgejo branch watch, matched case-insensitively", async () => {
  const { watch, calls } = await watchForOrigin(
    "https://Git.Example.COM/acme/widgets.git",
    { forgejoHosts: ["GIT.example.com"] },
  );
  assert.equal(watch.registered, true);
  assert.equal((watch as { kind?: string }).kind, "branch");
  assert.deepEqual((calls[0] as { kind?: string }).kind, "branch");
});

test("with forgejoHosts set, an unlisted host such as codeberg.org degrades named, and GitHub still registers github-branch", async () => {
  const options = { forgejoHosts: ["git.example.com"] };
  const codeberg = await watchForOrigin(
    "https://codeberg.org/acme/widgets.git",
    options,
  );
  assert.equal(codeberg.watch.registered, false);
  assert.match(
    (codeberg.watch as { reason: string }).reason,
    /on codeberg\.org, which is not GitHub and not in the director's forgejoHosts list/,
  );
  assert.equal(codeberg.calls.length, 0);
  const gitlab = await watchForOrigin(
    "https://gitlab.com/acme/widgets.git",
    options,
  );
  assert.equal(gitlab.watch.registered, false);
  assert.equal(gitlab.calls.length, 0);
  const github = await watchForOrigin(
    "https://github.com/acme/widgets.git",
    options,
  );
  assert.equal((github.watch as { kind?: string }).kind, "github-branch");
});

test("the watch.registered debug line carries the watch's kind", async () => {
  const { lines } = await watchForOrigin("https://github.com/acme/widgets.git");
  const registered = lines.find((line) => line.op === "watch.registered");
  assert.equal(registered?.attrs.kind, "github-branch");
});
