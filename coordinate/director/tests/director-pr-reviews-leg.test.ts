// The dispatch's pr-reviews leg (DV-659, DV-669): the board-driven
// resolution and registration tests, split from the branch-watch
// suite when the file crossed the lint's line cap. The fixtures ride
// here: the faked board and the faked watcher tools, the git legs real
// against throwaway repos.

import assert from "node:assert/strict";
import test from "node:test";
import { rmSync } from "node:fs";
import plugin from "../director.ts";
import {
  dispatchWorker,
  fakeContext,
  gitIn,
  seedRepo,
  type ToolDef,
} from "./fakes.ts";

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

async function dispatchedWithBoard(
  board: unknown,
  overrides: {
    register?: ToolDef["execute"];
    state?: ToolDef["execute"];
    origin?: string;
    pluginOptions?: Record<string, unknown>;
  } = {},
) {
  const repo = await seedRepo();
  await gitIn(repo, [
    "remote",
    "add",
    "origin",
    overrides.origin ?? "https://git.example.com/acme/widgets.git",
  ]);
  try {
    const calls: Array<Record<string, unknown>> = [];
    const fixture = fakeContext([], {
      directory: repo,
      ...(overrides.pluginOptions
        ? { pluginOptions: overrides.pluginOptions }
        : {}),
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
  // A designed degrade: the next dispatch re-resolves it, so it rides
  // the debug surface — pinned the way the no-open-PR test pins its own.
  assert.equal(dispatched.watch.prReviews.designed, true);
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

test("a mixed-case origin resolves the board row the sync normalized", async () => {
  // Forgejo's slugs are case-insensitive and the watcher's board
  // carries them normalized: the origin's case must not cost the
  // dispatch its resolution.
  const { dispatched, calls } = await dispatchedWithBoard(
    { ok: true, prs: [openPrRow()] },
    { origin: "https://git.example.com/ACME/Widgets.git" },
  );
  assert.equal(dispatched.watch.prReviews.registered, true);
  assert.deepEqual(
    calls.map((call) => ({ kind: call.kind, repo: call.repo })),
    [
      { kind: "branch", repo: "acme/widgets" },
      { kind: "pr-reviews", repo: "acme/widgets" },
    ],
  );
});

test("the staleness bound reads the deployment's poll cadence", async () => {
  // A row 120s old: stale at the default 90s bound (three 30s
  // cadences), fresh at the 60s-cadence deployment's 180s one.
  const staleAtDefault = await dispatchedWithBoard({
    ok: true,
    prs: [
      openPrRow({ syncedAt: new Date(Date.now() - 120_000).toISOString() }),
    ],
  });
  assert.equal(staleAtDefault.dispatched.watch.prReviews.registered, false);
  assert.match(staleAtDefault.dispatched.watch.prReviews.reason, /is stale/);
  const freshAtWider = await dispatchedWithBoard(
    {
      ok: true,
      prs: [
        openPrRow({ syncedAt: new Date(Date.now() - 120_000).toISOString() }),
      ],
    },
    { pluginOptions: { watcherPollSeconds: 60 } },
  );
  assert.equal(freshAtWider.dispatched.watch.prReviews.registered, true);
  assert.equal(freshAtWider.calls.length, 2);
});

test("the designed not-yet degrade rides the debug surface, not the error line", async () => {
  const logged: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  };
  try {
    // The debug switch is live for the test: a regression that deletes
    // the debug call entirely would otherwise pass — the no-op early
    // return hides it — so the captured op line is the positive half.
    const { dispatched } = await dispatchedWithBoard(
      { ok: true, prs: [] },
      { pluginOptions: { logLevel: "debug" } },
    );
    assert.equal(dispatched.watch.prReviews.registered, false);
    assert.equal(dispatched.watch.prReviews.designed, true);
    assert.ok(
      logged.some((line) => line.includes("op=watch.prReviews.not-yet")),
      `the debug surface never carried the not-yet line: ${logged.join(" | ")}`,
    );
  } finally {
    console.error = original;
  }
  assert.equal(
    logged.filter((line) => line.includes("pr-reviews degraded")).length,
    0,
    `the designed degrade took the error line: ${logged.find((line) => line.includes("pr-reviews degraded"))}`,
  );
});

test("a quoted cadence parses and an unparseable one degrades named", async () => {
  // The parse is the daemon's own pollSeconds: a positive number,
  // quoted or bare — a quoted "60" is a 60s cadence, not a silently
  // ignored value riding the default.
  const quoted = await dispatchedWithBoard(
    { ok: true, prs: [openPrRow()] },
    { pluginOptions: { watcherPollSeconds: "60" } },
  );
  assert.equal(quoted.dispatched.watch.prReviews.registered, true);
  assert.equal(quoted.calls.length, 2);

  // What the daemon's knob would refuse, this one refuses too: the
  // dispatch lands, the watch degrades named, and the reason carries
  // the ignored value.
  const refused = await dispatchedWithBoard(
    { ok: true, prs: [openPrRow()] },
    { pluginOptions: { watcherPollSeconds: "not a number" } },
  );
  assert.equal(refused.dispatched.ok, true);
  assert.equal(refused.dispatched.watch.registered, false);
  assert.match(
    refused.dispatched.watch.reason,
    /watcherPollSeconds must be a positive number \(got "not a number"\)/,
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
