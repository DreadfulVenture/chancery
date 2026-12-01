// The pagerduty watcher suite's scenarios, split from the
// pagerduty-watcher suite (PRJ-582).

import test from "node:test";
import assert from "node:assert/strict";
import {
  PD_TOKEN,
  PagerDutySource,
  boot,
  fakeContext,
  incidentCalls,
  mkIncident,
  optionsWith,
  pagerdutyRow,
  patchStamps,
  pdState,
  readStamps,
  settle,
  stampedWatches,
  startForgejoFake,
  startPagerduty,
  tool,
  waitFor,
  withEnv,
} from "./pagerduty-suite.ts";
test("the delivered map prunes what the read window can never bring back", async () => {
  const state = pdState();
  // The still-triggered fresh incident: its marker is young, so it
  // keeps the marker and does not re-wake.
  state.incidents = [mkIncident({ id: "PT_FRESH" })];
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
                id: "pd-PIJ90N7",
                session: "ses-1",
                kind: "pagerduty",
                ref: "PIJ90N7",
                delivered: { PT_STALE: true, PT_FRESH: true },
                markedAt: {
                  // Past the window's age limit: no read of the route's
                  // date window can bring the id back, so the marker is
                  // prunable.
                  PT_STALE: new Date(
                    Date.now() - 40 * 24 * 60 * 60 * 1000,
                  ).toISOString(),
                  // One day old: inside the window, kept.
                  PT_FRESH: new Date(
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
      services: [{ service: "PIJ90N7", wake: "ses-1" }],
    });
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        await waitFor(() => {
          const row = pagerdutyRow(fixture, "ses-1", "PIJ90N7");
          return !!row && !("PT_STALE" in (row.delivered ?? {}));
        });
        const row = pagerdutyRow(fixture, "ses-1", "PIJ90N7")!;
        // The stale marker is gone; the fresh one survives with its age.
        assert.deepEqual(row.delivered, { PT_FRESH: true });
        assert.equal(typeof row.markedAt?.PT_FRESH, "string");
        // The still-triggered fresh incident does not re-wake, and the
        // stale id — which no read can serve — wakes nothing either.
        await settle(60);
        assert.equal(fixture.mails.length, 0);
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await pd.close();
    await forgejo.close();
  }
});
test("a failed prune write defers the pass and keeps what the stamp owns", async () => {
  const state = pdState();
  state.incidents = [mkIncident({ id: "PT_FRESH" })];
  const pd = await startPagerduty(state);
  const forgejo = await startForgejoFake();
  const logged: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  };
  try {
    const fixture = fakeContext([
      {
        id: "ses-1",
        metadata: {
          chancery: {
            watches: [
              {
                id: "pd-PIJ90N7",
                session: "ses-1",
                kind: "pagerduty",
                ref: "PIJ90N7",
                delivered: { PT_STALE: true, PT_FRESH: true },
                markedAt: {
                  PT_STALE: new Date(
                    Date.now() - 40 * 24 * 60 * 60 * 1000,
                  ).toISOString(),
                  PT_FRESH: new Date(
                    Date.now() - 24 * 60 * 60 * 1000,
                  ).toISOString(),
                },
              },
            ],
          },
        },
      },
    ]);
    const realUpdate = fixture.ctx.session.update;
    let failOn = 0;
    let updateCalls = 0;
    fixture.ctx.session.update = async (input: {
      sessionID: string;
      metadata: Record<string, unknown>;
    }) => {
      updateCalls += 1;
      if (updateCalls === failOn) throw new Error("stamp write exploded");
      return realUpdate(input);
    };
    fixture.ctx.options = optionsWith(forgejo.url, {
      token: PD_TOKEN,
      url: pd.url,
      services: [{ service: "PIJ90N7", wake: "ses-1" }],
    });
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      // Pass 1: the row is found, the prune's write fails, and the pass
      // ends there — no incidents read, no markers dropped from the
      // caller's view, no mail.
      failOn = 1;
      const cleanup = await boot(fixture);
      try {
        await waitFor(() =>
          logged.some((line) => line.includes("stamp write to ses-1 failed")),
        );
        assert.equal(
          incidentCalls(state).length,
          0,
          "a failed prune write costs the pass its read",
        );
        assert.equal(fixture.mails.length, 0);
        // The next pass's prune commits: the stale marker leaves the
        // stamp, the fresh one stays, and nothing wakes either way.
        await waitFor(() => {
          const row = pagerdutyRow(fixture, "ses-1", "PIJ90N7");
          return !!row && !("PT_STALE" in (row.delivered ?? {}));
        });
        assert.deepEqual(pagerdutyRow(fixture, "ses-1", "PIJ90N7")!.delivered, {
          PT_FRESH: true,
        });
        await settle(60);
        assert.equal(fixture.mails.length, 0);
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    console.error = original;
    await pd.close();
    await forgejo.close();
  }
});
test("the leg's pass budget stops the walk, and everything it read still wakes — once", async () => {
  const state = pdState();
  state.pageSize = 1;
  state.delayMs = 25;
  state.incidents = Array.from({ length: 10 }, (_, index) =>
    mkIncident({ id: `PT_BUDGET_${index}` }),
  );
  const pd = await startPagerduty(state);
  try {
    const fixture = fakeContext([{ id: "ses-1", metadata: {} }]);
    const source = (legBudgetMs: number) =>
      new PagerDutySource({
        config: {
          token: PD_TOKEN,
          url: pd.url,
          services: [{ service: "PIJ90N7", wake: "ses-1" }],
        },
        ctx: fixture.ctx,
        debug: () => {},
        patchStamps,
        readStamps,
        isStopped: () => false,
        failedWrites: new Set(),
        legBudgetMs,
      });
    // One incident per ~25ms page against an 80ms budget: a few pages
    // read, the rest wait for a later pass.
    await source(80).poll();
    const woken = fixture.mails.map(
      (mail) => /incident (PT_BUDGET_\d+)/.exec(mail.text)![1],
    );
    assert.ok(woken.length >= 1, "the budget let the first pages read");
    assert.ok(woken.length < 10, "the budget stopped the walk before its end");
    assert.equal(
      new Set(woken).size,
      woken.length,
      "no double wake under the bound",
    );

    // A later pass with room to spare reads the rest: every incident
    // wakes exactly once — the bound deferred the walk, it never
    // dropped or duplicated a wake.
    await source(10_000).poll();
    const all = fixture.mails.map(
      (mail) => /incident (PT_BUDGET_\d+)/.exec(mail.text)![1],
    );
    assert.equal(new Set(all).size, 10);
    assert.equal(all.length, 10);
    const row = pagerdutyRow(fixture, "ses-1", "PIJ90N7")!;
    assert.equal(Object.keys(row.delivered ?? {}).length, 10);
  } finally {
    await pd.close();
  }
});
test("a stamp write that reports failure after applying owes its mail, and the next pass delivers it once", async () => {
  const state = pdState();
  state.incidents = [mkIncident({ id: "PT_OWNED" })];
  const pd = await startPagerduty(state);
  const forgejo = await startForgejoFake();
  try {
    const fixture = fakeContext([{ id: "ses-1", metadata: {} }]);
    const realUpdate = fixture.ctx.session.update;
    let failOn = 0;
    let updateCalls = 0;
    // The apply-then-throw shape: the write lands on the host's record
    // and only then reports failure — patchStamps answers false while
    // the marker it wrote is already spent.
    fixture.ctx.session.update = async (input: {
      sessionID: string;
      metadata: Record<string, unknown>;
    }) => {
      updateCalls += 1;
      if (updateCalls === failOn) {
        await realUpdate(input);
        throw new Error("stamp write exploded");
      }
      return realUpdate(input);
    };
    fixture.ctx.options = optionsWith(forgejo.url, {
      token: PD_TOKEN,
      url: pd.url,
      services: [{ service: "PIJ90N7", wake: "ses-1" }],
    });
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      // Pass 1: the ensure write lands, the settle's mark write applies
      // then reports failed — the marker is spent, the mail is owed,
      // and nothing is delivered this pass.
      failOn = 2;
      const cleanup = await boot(fixture);
      try {
        await waitFor(() => {
          const row = pagerdutyRow(fixture, "ses-1", "PIJ90N7");
          return !!row && !!(row.delivered ?? {}).PT_OWNED;
        });
        assert.equal(fixture.mails.length, 0, "a failed write mails nothing");
        // The next pass finds the spent marker under a failed write and
        // delivers the owed mail — once.
        await waitFor(() => fixture.mails.length === 1);
        assert.ok(fixture.mails[0].text.includes("incident PT_OWNED"));
        await settle(60);
        assert.equal(fixture.mails.length, 1, "no double wake");
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await pd.close();
    await forgejo.close();
  }
});
test("a stamp write that fails without applying retries the wake without doubling it", async () => {
  const state = pdState();
  state.incidents = [mkIncident({ id: "PT_RETRIED" })];
  const pd = await startPagerduty(state);
  const forgejo = await startForgejoFake();
  try {
    const fixture = fakeContext([{ id: "ses-1", metadata: {} }]);
    const realUpdate = fixture.ctx.session.update;
    let failOn = 0;
    let updateCalls = 0;
    fixture.ctx.session.update = async (input: {
      sessionID: string;
      metadata: Record<string, unknown>;
    }) => {
      updateCalls += 1;
      if (updateCalls === failOn) throw new Error("stamp write exploded");
      return realUpdate(input);
    };
    fixture.ctx.options = optionsWith(forgejo.url, {
      token: PD_TOKEN,
      url: pd.url,
      services: [{ service: "PIJ90N7", wake: "ses-1" }],
    });
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      // Pass 1: the ensure write lands, the settle's mark write fails
      // before applying — no marker, no mail, the attempt is owed.
      failOn = 2;
      const cleanup = await boot(fixture);
      try {
        // The retry re-marks and mails on a later pass: one wake.
        await waitFor(() => fixture.mails.length === 1);
        assert.ok(fixture.mails[0].text.includes("incident PT_RETRIED"));
        assert.deepEqual(pagerdutyRow(fixture, "ses-1", "PIJ90N7")!.delivered, {
          PT_RETRIED: true,
        });
        await settle(60);
        assert.equal(fixture.mails.length, 1, "no double wake");
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await pd.close();
    await forgejo.close();
  }
});
test("the passes leave stamp rows the registry does not own exactly as their owner wrote them", async () => {
  const state = pdState();
  state.incidents = [mkIncident({ id: "PT_HYGIENE" })];
  const pd = await startPagerduty(state);
  const forgejo = await startForgejoFake();
  try {
    const mystery = {
      id: "mystery-row",
      kind: "vendor-thing",
      ref: "whatever",
      note: "not the watcher's",
      delivered: { Q1: true },
    };
    const fixture = fakeContext([
      {
        id: "ses-1",
        metadata: {
          chancery: {
            watches: [
              mystery,
              {
                id: "pd-PIJ90N7",
                session: "ses-1",
                kind: "pagerduty",
                ref: "PIJ90N7",
                delivered: { PT_HYGIENE: true },
              },
            ],
          },
        },
      },
    ]);
    fixture.ctx.options = optionsWith(forgejo.url, {
      token: PD_TOKEN,
      url: pd.url,
      services: [{ service: "PIJ90N7", wake: "ses-1" }],
    });
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        // The claims row re-ensured from the config keeps the marker it
        // was stamped with: the still-triggered incident it already
        // delivered does not re-wake.
        await settle(60);
        assert.equal(fixture.mails.length, 0);
        // A register and a forget ride the same stamp: neither resets
        // nor drops the rows whose kinds the registry never polls.
        const reply = JSON.parse(
          (
            await tool(fixture, "watcher_register").execute(
              { kind: "run", repo: "acme/widgets", ref: "18197" },
              { sessionID: "ses-1" },
            )
          ).content,
        );
        assert.equal(reply.ok, true);
        await settle(30);
        await tool(fixture, "watcher_forget").execute(
          { id: reply.id },
          { sessionID: "ses-1" },
        );
        await settle(30);
        const rows = stampedWatches(fixture, "ses-1");
        const kept = rows.find((row) => row.id === "mystery-row");
        assert.ok(kept, "the row outside WATCH_KINDS survives every pass");
        assert.equal(kept!.kind, "vendor-thing");
        assert.deepEqual(kept!.delivered, { Q1: true });
        assert.ok(
          rows.some((row) => row.kind === "pagerduty" && row.ref === "PIJ90N7"),
          "the claims row keeps its place beside it",
        );
        assert.equal(fixture.mails.length, 0);
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await pd.close();
    await forgejo.close();
  }
});
test("a failed delivery logs its failure and never a delivered line", async () => {
  const state = pdState();
  state.incidents = [mkIncident({ id: "PT_MAILFAIL" })];
  const pd = await startPagerduty(state);
  const forgejo = await startForgejoFake();
  const logged: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  };
  const previousSpan = process.env.MEMORY_SPAN_LOG;
  process.env.MEMORY_SPAN_LOG = "debug";
  try {
    const fixture = fakeContext([{ id: "ses-1", metadata: {} }]);
    const realSynthetic = fixture.ctx.session.synthetic;
    let failNext = false;
    fixture.ctx.session.synthetic = async (input: {
      sessionID: string;
      text: string;
    }) => {
      if (failNext) {
        failNext = false;
        throw new Error("mail leg exploded");
      }
      return realSynthetic(input);
    };
    fixture.ctx.options = optionsWith(forgejo.url, {
      token: PD_TOKEN,
      url: pd.url,
      services: [{ service: "PIJ90N7", wake: "ses-1" }],
    });
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      failNext = true;
      const cleanup = await boot(fixture);
      try {
        // The delivery throws once: the failure is said — its own
        // console.error and its own debug op — and no delivered op
        // names the incident, on this pass or any later one (the
        // marker was spent first; the lost mail is the accepted trade).
        await waitFor(() =>
          logged.some((line) => line.includes("incident.undelivered")),
        );
        assert.ok(
          logged.some((line) => line.includes("mail delivery to ses-1 failed")),
          logged.join("\n"),
        );
        await settle(60);
        assert.ok(
          logged.every((line) => !line.includes("incident.delivered")),
          logged.join("\n"),
        );
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    console.error = original;
    if (previousSpan === undefined) delete process.env.MEMORY_SPAN_LOG;
    else process.env.MEMORY_SPAN_LOG = previousSpan;
    await pd.close();
    await forgejo.close();
  }
});
