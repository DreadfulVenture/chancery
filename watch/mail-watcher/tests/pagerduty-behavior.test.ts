// The pagerduty watcher suite's poll discipline and config states,
// split from the pagerduty-watches suite (DV-676).

import test from "node:test";
import assert from "node:assert/strict";
import {
  PagerDutySource,
  PD_TOKEN,
  boot,
  fakeContext,
  incidentCalls,
  mkIncident,
  optionsWith,
  pagerdutyRow,
  pdState,
  settle,
  stampedWatches,
  startForgejoFake,
  startPagerduty,
  tool,
  waitFor,
  withEnv,
  wireRow,
} from "./pagerduty-suite.ts";

// The source's poll, driven directly: the budget and the page cap are
// the walk's own bounds, and a unit test holds them against a fake
// reads surface without a boot.
const directSource = (reads: unknown, legBudgetMs?: number) =>
  new PagerDutySource({
    reads: reads as never,
    debug: () => {},
    ...(legBudgetMs !== undefined ? { legBudgetMs } : {}),
  });

const directPoll = (
  source: PagerDutySource,
  delivered: Record<string, boolean> = {},
) =>
  source.poll(
    {
      source: "pagerduty",
      id: "w-direct",
      session: "ses-direct",
      kind: "pagerduty",
      repo: "pagerduty",
      ref: "PIJ90N7",
      delivered,
    },
    { delivered, baselinePending: false, baselineAt: null },
    { memo: new Map() },
  );

const logged: string[] = [];
let originalError: typeof console.error | undefined;
const captureLog = () => {
  originalError = console.error;
  console.error = (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  };
};
const restoreLog = () => {
  console.error = originalError!;
};

