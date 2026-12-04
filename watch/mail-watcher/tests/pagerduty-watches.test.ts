// The pagerduty watcher suite's registration scenarios: every watch
// here is armed through the real watcher_register tool (DV-676), and
// the wakes land on the registering session's stamp and mail.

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

const registerPagerduty = async (
  fixture: ReturnType<typeof fakeContext>,
  sessionID: string,
  over: { ref?: string; note?: string } = {},
) => {
  const reply = JSON.parse(
    (
      await tool(fixture, "watcher_register").execute(
        {
          kind: "pagerduty",
          repo: "pagerduty",
          ref: over.ref ?? "PIJ90N7",
          ...(over.note !== undefined ? { note: over.note } : {}),
        },
        { sessionID },
      )
    ).content,
  );
  return reply;
};

test("register arms the service; a triggered incident wakes the registering session once, with the watch row on its stamp", async () => {
  const state = pdState();
  state.incidents = [mkIncident({})];
  const pd = await startPagerduty(state);
  const forgejo = await startForgejoFake();
  try {
    const fixture = fakeContext([{ id: "ses-director", metadata: {} }]);
    fixture.ctx.options = optionsWith(forgejo.url, {
      token: PD_TOKEN,
      url: pd.url,
    });
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        const reply = await registerPagerduty(fixture, "ses-director", {
          note: "the matrix stack",
        });
        assert.equal(reply.ok, true);
        assert.equal(reply.existing, false);
        assert.equal(
          reply.delivery,
          "watching pagerduty PIJ90N7 on pagerduty; the verdict rides mail",
        );
        await waitFor(() => fixture.mails.length === 1);
        const mail = fixture.mails[0];
        assert.equal(mail.sessionID, "ses-director");
        assert.ok(mail.text.startsWith("<system-reminder>"));
        assert.ok(mail.text.endsWith("</system-reminder>"));
        assert.ok(mail.text.includes("PagerDuty mail — incident"));
        assert.ok(
          mail.text.includes(
            `watch ${reply.id} — pagerduty PIJ90N7 — the matrix stack`,
          ),
        );
        assert.ok(mail.text.includes("incident PT4KHLK (#1234) — triggered"));
        assert.ok(mail.text.includes("title The server is on fire."));
        assert.ok(
          mail.text.includes("url https://example.invalid/incidents/PT4KHLK"),
        );
        assert.ok(mail.text.includes("triggered at 2026-11-19T00:00:00Z"));

        const row = pagerdutyRow(fixture, "ses-director", "PIJ90N7")!;
        assert.equal(row.id, reply.id);
        assert.equal(row.session, "ses-director");
        assert.equal(row.repo, "pagerduty");
        assert.equal(row.note, "the matrix stack");
        assert.deepEqual(row.delivered, { PT4KHLK: true });

        // The register confirmed the service with one probe read, and
        // every PagerDuty read rode the api key in the route's scheme.
        assert.ok(
          state.calls.some((call) => call.path === "/services/PIJ90N7"),
          state.calls.map((call) => call.path).join(","),
        );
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
test("an incident present at register wakes with the first pass; an acknowledged or resolved incident wakes nothing, and flipping to triggered wakes once", async () => {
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
    });
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        // The live fire is the director's business however old it is:
        // PT_OPEN already sits triggered at register and wakes with the
        // first pass. The acknowledged and resolved rows wake nothing.
        await registerPagerduty(fixture, "ses-1");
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
    });
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        await registerPagerduty(fixture, "ses-1");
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
test("two sessions arming the same service each get their own wake; a session's own re-register is idempotent", async () => {
  const state = pdState();
  state.incidents = [mkIncident({ id: "PT_PARALLEL" })];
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
    });
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        await registerPagerduty(fixture, "ses-1");
        await registerPagerduty(fixture, "ses-2");
        // The service is never claimed: both sessions own a watch, and
        // each wakes on its own stamp's claims.
        await waitFor(() => fixture.mails.length === 2);
        const mailFor = (sessionID: string) =>
          fixture.mails.find((mail) => mail.sessionID === sessionID)!.text;
        assert.ok(mailFor("ses-1").includes("incident PT_PARALLEL"));
        assert.ok(mailFor("ses-2").includes("incident PT_PARALLEL"));
        const row1 = pagerdutyRow(fixture, "ses-1", "PIJ90N7")!;
        const row2 = pagerdutyRow(fixture, "ses-2", "PIJ90N7")!;
        assert.notEqual(row1.id, row2.id);
        assert.deepEqual(row1.delivered, { PT_PARALLEL: true });
        assert.deepEqual(row2.delivered, { PT_PARALLEL: true });

        // A session re-registering its own watch is idempotent: no
        // second row, no second wake.
        const again = await registerPagerduty(fixture, "ses-1");
        assert.equal(again.existing, true);
        assert.equal(again.id, row1.id);
        assert.equal(stampedWatches(fixture, "ses-1").length, 1);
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
test("forget stops the wake", async () => {
  const state = pdState();
  state.incidents = [mkIncident({ id: "PT_FIRST" })];
  const pd = await startPagerduty(state);
  const forgejo = await startForgejoFake();
  try {
    const fixture = fakeContext([{ id: "ses-1", metadata: {} }]);
    fixture.ctx.options = optionsWith(forgejo.url, {
      token: PD_TOKEN,
      url: pd.url,
    });
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        const reply = await registerPagerduty(fixture, "ses-1");
        await waitFor(() => fixture.mails.length === 1);
        assert.ok(fixture.mails[0].text.includes("incident PT_FIRST"));

        await tool(fixture, "watcher_forget").execute(
          { id: reply.id },
          { sessionID: "ses-1" },
        );
        assert.deepEqual(stampedWatches(fixture, "ses-1"), []);
        // A later incident wakes nothing: the watch is gone.
        state.incidents.push(mkIncident({ id: "PT_AFTER", number: 2 }));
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
    });
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const first = await boot(fixture);
      try {
        await registerPagerduty(fixture, "ses-1");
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
test("the register probe refuses a service that is not there, named", async () => {
  const state = pdState();
  state.missing = ["PIJ90N7"];
  const pd = await startPagerduty(state);
  const forgejo = await startForgejoFake();
  try {
    const fixture = fakeContext([{ id: "ses-1", metadata: {} }]);
    fixture.ctx.options = optionsWith(forgejo.url, {
      token: PD_TOKEN,
      url: pd.url,
    });
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        await assert.rejects(
          registerPagerduty(fixture, "ses-1"),
          /no PagerDuty service "PIJ90N7" at the configured url \(HTTP 404\)/,
        );
        // Nothing was stamped, and no incidents read ran.
        assert.deepEqual(stampedWatches(fixture, "ses-1"), []);
        assert.equal(incidentCalls(state).length, 0);
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await pd.close();
    await forgejo.close();
  }
});
test("a probe that cannot run does not block arming; the first poll names the read", async () => {
  const state = pdState();
  state.outage = true;
  const pd = await startPagerduty(state);
  const forgejo = await startForgejoFake();
  try {
    const fixture = fakeContext([{ id: "ses-1", metadata: {} }]);
    fixture.ctx.options = optionsWith(forgejo.url, {
      token: PD_TOKEN,
      url: pd.url,
    });
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        // The outage read the probe could not run: the register
        // proceeds, the row stands.
        const reply = await registerPagerduty(fixture, "ses-1");
        assert.equal(reply.ok, true);
        assert.ok(pagerdutyRow(fixture, "ses-1", "PIJ90N7"));
        await settle(30);

        // The outage lifts, an incident arrives: the first healthy
        // poll wakes it.
        state.outage = false;
        state.incidents = [mkIncident({ id: "PT_AFTER_OUTAGE" })];
        await waitFor(() => fixture.mails.length === 1);
        assert.ok(fixture.mails[0].text.includes("incident PT_AFTER_OUTAGE"));
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await pd.close();
    await forgejo.close();
  }
});
test("zero registrations poll nothing, silently", async () => {
  const state = pdState();
  state.incidents = [mkIncident({})];
  const pd = await startPagerduty(state);
  const forgejo = await startForgejoFake();
  try {
    const fixture = fakeContext([{ id: "ses-1", metadata: {} }]);
    fixture.ctx.options = optionsWith(forgejo.url, {
      token: PD_TOKEN,
      url: pd.url,
    });
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        await settle(60);
        // The source stands, the service has incidents, and nothing
        // read it: no registration, no poll, no error.
        assert.equal(incidentCalls(state).length, 0);
        assert.equal(fixture.mails.length, 0);
        assert.deepEqual(stampedWatches(fixture, "ses-1"), []);
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await pd.close();
    await forgejo.close();
  }
});
test("an incident deleted between the page read and the detail read wakes wordless and marks once", async () => {
  const state = pdState();
  state.incidents = [mkIncident({ id: "PT_DOOMED" })];
  // The fake's deleted-between-reads knob: the page still serves the
  // id, the detail read 404s it — the deletion the live api would
  // answer between the two reads.
  state.goneFromDetail = ["PT_DOOMED"];
  const pd = await startPagerduty(state);
  const forgejo = await startForgejoFake();
  try {
    const fixture = fakeContext([{ id: "ses-1", metadata: {} }]);
    fixture.ctx.options = optionsWith(forgejo.url, {
      token: PD_TOKEN,
      url: pd.url,
    });
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        await registerPagerduty(fixture, "ses-1");
        // The wake lands, without the incident's words.
        await waitFor(() => fixture.mails.length === 1);
        const mail = fixture.mails[0];
        assert.ok(mail.text.includes("PagerDuty mail — incident"));
        assert.ok(mail.text.includes("incident PT_DOOMED — triggered"));
        assert.ok(!mail.text.includes("title"), mail.text);
        assert.ok(!mail.text.includes("triggered at"), mail.text);
        // Marked once: the marker carries its age, and no later pass
        // re-wakes the id the api will never serve again.
        const row = pagerdutyRow(fixture, "ses-1", "PIJ90N7")!;
        assert.deepEqual(row.delivered, { PT_DOOMED: true });
        assert.equal(typeof row.markedAt?.PT_DOOMED, "string");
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
test("the probe's not-found classification reads the status, not the ref", async () => {
  const state = pdState();
  // The ref embeds the classification's old grep: a message-matching
  // probe would read any failure — an outage included — as not-found.
  const service = "PIJ HTTP 404";
  state.missing = [service];
  const pd = await startPagerduty(state);
  const forgejo = await startForgejoFake();
  try {
    let fixture = fakeContext([{ id: "ses-1", metadata: {} }]);
    fixture.ctx.options = optionsWith(forgejo.url, {
      token: PD_TOKEN,
      url: pd.url,
    });
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      let cleanup = await boot(fixture);
      try {
        // The genuinely missing service is refused named.
        await assert.rejects(
          registerPagerduty(fixture, "ses-1", { ref: service }),
          /no PagerDuty service "PIJ HTTP 404" at the configured url \(HTTP 404\)/,
        );
        assert.deepEqual(stampedWatches(fixture, "ses-1"), []);
      } finally {
        await cleanup?.();
      }

      // The outage with the same ref is not a not-found: the probe
      // cannot run, and the register proceeds — arming is not blocked.
      state.outage = true;
      fixture = fakeContext([{ id: "ses-1", metadata: {} }]);
      fixture.ctx.options = optionsWith(forgejo.url, {
        token: PD_TOKEN,
        url: pd.url,
      });
      cleanup = await boot(fixture);
      try {
        const reply = await registerPagerduty(fixture, "ses-1", {
          ref: service,
        });
        assert.equal(reply.ok, true);
        assert.ok(pagerdutyRow(fixture, "ses-1", service));
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await pd.close();
    await forgejo.close();
  }
});
test("a gone session's watch stops polling", async () => {
  const state = pdState();
  state.incidents = [];
  const pd = await startPagerduty(state);
  const forgejo = await startForgejoFake();
  try {
    const fixture = fakeContext([{ id: "ses-1", metadata: {} }]);
    fixture.ctx.options = optionsWith(forgejo.url, {
      token: PD_TOKEN,
      url: pd.url,
    });
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        await registerPagerduty(fixture, "ses-1");
        await waitFor(() => incidentCalls(state).length > 0);
        // The session dies: the registry drops the watch and the pass
        // stops reading the service.
        await fixture.emit("session.deleted", { sessionID: "ses-1" });
        const reads = incidentCalls(state).length;
        state.incidents = [mkIncident({ id: "PT_ORPHAN" })];
        await settle(60);
        assert.equal(fixture.mails.length, 0);
        const after = incidentCalls(state).length;
        assert.ok(
          after <= reads + 1,
          `a deleted session's watch keeps reading: ${reads} → ${after}`,
        );
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await pd.close();
    await forgejo.close();
  }
});
