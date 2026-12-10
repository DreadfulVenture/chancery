// The watcher suite's register scenarios, split from the mail-watcher
// suite (PRJ-582).

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openWatchRegistry } from "../kernel/watch-store.ts";
import {
  NAMED,
  TOKEN,
  boot,
  fakeContext,
  forgejoState,
  makeRun,
  stampedWatches,
  startForgejo,
  tool,
  waitFor,
  withEnv,
} from "./watcher-suite.ts";
import { boot as harnessBoot } from "./watcher-harness.ts";

test("watcher_list renders a pending row's baseline state, the held row's missing time included", async () => {
  const forgejo = await startForgejo(forgejoState());
  try {
    const fixture = fakeContext(
      [
        {
          id: "ses-1",
          metadata: {
            chancery: {
              watches: [
                {
                  id: "w-pend1",
                  session: "ses-1",
                  kind: "pr-reviews",
                  repo: "acme/widgets",
                  ref: "83",
                  baseline: "pending",
                  baselineAt: 1_700_000_000_000,
                  delivered: {},
                },
                {
                  id: "w-held1",
                  session: "ses-1",
                  kind: "pr-reviews",
                  repo: "acme/widgets",
                  ref: "84",
                  baseline: "pending",
                  delivered: {},
                },
              ],
            },
          },
        },
      ],
      NAMED(forgejo.url),
    );
    await withEnv({}, async () => {
      const cleanup = await boot(fixture);
      try {
        const list = JSON.parse(
          (
            await tool(fixture, "watcher_list").execute(
              {},
              { sessionID: "ses-1" },
            )
          ).content,
        );
        const byId = new Map(list.watches.map((row) => [row.id, row]));
        assert.deepEqual(byId.get("w-pend1"), {
          id: "w-pend1",
          kind: "pr-reviews",
          repo: "acme/widgets",
          ref: "83",
          note: null,
          delivered: [],
          baseline: "pending",
          baselineAt: 1_700_000_000_000,
        });
        assert.deepEqual(byId.get("w-held1"), {
          id: "w-held1",
          kind: "pr-reviews",
          repo: "acme/widgets",
          ref: "84",
          note: null,
          delivered: [],
          baseline: "pending",
          baselineAt: null,
        });
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});
test("setup validates the watcher options; the Forgejo config rides options or the adapter's environment", async () => {
  await withEnv({}, async () => {
    // No base url, no token: each disables the watcher at setup.
    await assert.rejects(
      harnessBoot(fakeContext([], {}).ctx),
      /no Forgejo base url — set options\.watcher\.forgejoUrl.*FORGEJO_BASE_URL/,
    );
    await assert.rejects(
      harnessBoot(
        fakeContext([], { watcher: { forgejoUrl: "https://example.invalid" } })
          .ctx,
      ),
      /no Forgejo token — set options\.watcher\.forgejoToken.*FORGEJO_TOKEN/,
    );
    // A bad poll cadence still disables the plugin at setup.
    await assert.rejects(
      harnessBoot(
        fakeContext([], {
          watcher: {
            forgejoUrl: "https://example.invalid",
            forgejoToken: TOKEN,
            pollSeconds: 0,
          },
        }).ctx,
      ),
      /watcher pollSeconds must be a positive number/,
    );
    // A wrong-typed or wrong-scheme url.
    await assert.rejects(
      harnessBoot(
        fakeContext([], {
          watcher: { forgejoUrl: "ftp://nope", forgejoToken: TOKEN },
        }).ctx,
      ),
      /must be Forgejo's http\(s\) base url/,
    );
    // The environment legs carry the config when the options do not.
    const state = forgejoState();
    state.runs.set(18197, makeRun({ id: 18197, status: "success" }));
    const forgejo = await startForgejo(state);
    try {
      const fixture = fakeContext([{ id: "ses-1", metadata: {} }]);
      await withEnv(
        {
          FORGEJO_BASE_URL: forgejo.url,
          FORGEJO_TOKEN: TOKEN,
          WATCHER_POLL_SECONDS: "0.05",
        },
        async () => {
          const cleanup = await boot(fixture);
          try {
            await tool(fixture, "watcher_register").execute(
              { kind: "run", repo: "acme/widgets", ref: "18197" },
              { sessionID: "ses-1" },
            );
            await waitFor(() => fixture.mails.length === 1);
            assert.ok(
              fixture.mails[0].text.includes("run 18197 (#62) — success"),
            );
            // The token rode every request as the adapter's scheme.
            assert.deepEqual(
              [...new Set(state.auth.filter(Boolean))],
              [`token ${TOKEN}`],
            );
          } finally {
            await cleanup?.();
          }
        },
      );
    } finally {
      await forgejo.close();
    }
  });
});
test("register stamps the requesting session and watcher_list reads it back", async () => {
  const state = forgejoState();
  // The record serves with no base sha, so the register's baseline
  // read answers nothing to spend and the row is baseline-pending.
  state.prHeads.set("43", "6ee1211ada380e55f6a580c7cc20ec673b7b320b");
  const forgejo = await startForgejo(state);
  try {
    const fixture = fakeContext(
      [
        { id: "ses-1", metadata: {} },
        { id: "ses-2", metadata: {} },
      ],
      NAMED(forgejo.url),
    );
    await withEnv({}, async () => {
      const cleanup = await boot(fixture);
      try {
        const register = tool(fixture, "watcher_register");
        const reply = JSON.parse(
          (
            await register.execute(
              {
                kind: "pr",
                repo: "acme/widgets",
                ref: "43",
                note: "waiting on the review",
              },
              { sessionID: "ses-1" },
            )
          ).content,
        );
        assert.equal(reply.ok, true);
        assert.equal(reply.existing, false);
        assert.match(reply.id, /^w-[0-9a-f]{8}$/);
        assert.equal(
          reply.delivery,
          "watching pr 43 on acme/widgets; the verdict rides mail",
        );

        const row = stampedWatches(fixture, "ses-1").at(0)!;
        assert.equal(row.id, reply.id);
        assert.equal(row.session, "ses-1");
        assert.equal(row.kind, "pr");
        assert.equal(row.repo, "acme/widgets");
        assert.equal(row.ref, "43");
        assert.equal(row.claimedBy, "ses-1");
        assert.equal(row.note, "waiting on the review");
        assert.deepEqual(row.delivered, {});
        assert.deepEqual(stampedWatches(fixture, "ses-2"), []);

        const list = JSON.parse(
          (
            await tool(fixture, "watcher_list").execute(
              {},
              { sessionID: "ses-1" },
            )
          ).content,
        );
        // The fake serves no base sha for pr 43, so the register's
        // baseline read could not spend anything and the row is
        // baseline-pending — the list renders that state, the register
        // time's presence checked apart from its value.
        assert.deepEqual(
          { ...list.watches[0], baselineAt: 0 },
          {
            id: reply.id,
            kind: "pr",
            repo: "acme/widgets",
            ref: "43",
            note: "waiting on the review",
            delivered: [],
            baseline: "pending",
            baselineAt: 0,
          },
        );
        assert.ok(Number.isFinite(list.watches[0].baselineAt));
        const other = JSON.parse(
          (
            await tool(fixture, "watcher_list").execute(
              {},
              { sessionID: "ses-2" },
            )
          ).content,
        );
        assert.deepEqual(other.watches, []);
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});
test("a second register for a claimed pr returns the claim instead of a second owner", async () => {
  const state = forgejoState();
  state.prHeads.set("43", "6ee1211ada380e55f6a580c7cc20ec673b7b320b");
  const forgejo = await startForgejo(state);
  try {
    const fixture = fakeContext(
      [
        { id: "ses-1", metadata: {} },
        { id: "ses-2", metadata: {} },
      ],
      NAMED(forgejo.url),
    );
    await withEnv({}, async () => {
      const cleanup = await boot(fixture);
      try {
        const register = tool(fixture, "watcher_register");
        const first = JSON.parse(
          (
            await register.execute(
              { kind: "pr", repo: "acme/widgets", ref: "43" },
              { sessionID: "ses-1" },
            )
          ).content,
        );
        const second = JSON.parse(
          (
            await register.execute(
              { kind: "pr", repo: "acme/widgets", ref: "43" },
              { sessionID: "ses-2" },
            )
          ).content,
        );
        assert.equal(second.existing, true);
        assert.equal(second.id, first.id);
        assert.equal(second.claimedBy, "ses-1");
        assert.equal(
          second.delivery,
          `the watch is claimed: its verdict rides mail to ses-1`,
        );
        assert.equal(stampedWatches(fixture, "ses-1").length, 1);
        assert.deepEqual(stampedWatches(fixture, "ses-2"), []);

        // The owner re-registering its own watch is idempotent too.
        const again = JSON.parse(
          (
            await register.execute(
              { kind: "pr", repo: "acme/widgets", ref: "43" },
              { sessionID: "ses-1" },
            )
          ).content,
        );
        assert.equal(again.existing, true);
        assert.equal(again.id, first.id);
        assert.equal(stampedWatches(fixture, "ses-1").length, 1);
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});
test("register validates kind, repo, and ref shape; a run watch is idempotent per session", async () => {
  const forgejo = await startForgejo(forgejoState());
  try {
    const fixture = fakeContext(
      [{ id: "ses-1", metadata: {} }],
      NAMED(forgejo.url),
    );
    await withEnv({}, async () => {
      const cleanup = await boot(fixture);
      try {
        const register = tool(fixture, "watcher_register");
        const run = JSON.parse(
          (
            await register.execute(
              { kind: "run", repo: "acme/widgets", ref: "18197" },
              { sessionID: "ses-1" },
            )
          ).content,
        );
        const again = JSON.parse(
          (
            await register.execute(
              { kind: "run", repo: "acme/widgets", ref: "18197" },
              { sessionID: "ses-1" },
            )
          ).content,
        );
        assert.equal(again.existing, true);
        assert.equal(again.id, run.id);

        await assert.rejects(
          register.execute(
            { kind: "merge", repo: "acme/widgets", ref: "43" },
            { sessionID: "ses-1" },
          ),
          /kind must be one of run, pr, branch/,
        );
        await assert.rejects(
          register.execute(
            { kind: "pr", repo: "acme/widgets", ref: "not-a-number" },
            { sessionID: "ses-1" },
          ),
          /numeric pr index/,
        );
        await assert.rejects(
          register.execute(
            { kind: "run", repo: "widgets-only", ref: "18197" },
            { sessionID: "ses-1" },
          ),
          /repo must be owner\/name/,
        );
        await assert.rejects(
          register.execute(
            { kind: "branch", repo: "acme/widgets", ref: "" },
            { sessionID: "ses-1" },
          ),
          /ref must be a branch name/,
        );
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});
test("forget removes the caller's watch; a foreign claimed watch is its owner's to forget", async () => {
  const state = forgejoState();
  state.prHeads.set("43", "6ee1211ada380e55f6a580c7cc20ec673b7b320b");
  const forgejo = await startForgejo(state);
  try {
    const fixture = fakeContext(
      [
        { id: "ses-1", metadata: {} },
        { id: "ses-2", metadata: {} },
      ],
      NAMED(forgejo.url),
    );
    await withEnv({}, async () => {
      const cleanup = await boot(fixture);
      try {
        const register = tool(fixture, "watcher_register");
        const forget = tool(fixture, "watcher_forget");
        const created = JSON.parse(
          (
            await register.execute(
              { kind: "pr", repo: "acme/widgets", ref: "43" },
              { sessionID: "ses-1" },
            )
          ).content,
        );

        await assert.rejects(
          forget.execute({ id: created.id }, { sessionID: "ses-2" }),
          new RegExp(`claimed by ses-1`),
        );
        await assert.rejects(
          forget.execute({ id: "w-doesnotexist" }, { sessionID: "ses-2" }),
          /no such watch/,
        );

        const reply = JSON.parse(
          (await forget.execute({ id: created.id }, { sessionID: "ses-1" }))
            .content,
        );
        assert.equal(reply.ok, true);
        assert.deepEqual(stampedWatches(fixture, "ses-1"), []);
        await assert.rejects(
          forget.execute({ id: created.id }, { sessionID: "ses-1" }),
          /no such watch/,
        );
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});
test("a forge register whose pull request read answers 404 refuses named and stamps no row", async () => {
  const state = forgejoState();
  // The absent-record lever: the fake answers the pull request's
  // record and reviews routes 404 — the api's own answer for a pull
  // request the credential cannot see.
  state.notFound.add("pulls/43");
  const forgejo = await startForgejo(state);
  try {
    const fixture = fakeContext(
      [{ id: "ses-1", metadata: {} }],
      NAMED(forgejo.url),
    );
    await withEnv({}, async () => {
      const cleanup = await boot(fixture);
      try {
        const register = tool(fixture, "watcher_register");
        for (const kind of ["pr", "pr-reviews"]) {
          await assert.rejects(
            register.execute(
              { kind, repo: "acme/widgets", ref: "43" },
              { sessionID: "ses-1" },
            ),
            /the register read answered HTTP 404.*absent on the configured forge host.*No watch was registered/s,
          );
        }
        assert.deepEqual(
          stampedWatches(fixture, "ses-1"),
          [],
          "no watch was registered",
        );
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});
test("a forge register whose pull request read fails transiently stamps baseline-pending — the transient path", async () => {
  const state = forgejoState();
  // The per-route failure lever: the record read answers 500, not a
  // 404 — a read that could not run, never a terminal answer.
  state.fail.add("pulls/43");
  const forgejo = await startForgejo(state);
  try {
    const fixture = fakeContext(
      [{ id: "ses-1", metadata: {} }],
      NAMED(forgejo.url),
    );
    await withEnv({}, async () => {
      const cleanup = await boot(fixture);
      try {
        await tool(fixture, "watcher_register").execute(
          { kind: "pr", repo: "acme/widgets", ref: "43" },
          { sessionID: "ses-1" },
        );
        const row = stampedWatches(fixture, "ses-1").at(0)!;
        assert.equal(row.baseline, "pending");
        assert.equal(typeof row.baselineAt, "number");
        assert.deepEqual(row.delivered, {});
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});

// The DV-689 repro, modeled at the deployed shape: the store holds the
// rows, the host's session metadata carries nothing (no adoption leg to
// answer), and watcher_list — now wired to the daemon's merged view,
// exactly as daemon.ts wires it — serves the store's rows instead of a
// confident empty table.
test("watcher_list serves the durable store's rows when the host session metadata holds nothing", async () => {
  const forgejo = await startForgejo(forgejoState());
  const dir = mkdtempSync(join(tmpdir(), "watcher-repro-"));
  try {
    const fixture = fakeContext(
      // The caller session answers without the watches subtree: the
      // stamps leg of the merged list holds nothing.
      [{ id: "ses-1", metadata: {} }],
      NAMED(forgejo.url),
    );
    (fixture.ctx.options.watcher as Record<string, unknown>).dbPath = join(
      dir,
      "pr-state.db",
    );
    // The store is pre-seeded with the row the last process registered
    // (the store must be closed before the boot opens the same file).
    const store = openWatchRegistry(join(dir, "pr-state.db"));
    store.put({
      id: "w-store1",
      session: "ses-1",
      kind: "pr-reviews",
      repo: "acme/widgets",
      ref: "83",
      delivered: { "163": true },
    });
    store.close();
    await withEnv({}, async () => {
      const cleanup = await boot(fixture);
      try {
        const list = JSON.parse(
          (
            await tool(fixture, "watcher_list").execute(
              {},
              { sessionID: "ses-1" },
            )
          ).content,
        );
        assert.deepEqual(list.watches, [
          {
            id: "w-store1",
            kind: "pr-reviews",
            repo: "acme/widgets",
            ref: "83",
            note: null,
            delivered: ["163"],
          },
        ]);
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// The forge register's branch probe: the branch read at arm time. A 404
// answer — the repo itself absent on the configured host, or the branch
// never pushed — refuses the register named, no row stamped; a read that
// could not run stamps the pending row (the github register's rule); a
// served branch registers as the branch kind always did.
test("the branch register refuses named when the repo is not the configured forge's: no row stamped", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    state.notFound.add("/branches");
    const fixture = fakeContext(
      [{ id: "ses-1", metadata: {} }],
      NAMED(forgejo.url),
    );
    await withEnv({}, async () => {
      const cleanup = await boot(fixture);
      try {
        await assert.rejects(
          tool(fixture, "watcher_register").execute(
            { kind: "branch", repo: "acme/widgets", ref: "main" },
            { sessionID: "ses-1" },
          ),
          /the branch is absent on the configured forge host/,
        );
        assert.equal(
          stampedWatches(fixture, "ses-1").length,
          0,
          "no row was stamped",
        );
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});

test("the branch register refuses named when the forge serves the repo but carries no such branch", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    state.branches = [{ name: "main", sha: "a".repeat(40) }];
    const fixture = fakeContext(
      [{ id: "ses-1", metadata: {} }],
      NAMED(forgejo.url),
    );
    await withEnv({}, async () => {
      const cleanup = await boot(fixture);
      try {
        await assert.rejects(
          tool(fixture, "watcher_register").execute(
            { kind: "branch", repo: "acme/widgets", ref: "nik/never-pushed" },
            { sessionID: "ses-1" },
          ),
          /the branch is absent on the configured forge host/,
        );
        assert.equal(stampedWatches(fixture, "ses-1").length, 0);
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});

test("a branch probe that cannot run keeps the pending path: the row stamps baseline-pending and the first pass splits", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    const SHA = "6ee1211ada380e55f6a580c7cc20ec673b7b320b";
    state.branches = [{ name: "main", sha: SHA }];
    state.runs.set(18197, makeRun({ commit_sha: SHA }));
    state.fail.add("/branches");
    const fixture = fakeContext(
      [{ id: "ses-1", metadata: {} }],
      NAMED(forgejo.url),
    );
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        await tool(fixture, "watcher_register").execute(
          { kind: "branch", repo: "acme/widgets", ref: "main" },
          { sessionID: "ses-1" },
        );
        const row = stampedWatches(fixture, "ses-1").at(0)!;
        assert.equal(row.baseline, "pending");
        assert.equal(typeof row.baselineAt, "number");

        // The read heals: the first pass resolves the head, spends the
        // empty backlog, and wakes the verdict — the pending flag gone.
        state.fail.delete("/branches");
        await waitFor(() => fixture.mails.length === 1);
        assert.ok(fixture.mails[0].text.includes("run 18197"));
        const healed = stampedWatches(fixture, "ses-1").at(0)!;
        assert.equal(healed.baseline, undefined);
        assert.equal(healed.baselineAt, undefined);
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});

test("a served branch registers as the branch kind always did: no pending flag, the probe spent nothing", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    const SHA = "6ee1211ada380e55f6a580c7cc20ec673b7b320b";
    state.branches = [{ name: "main", sha: SHA }];
    const fixture = fakeContext(
      [{ id: "ses-1", metadata: {} }],
      NAMED(forgejo.url),
    );
    await withEnv({}, async () => {
      const cleanup = await boot(fixture);
      try {
        const reply = JSON.parse(
          (
            await tool(fixture, "watcher_register").execute(
              { kind: "branch", repo: "acme/widgets", ref: "main" },
              { sessionID: "ses-1" },
            )
          ).content,
        );
        assert.equal(reply.outcome, undefined);
        assert.equal(reply.existing, false);
        assert.equal(typeof reply.id, "string");
        const row = stampedWatches(fixture, "ses-1").at(0)!;
        assert.equal(row.baseline, undefined);
        assert.deepEqual(row.delivered, {});
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});

// The forge clamps every list page to its settings ceiling (50, read
// live): the walk's termination keys on an empty page, never a short
// one, and its ask rides the ceiling the settings read named.
test("the branch walk reads past the forge's page clamp: a branch past position 50 registers, and the ask rides the ceiling", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    const SHA = "6ee1211ada380e55f6a580c7cc20ec673b7b320b";
    state.branchClamp = 50;
    state.branches = Array.from({ length: 120 }, (_, i) => ({
      name: `branch-${i + 1}`,
      sha: SHA,
    }));
    // The watched branch sits at position 91: the clamp's second page.
    state.branches[90] = { name: "nik/deep", sha: SHA };
    state.runs.set(18197, makeRun({ commit_sha: SHA }));
    const fixture = fakeContext(
      [{ id: "ses-1", metadata: {} }],
      NAMED(forgejo.url),
    );
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        await tool(fixture, "watcher_register").execute(
          { kind: "branch", repo: "acme/widgets", ref: "nik/deep" },
          { sessionID: "ses-1" },
        );
        assert.ok(
          state.calls.some((call) => call.path.endsWith("/settings/api")),
          "the ceiling rode the settings read",
        );
        const branchCalls = state.calls.filter((call) =>
          call.path.endsWith("/branches"),
        );
        assert.equal(
          branchCalls[0].query.limit,
          "50",
          "the walk asks what the forge can serve",
        );
        assert.equal(
          branchCalls[1].query.page,
          "2",
          "a clamped short page is not the end",
        );
        // The watch resolves its head past the clamp and wakes.
        await waitFor(() => fixture.mails.length === 1);
        assert.ok(fixture.mails[0].text.includes("run 18197"));
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});

test("the probe still refuses a truly-absent branch: the walk ends at the listing's empty page past the clamp", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    state.branchClamp = 50;
    state.branches = Array.from({ length: 120 }, (_, i) => ({
      name: `branch-${i + 1}`,
      sha: "a".repeat(40),
    }));
    const fixture = fakeContext(
      [{ id: "ses-1", metadata: {} }],
      NAMED(forgejo.url),
    );
    await withEnv({}, async () => {
      const cleanup = await boot(fixture);
      try {
        await assert.rejects(
          tool(fixture, "watcher_register").execute(
            { kind: "branch", repo: "acme/widgets", ref: "nik/never" },
            { sessionID: "ses-1" },
          ),
          /the branch is absent on the configured forge host/,
        );
        assert.equal(stampedWatches(fixture, "ses-1").length, 0);
        // 120 branches at the 50-row clamp: pages 1-3 served rows, page
        // 4 came back empty, and that empty page — not a short one —
        // ended the walk.
        const branchCalls = state.calls.filter((call) =>
          call.path.endsWith("/branches"),
        );
        assert.equal(
          branchCalls.at(-1)?.query.page,
          "4",
          "the walk walked to the empty page",
        );
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});

test("a walk that serves rows on every page of its bound rules nothing: the register proceeds pending", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    state.branchClamp = 50;
    // 520 branches: the walk's ten 50-row pages all serve rows, so no
    // empty page ever ends it — the branch may sit past the bound.
    state.branches = Array.from({ length: 520 }, (_, i) => ({
      name: `branch-${i + 1}`,
      sha: "a".repeat(40),
    }));
    const fixture = fakeContext(
      [{ id: "ses-1", metadata: {} }],
      NAMED(forgejo.url),
    );
    await withEnv({}, async () => {
      const cleanup = await boot(fixture);
      try {
        await tool(fixture, "watcher_register").execute(
          { kind: "branch", repo: "acme/widgets", ref: "branch-9999" },
          { sessionID: "ses-1" },
        );
        const row = stampedWatches(fixture, "ses-1").at(0)!;
        assert.equal(row.baseline, "pending");
        assert.equal(typeof row.baselineAt, "number");
        const branchCalls = state.calls.filter((call) =>
          call.path.endsWith("/branches"),
        );
        assert.equal(branchCalls.length, 10, "the walk ran its bound out");
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});