test("a missing token disables the pagerduty source with its named line; the other sources still stand", async () => {
  const state = pdState();
  state.incidents = [mkIncident({})];
  const pd = await startPagerduty(state);
  const forgejo = await startForgejoFake();
  captureLog();
  try {
    const fixture = fakeContext([{ id: "ses-1", metadata: {} }]);
    fixture.ctx.options = optionsWith(forgejo.url, {
      token: undefined,
      url: pd.url,
    });
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      // Setup resolves: the source is off, the plugin is not.
      const cleanup = await boot(fixture);
      try {
        assert.ok(
          logged.some((line) =>
            line.includes(
              "the pagerduty source is off: no api token — set options.watcher.pagerduty.token on the watcher's plugins entry, or PAGERDUTY_TOKEN in the host's environment",
            ),
          ),
          logged.join("\n"),
        );
        // The Forgejo source stands: its tools are registered and a watch
        // registers against them.
        assert.ok(tool(fixture, "watcher_register"));
        const reply = JSON.parse(
          (
            await tool(fixture, "watcher_register").execute(
              { kind: "run", repo: "acme/widgets", ref: "18197" },
              { sessionID: "ses-1" },
            )
          ).content,
        );
        assert.equal(reply.ok, true);
        assert.equal(stampedWatches(fixture, "ses-1").length, 1);
        await settle(60);
        // The pagerduty source made no read and stamped no claims row.
        assert.equal(incidentCalls(state).length, 0);
        assert.equal(stampedWatches(fixture, "ses-1").length, 1);
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    restoreLog();
    await pd.close();
    await forgejo.close();
  }
});
test("the token never reaches a log line or an error", async () => {
  const state = pdState();
  state.outage = true;
  state.echo = " (upstream hunter2)";
  const pd = await startPagerduty(state);
  const forgejo = await startForgejoFake();
  captureLog();
  try {
    const fixture = fakeContext([{ id: "ses-1", metadata: {} }]);
    fixture.ctx.options = optionsWith(forgejo.url, {
      token: PD_TOKEN,
      url: pd.url,
    });
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        // The register survives the outage (the probe's unread path);
        // the poll's read failure says its line.
        await tool(fixture, "watcher_register").execute(
          { kind: "pagerduty", repo: "pagerduty", ref: "PIJ90N7" },
          { sessionID: "ses-1" },
        );
        await waitFor(() =>
          logged.some((line) =>
            line.includes(
              "the pagerduty read for service PIJ90N7 keeps its pass",
            ),
          ),
        );
        await settle(30);
      } finally {
        await cleanup?.();
      }
    });
    const failure = logged.find((line) =>
      line.includes("the pagerduty read for service PIJ90N7 keeps its pass"),
    )!;
    assert.ok(failure.includes("GET /incidents"), failure);
    assert.ok(failure.includes("HTTP 500"), failure);
    for (const line of logged) {
      assert.ok(!line.includes(PD_TOKEN), line);
      assert.ok(!line.includes("hunter2"), line);
    }
  } finally {
    restoreLog();
    await pd.close();
    await forgejo.close();
  }
});
test("the pagerduty block's three states: absent silently, unusable named, usable standing", async () => {
  const logged: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  };
  const forgejo = await startForgejoFake();
  try {
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      // No pagerduty block at all: the source is off, silently, and a
      // register of its kind throws — the kind is not on any source.
      let fixture = fakeContext([], optionsWith(forgejo.url, undefined));
      let cleanup = await boot(fixture);
      try {
        assert.ok(
          logged.every((line) => !line.includes("pagerduty")),
          logged.join("\n"),
        );
        await assert.rejects(
          tool(fixture, "watcher_register").execute(
            { kind: "pagerduty", repo: "pagerduty", ref: "PIJ90N7" },
            { sessionID: "ses-1" },
          ),
          /kind must be one of /,
        );
      } finally {
        await cleanup?.();
      }

      // A token that cannot serve: the named line, source off.
      fixture = fakeContext([], optionsWith(forgejo.url, {}));
      cleanup = await boot(fixture);
      await cleanup?.();
      assert.ok(
        logged.some((line) =>
          line.includes("the pagerduty source is off: no api token"),
        ),
        logged.join("\n"),
      );

      // An unusable url: the named line, source off.
      fixture = fakeContext(
        [],
        optionsWith(forgejo.url, {
          token: PD_TOKEN,
          url: "ftp://nope",
        }),
      );
      cleanup = await boot(fixture);
      await cleanup?.();
      assert.ok(
        logged.some((line) =>
          line.includes(
            "the pagerduty source is off: url must be the PagerDuty REST api's http(s) base",
          ),
        ),
        logged.join("\n"),
      );

      // The block is not asked for a services list anymore: a block
      // that carries one is simply ignored, the source stands.
      const state = pdState();
      state.incidents = [mkIncident({ id: "PT_SURVIVOR" })];
      const pd = await startPagerduty(state);
      try {
        fixture = fakeContext([{ id: "ses-1", metadata: {} }]);
        fixture.ctx.options = optionsWith(forgejo.url, {
          token: PD_TOKEN,
          url: pd.url,
          // The retired key rides as noise: it names nothing.
          services: [{ service: "PIJ90N7", wake: "ses-other" }],
        });
        await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
          cleanup = await boot(fixture);
          try {
            await settle(60);
            // The retired list wakes nobody: registrations are the
            // watches now.
            assert.equal(fixture.mails.length, 0);
            assert.deepEqual(stampedWatches(fixture, "ses-1"), []);
          } finally {
            await cleanup?.();
          }
        });
      } finally {
        await pd.close();
      }
    });
  } finally {
    console.error = original;
    await forgejo.close();
  }
});
test("a legacy config-stamped row adopts with its markers intact: no re-wake, a new incident still wakes", async () => {
  const state = pdState();
  state.incidents = [
    mkIncident({ id: "PT_OLD" }),
    mkIncident({ id: "PT_NEW" }),
  ];
  const pd = await startPagerduty(state);
  const forgejo = await startForgejoFake();
  try {
    const fixture = fakeContext([
      {
        id: "ses-1",
        metadata: {
          chancery: {
            watches: [
              {
                // The row the pre-DV-676 source stamped: the service
                // id as the ref, the config-mapped wake as the session,
                // the delivered markers the claims machinery wrote.
                id: "pd-PIJ90N7",
                session: "ses-1",
                kind: "pagerduty",
                ref: "PIJ90N7",
                delivered: { PT_OLD: true },
                markedAt: {
                  // A day old: inside the window-plus-skew cutoff the
                  // prune reads, so the marker survives the delivery
                  // below.
                  PT_OLD: new Date(
                    Date.now() - 24 * 60 * 60 * 1000,
                  ).toISOString(),
                },
              },
            ],
          },
        },
      },
    ]);
    fixture.ctx.options = optionsWith(forgejo.url, {
      token: PD_TOKEN,
      url: pd.url,
      // No services key: the source still runs, polling whatever
      // registrations exist — this one adopted from the stamp.
    });
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        await waitFor(() => fixture.mails.length === 1);
        // The spent id wakes nobody; the unspent one wakes once.
        assert.ok(fixture.mails[0].text.includes("incident PT_NEW"));
        const row = pagerdutyRow(fixture, "ses-1", "PIJ90N7")!;
        assert.equal(row.id, "pd-PIJ90N7");
        assert.deepEqual(row.delivered, { PT_OLD: true, PT_NEW: true });
        // The row's shape kept what the earlier source wrote.
        assert.equal(
          typeof (row as Record<string, unknown>).markedAt?.PT_OLD,
          "string",
          "the adopting kernel rewrites nothing it does not touch",
        );
        await settle(60);
        assert.equal(fixture.mails.length, 1);
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await pd.close();
    await forgejo.close();
  }
});
test("the delivered markers the window has aged out are pruned inside the delivery's stamp write", async () => {
  const state = pdState();
  state.incidents = [mkIncident({ id: "PT_NEW" })];
  const pd = await startPagerduty(state);
  const forgejo = await startForgejoFake();
  try {
    const fixture = fakeContext([
      {
        id: "ses-1",
        metadata: {
          chancery: {
            watches: [
              {
                // Three markers sit on the row: one past the
                // window-plus-skew cutoff (an id no read can ever
                // bring back), one a day old, and one with no readable
                // age at all.
                id: "w-prune000",
                session: "ses-1",
                kind: "pagerduty",
                repo: "pagerduty",
                ref: "PIJ90N7",
                delivered: { PT_STALE: true, PT_KEEP: true, PT_UNAGED: true },
                markedAt: {
                  PT_STALE: new Date(
                    Date.now() - 40 * 24 * 60 * 60 * 1000,
                  ).toISOString(),
                  PT_KEEP: new Date(
                    Date.now() - 24 * 60 * 60 * 1000,
                  ).toISOString(),
                },
              },
            ],
          },
        },
      },
    ]);
    fixture.ctx.options = optionsWith(forgejo.url, {
      token: PD_TOKEN,
      url: pd.url,
    });
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        await waitFor(() => fixture.mails.length === 1);
        assert.ok(fixture.mails[0].text.includes("incident PT_NEW"));
        // The delivery's stamp write carried the prune: the stale id's
        // marker is gone from both maps, the young one and the unaged
        // one survive, and the fresh marker carries its age.
        const row = stampedWatches(fixture, "ses-1").at(0)!;
        assert.deepEqual(row.delivered, {
          PT_KEEP: true,
          PT_UNAGED: true,
          PT_NEW: true,
        });
        assert.equal(typeof row.markedAt?.PT_NEW, "string");
        assert.equal(typeof row.markedAt?.PT_KEEP, "string");
        assert.equal(row.markedAt?.PT_STALE, undefined);
        await settle(60);
        assert.equal(fixture.mails.length, 1);
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await pd.close();
    await forgejo.close();
  }
});
test("the leg's budget stops the walk and says so; what it read still settles", async () => {
  captureLog();
  try {
    let reads = 0;
    const source = directSource(
      {
        triggeredOf: async () => {
          reads += 1;
          await new Promise((resolve) => setTimeout(resolve, 50));
          return {
            incidents: [wireRow(mkIncident({ id: `PT_SLOW_${reads}` }))],
            more: true,
          };
        },
        incidentOf: async () => {
          throw new Error("not read");
        },
        serviceOf: async () => {
          throw new Error("not read");
        },
      },
      30,
    );
    const events = await directPoll(source);
    // The first page read started inside the budget and settled; the
    // second page's check stopped the walk with its named line.
    assert.equal(events?.length, 1);
    assert.equal(events?.[0].id, "PT_SLOW_1");
    assert.ok(
      logged.some((line) =>
        line.includes(
          "the pagerduty read for service PIJ90N7 keeps its pass: the pagerduty leg ran out its 30ms pass budget; the walk reads no further this pass",
        ),
      ),
      logged.join("\n"),
    );

    // A second watch sharing the pass's memo finds the deadline spent:
    // its walk stops before the first read, its line said.
    logged.length = 0;
    reads = 0;
    const memo = new Map([["pagerduty pass deadline", Date.now() - 1]]);
    const events2 = await source.poll(
      {
        source: "pagerduty",
        id: "w-second",
        session: "ses-direct",
        kind: "pagerduty",
        repo: "pagerduty",
        ref: "PABC123",
        delivered: {},
      },
      { delivered: {}, baselinePending: false, baselineAt: null },
      { memo },
    );
    assert.deepEqual(events2, []);
    assert.equal(reads, 0);
    assert.ok(
      logged.some((line) =>
        line.includes("the pagerduty read for service PABC123 keeps its pass"),
      ),
      logged.join("\n"),
    );
  } finally {
    restoreLog();
  }
});
test("the page cap stops the walk and the pass reads no further", async () => {
  captureLog();
  try {
    let reads = 0;
    const source = directSource({
      triggeredOf: async () => {
        reads += 1;
        return {
          incidents: [wireRow(mkIncident({ id: `PT_P${reads}` }))],
          more: true,
        };
      },
      incidentOf: async () => {
        throw new Error("not read");
      },
      serviceOf: async () => {
        throw new Error("not read");
      },
    });
    const events = await directPoll(source);
    // The cap is not one of the budget's outcomes: the rows it did read
    // do not wake — the next pass reads the walk from its start.
    assert.equal(events, null);
    assert.equal(reads, 10);
    assert.ok(
      logged.some((line) =>
        line.includes(
          "the triggered incidents ran past 10 reads of 100; the pass reads no further",
        ),
      ),
      logged.join("\n"),
    );
  } finally {
    restoreLog();
  }
});
test("an unreadable answer skips the pass named", async () => {
  captureLog();
  try {
    const source = directSource({
      triggeredOf: async () => ({ incidents: "not a list" }),
      incidentOf: async () => {
        throw new Error("not read");
      },
      serviceOf: async () => {
        throw new Error("not read");
      },
    });
    const events = await directPoll(source);
    assert.equal(events, null);
    assert.ok(
      logged.some((line) =>
        line.includes("the incidents answer did not parse as an incident list"),
      ),
      logged.join("\n"),
    );
  } finally {
    restoreLog();
  }
});
