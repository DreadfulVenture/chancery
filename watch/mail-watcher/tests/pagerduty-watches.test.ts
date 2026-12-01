// The pagerduty watcher suite's scenarios, split from the
// pagerduty-watcher suite (PRJ-582).

import test from "node:test";
import assert from "node:assert/strict";
import {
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
} from "./pagerduty-suite.ts";
test("a triggered incident wakes its mapped target exactly once, with the claims row on the target's stamp", async () => {
  const state = pdState();
  state.incidents = [mkIncident({})];
  const pd = await startPagerduty(state);
  const forgejo = await startForgejoFake();
  try {
    const fixture = fakeContext([{ id: "ses-director", metadata: {} }]);
    fixture.ctx.options = optionsWith(forgejo.url, {
      token: PD_TOKEN,
      url: pd.url,
      services: [
        { service: "PIJ90N7", wake: "ses-director", note: "the matrix stack" },
      ],
    });
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        await waitFor(() => fixture.mails.length === 1);
        const mail = fixture.mails[0];
        assert.equal(mail.sessionID, "ses-director");
        assert.ok(mail.text.startsWith("<system-reminder>"));
        assert.ok(mail.text.endsWith("</system-reminder>"));
        assert.ok(mail.text.includes("PagerDuty mail — incident"));
        assert.ok(
          mail.text.includes(
            "watch pd-PIJ90N7 — pagerduty PIJ90N7 — the matrix stack",
          ),
        );
        assert.ok(mail.text.includes("incident PT4KHLK (#1234) — triggered"));
        assert.ok(mail.text.includes("title The server is on fire."));
        assert.ok(
          mail.text.includes("url https://example.invalid/incidents/PT4KHLK"),
        );
        assert.ok(mail.text.includes("triggered at 2026-11-19T00:00:00Z"));

        const row = pagerdutyRow(fixture, "ses-director", "PIJ90N7")!;
        assert.equal(row.id, "pd-PIJ90N7");
        assert.equal(row.session, "ses-director");
        assert.equal(row.note, "the matrix stack");
        assert.deepEqual(row.delivered, { PT4KHLK: true });

        // Every PagerDuty read rode the api key in the route's scheme.
        assert.ok(state.auth.length > 0);
        assert.deepEqual(
          [...new Set(state.auth.filter(Boolean))],
          [`Token token=${PD_TOKEN}`],
        );
        // The read asked for the watched service's triggered incidents,
        // under the read's own date window (the `since` pin: the
        // request bounds what the read can serve).
        assert.ok(incidentCalls(state).length > 0);
        for (const call of incidentCalls(state)) {
          assert.equal(call.query["statuses[]"], "triggered");
          assert.equal(call.query["service_ids[]"], "PIJ90N7");
          const windowMs = Date.now() - Date.parse(call.query.since);
          assert.ok(
            windowMs > 29 * 24 * 60 * 60 * 1000 &&
              windowMs < 31 * 24 * 60 * 60 * 1000,
            `since is the read window: ${call.query.since}`,
          );
        }

        // Delivered once, ever: further passes re-send nothing.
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
test("an acknowledged or resolved incident wakes nothing; flipping to triggered wakes once", async () => {
  const state = pdState();
  state.incidents = [
    mkIncident({ id: "PT_OPEN" }),
    mkIncident({ id: "PT_ACK", status: "acknowledged" }),
    mkIncident({ id: "PT_RES", status: "resolved" }),
  ];
  const pd = await startPagerduty(state);
  const forgejo = await startForgejoFake();
  try {
    const fixture = fakeContext([{ id: "ses-1", metadata: {} }]);
    fixture.ctx.options = optionsWith(forgejo.url, {
      token: PD_TOKEN,
      url: pd.url,
      services: [{ service: "PIJ90N7", wake: "ses-1" }],
    });
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        await waitFor(() => fixture.mails.length === 1);
        assert.ok(fixture.mails[0].text.includes("incident PT_OPEN"));
        assert.deepEqual(pagerdutyRow(fixture, "ses-1", "PIJ90N7")!.delivered, {
          PT_OPEN: true,
        });
        await settle(60);
        assert.equal(
          fixture.mails.length,
          1,
          "an acknowledged or resolved incident wakes nothing",
        );

        // The acknowledged incident flips to triggered: the id was never
        // spent, so it wakes — once.
        state.incidents = state.incidents.map((row) =>
          row.id === "PT_ACK" ? { ...row, status: "triggered" } : row,
        );
        await waitFor(() => fixture.mails.length === 2);
        assert.ok(fixture.mails[1].text.includes("incident PT_ACK"));
        await settle(60);
        assert.equal(fixture.mails.length, 2);

        // The resolved one, same rule.
        state.incidents = state.incidents.map((row) =>
          row.id === "PT_RES" ? { ...row, status: "triggered" } : row,
        );
        await waitFor(() => fixture.mails.length === 3);
        assert.ok(fixture.mails[2].text.includes("incident PT_RES"));
        assert.deepEqual(pagerdutyRow(fixture, "ses-1", "PIJ90N7")!.delivered, {
          PT_OPEN: true,
          PT_ACK: true,
          PT_RES: true,
        });
        await settle(60);
        assert.equal(fixture.mails.length, 3, "no wake repeats");
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await pd.close();
    await forgejo.close();
  }
});
test("a missing token disables the pagerduty source with its named line; the Forgejo source still stands", async () => {
  const state = pdState();
  state.incidents = [mkIncident({})];
  const pd = await startPagerduty(state);
  const forgejo = await startForgejoFake();
  const logged: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  };
  try {
    const fixture = fakeContext([{ id: "ses-1", metadata: {} }]);
    fixture.ctx.options = optionsWith(forgejo.url, {
      token: undefined,
      url: pd.url,
      services: [{ service: "PIJ90N7", wake: "ses-1" }],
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
    console.error = original;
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
  const logged: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  };
  try {
    const fixture = fakeContext([{ id: "ses-1", metadata: {} }]);
    fixture.ctx.options = optionsWith(forgejo.url, {
      token: PD_TOKEN,
      url: pd.url,
      services: [{ service: "PIJ90N7", wake: "ses-1" }],
    });
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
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
    console.error = original;
    await pd.close();
    await forgejo.close();
  }
});
test("the incidents walk pages on the offset to the answer's end", async () => {
  const state = pdState();
  state.pageSize = 2;
  state.incidents = [
    mkIncident({ id: "PT_ONE", number: 1 }),
    mkIncident({ id: "PT_TWO", number: 2 }),
    mkIncident({ id: "PT_THREE", number: 3 }),
  ];
  const pd = await startPagerduty(state);
  const forgejo = await startForgejoFake();
  try {
    const fixture = fakeContext([{ id: "ses-1", metadata: {} }]);
    fixture.ctx.options = optionsWith(forgejo.url, {
      token: PD_TOKEN,
      url: pd.url,
      services: [{ service: "PIJ90N7", wake: "ses-1" }],
    });
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        await waitFor(() => fixture.mails.length === 3);
        const woken = fixture.mails
          .map((mail) => /incident (PT_\w+) /.exec(mail.text)?.[1])
          .sort();
        assert.deepEqual(woken, ["PT_ONE", "PT_THREE", "PT_TWO"]);
        // The walk read the offsets the fake's page size demanded, at
        // the route's own page size — advancing by what the answers
        // served, and stopping at the empty end.
        const offsets = [
          ...new Set(incidentCalls(state).map((call) => call.query.offset)),
        ].sort();
        assert.deepEqual(offsets, ["0", "2"]);
        for (const call of incidentCalls(state)) {
          assert.equal(call.query.limit, "100");
        }
        await settle(60);
        assert.equal(fixture.mails.length, 3, "no wake repeats");
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await pd.close();
    await forgejo.close();
  }
});
test("each watched service wakes the target its config names", async () => {
  const state = pdState();
  state.incidents = [
    mkIncident({ id: "PT_ON_A", service: "PIJ90N7" }),
    mkIncident({ id: "PT_ON_B", service: "PABC123" }),
  ];
  const pd = await startPagerduty(state);
  const forgejo = await startForgejoFake();
  try {
    const fixture = fakeContext([
      { id: "ses-1", metadata: {} },
      { id: "ses-2", metadata: {} },
    ]);
    fixture.ctx.options = optionsWith(forgejo.url, {
      token: PD_TOKEN,
      url: pd.url,
      services: [
        { service: "PIJ90N7", wake: "ses-1" },
        { service: "PABC123", wake: "ses-2" },
      ],
    });
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        await waitFor(() => fixture.mails.length === 2);
        const mailFor = (sessionID: string) =>
          fixture.mails.find((mail) => mail.sessionID === sessionID)!.text;
        assert.ok(mailFor("ses-1").includes("incident PT_ON_A"));
        assert.ok(mailFor("ses-1").includes("pagerduty PIJ90N7"));
        assert.ok(mailFor("ses-2").includes("incident PT_ON_B"));
        assert.ok(mailFor("ses-2").includes("pagerduty PABC123"));
        assert.deepEqual(pagerdutyRow(fixture, "ses-1", "PIJ90N7")!.delivered, {
          PT_ON_A: true,
        });
        assert.deepEqual(pagerdutyRow(fixture, "ses-2", "PABC123")!.delivered, {
          PT_ON_B: true,
        });
        // Each service was read for itself alone.
        const services = new Set(
          incidentCalls(state).map((call) => call.query["service_ids[]"]),
        );
        assert.deepEqual([...services].sort(), ["PABC123", "PIJ90N7"]);
        await settle(60);
        assert.equal(fixture.mails.length, 2);
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await pd.close();
    await forgejo.close();
  }
});
test("a reload finds the spent markers and wakes nobody; a new incident still wakes", async () => {
  const state = pdState();
  state.incidents = [mkIncident({ id: "PT_FIRST" })];
  const pd = await startPagerduty(state);
  const forgejo = await startForgejoFake();
  try {
    const fixture = fakeContext([{ id: "ses-1", metadata: {} }]);
    fixture.ctx.options = optionsWith(forgejo.url, {
      token: PD_TOKEN,
      url: pd.url,
      services: [{ service: "PIJ90N7", wake: "ses-1" }],
    });
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const first = await boot(fixture);
      try {
        await waitFor(() => fixture.mails.length === 1);
        assert.ok(fixture.mails[0].text.includes("incident PT_FIRST"));
      } finally {
        await first?.();
      }

      // The second instance reads the same stamp: the marker keeps the
      // incident to its one wake.
      const second = await boot(fixture);
      try {
        await settle(60);
        assert.equal(fixture.mails.length, 1);
        assert.deepEqual(pagerdutyRow(fixture, "ses-1", "PIJ90N7")!.delivered, {
          PT_FIRST: true,
        });

        // An incident that arrives after the reload wakes once.
        state.incidents.push(mkIncident({ id: "PT_SECOND", number: 2 }));
        await waitFor(() => fixture.mails.length === 2);
        assert.ok(fixture.mails[1].text.includes("incident PT_SECOND"));
        await settle(60);
        assert.equal(fixture.mails.length, 2);
      } finally {
        await second?.();
      }
    });
  } finally {
    await pd.close();
    await forgejo.close();
  }
});
test("unusable pagerduty config disables the source with its named line, entry by entry", async () => {
  const logged: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  };
  const forgejo = await startForgejoFake();
  try {
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      // No pagerduty block at all: the source is off, silently.
      let fixture = fakeContext([], optionsWith(forgejo.url, undefined));
      let cleanup = await boot(fixture);
      await cleanup?.();
      assert.ok(
        logged.every((line) => !line.includes("pagerduty")),
        logged.join("\n"),
      );

      // A token that cannot serve: the named line, source off.
      fixture = fakeContext([], optionsWith(forgejo.url, { services: [] }));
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
          services: [],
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

      // Every entry unusable: the no-watchable-services line, source off.
      fixture = fakeContext(
        [],
        optionsWith(forgejo.url, {
          token: PD_TOKEN,
          services: [
            { service: "", wake: "ses-1" },
            { service: "PIJ90N7", wake: "" },
          ],
        }),
      );
      cleanup = await boot(fixture);
      await cleanup?.();
      assert.ok(
        logged.some((line) =>
          line.includes("a pagerduty services entry is dropped"),
        ),
        logged.join("\n"),
      );
      assert.ok(
        logged.some((line) =>
          line.includes(
            "the pagerduty source is off: no watchable services under options.watcher.pagerduty.services",
          ),
        ),
        logged.join("\n"),
      );
    });

    // A usable entry beside unusable ones runs; the duplicate is dropped.
    const state = pdState();
    state.incidents = [mkIncident({ id: "PT_SURVIVOR" })];
    const pd = await startPagerduty(state);
    try {
      const fixture = fakeContext([
        { id: "ses-1", metadata: {} },
        { id: "ses-2", metadata: {} },
      ]);
      fixture.ctx.options = optionsWith(forgejo.url, {
        token: PD_TOKEN,
        url: pd.url,
        services: [
          { service: "", wake: "ses-1" },
          { service: "PIJ90N7", wake: "ses-1" },
          { service: "PIJ90N7", wake: "ses-2" },
        ],
      });
      await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
        const cleanup = await boot(fixture);
        try {
          await waitFor(() => fixture.mails.length === 1);
          assert.equal(fixture.mails[0].sessionID, "ses-1");
          assert.ok(fixture.mails[0].text.includes("incident PT_SURVIVOR"));
          assert.ok(
            logged.some((line) =>
              line.includes(
                "the pagerduty service PIJ90N7 is watched twice; the later entry is dropped",
              ),
            ),
            logged.join("\n"),
          );
          assert.equal(pagerdutyRow(fixture, "ses-2", "PIJ90N7"), undefined);
        } finally {
          await cleanup?.();
        }
      });
    } finally {
      await pd.close();
    }
  } finally {
    console.error = original;
    await forgejo.close();
  }
});
