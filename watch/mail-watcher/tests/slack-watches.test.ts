// The slack watcher suite's scenarios, split from the
// slack-watcher suite (PRJ-582).

import test from "node:test";
import assert from "node:assert/strict";
import {
  CHANNEL_ID,
  SLACK_TOKEN,
  boot,
  envelope,
  fakeContext,
  historyCalls,
  optionsWith,
  settle,
  slackRow,
  slackState,
  stampedWatches,
  startForgejoFake,
  startSlack,
  tool,
  tsAt,
  waitFor,
  withEnv,
} from "./slack-suite.ts";
test("a message that arrives after the watch wakes its subscriber exactly once, with content, sender, and timestamp in the wake", async () => {
  const state = slackState();
  // The pre-registration history: a message posted an hour before the
  // watch comes into being. It must never wake, however often the pass
  // re-reads it.
  state.messages = [{ ts: tsAt(1), text: "the pre-watch history", user: "U1" }];
  state.users = { U1: "Ada Lovelace" };
  const slack = await startSlack(state);
  const forgejo = await startForgejoFake();
  try {
    const fixture = fakeContext([{ id: "ses-1", metadata: {} }]);
    fixture.ctx.options = optionsWith(forgejo.url, {
      token: SLACK_TOKEN,
      url: slack.url,
    });
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        // The register: the baseline read spends the pre-watch page.
        const reply = JSON.parse(
          (
            await tool(fixture, "watcher_register").execute(
              {
                kind: "slack-channel",
                repo: "slack",
                ref: CHANNEL_ID,
                note: "the lane",
              },
              { sessionID: "ses-1" },
            )
          ).content,
        );
        assert.equal(reply.ok, true);
        assert.equal(reply.existing, false);
        await waitFor(() => historyCalls(state).length > 0);
        await settle(40);
        assert.equal(fixture.mails.length, 0, "the backlog never wakes");

        // The watch row rides the registering session's stamp, the
        // channel's id as the ref, and the baseline spend as its
        // delivered markers.
        const row = slackRow(fixture, "ses-1")!;
        assert.equal(row.id, reply.id);
        assert.equal(row.session, "ses-1");
        assert.equal(row.repo, "slack");
        assert.equal(row.ref, CHANNEL_ID);
        assert.equal(row.note, "the lane");
        assert.deepEqual(row.delivered, { [tsAt(1)]: true });

        // Re-registering is idempotent per session.
        const again = JSON.parse(
          (
            await tool(fixture, "watcher_register").execute(
              { kind: "slack-channel", repo: "slack", ref: CHANNEL_ID },
              { sessionID: "ses-1" },
            )
          ).content,
        );
        assert.equal(again.existing, true);
        assert.equal(again.id, reply.id);

        // Every read rode the token in the header, in the api's scheme.
        assert.ok(state.auth.length > 0);
        assert.deepEqual(
          [...new Set(state.auth.filter(Boolean))],
          [`Bearer ${SLACK_TOKEN}`],
        );
        // The poll reads since the cursor: the baseline spend's newest
        // ts is the floor the wire carried.
        assert.ok(
          historyCalls(state).some(
            (call) => call.query.get("oldest") === tsAt(1),
          ),
          JSON.stringify(
            historyCalls(state).map((call) => call.query.toString()),
          ),
        );

        // The message arrives: content, sender, timestamp — once.
        state.messages.push({
          ts: tsAt(500),
          text: "the wake body\nsecond line",
          user: "U1",
        });
        await waitFor(() => fixture.mails.length === 1);
        const mail = fixture.mails[0];
        assert.equal(mail.sessionID, "ses-1");
        const text = envelope(mail.text);
        assert.ok(text.includes("Slack mail — channel message"), text);
        assert.ok(
          text.includes(
            `watch ${reply.id} — slack-channel ${CHANNEL_ID} on slack — the lane`,
          ),
          text,
        );
        assert.ok(
          text.includes(`message ${tsAt(500)} from Ada Lovelace`),
          text,
        );
        assert.ok(text.includes("  the wake body"), text);
        assert.ok(text.includes("  second line"), text);

        assert.deepEqual(slackRow(fixture, "ses-1")!.delivered, {
          [tsAt(1)]: true,
          [tsAt(500)]: true,
        });

        // Delivered once, ever: further passes re-send nothing, and the
        // message's edit (same ts) wakes nothing — the marker eats it.
        state.messages = state.messages.map((row) =>
          row.ts === tsAt(500) ? { ...row, text: "the edited body" } : row,
        );
        await settle(60);
        assert.equal(fixture.mails.length, 1);
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await slack.close();
    await forgejo.close();
  }
});
test("a register whose baseline read could not run leaves the backlog to the first pass, spent whole", async () => {
  const state = slackState();
  state.outage = true;
  state.messages = [{ ts: tsAt(1), text: "the pre-watch history" }];
  const slack = await startSlack(state);
  const forgejo = await startForgejoFake();
  try {
    const fixture = fakeContext([{ id: "ses-1", metadata: {} }]);
    fixture.ctx.options = optionsWith(forgejo.url, {
      token: SLACK_TOKEN,
      url: slack.url,
    });
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        // The register goes through; its baseline read cannot (the
        // outage), so the row is stamped baseline-pending.
        const reply = JSON.parse(
          (
            await tool(fixture, "watcher_register").execute(
              { kind: "slack-channel", repo: "slack", ref: CHANNEL_ID },
              { sessionID: "ses-1" },
            )
          ).content,
        );
        assert.equal(reply.ok, true);
        await waitFor(() => slackRow(fixture, "ses-1") !== undefined);
        assert.equal(slackRow(fixture, "ses-1")!.baseline, "pending");

        // The outage heals: the first pass spends the page — the
        // backlog never wakes — and the pending flag clears.
        state.outage = false;
        await waitFor(() => historyCalls(state).length > 0);
        await settle(40);
        assert.equal(fixture.mails.length, 0, "the backlog never wakes");
        const row = slackRow(fixture, "ses-1")!;
        assert.equal(row.baseline, undefined);
        assert.deepEqual(row.delivered, { [tsAt(1)]: true });

        // A message that arrives after the watch wakes normally.
        state.messages.push({ ts: tsAt(500), text: "the wake body" });
        await waitFor(() => fixture.mails.length === 1);
        assert.ok(
          envelope(fixture.mails[0].text).includes(`message ${tsAt(500)}`),
          fixture.mails[0].text,
        );
        await settle(60);
        assert.equal(fixture.mails.length, 1);
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await slack.close();
    await forgejo.close();
  }
});
test("a message posted while the register's baseline read was failing wakes once when the read recovers; the backlog never does", async () => {
  const state = slackState();
  state.outage = true;
  state.messages = [{ ts: tsAt(1), text: "the pre-watch history" }];
  const slack = await startSlack(state);
  const forgejo = await startForgejoFake();
  try {
    const fixture = fakeContext([{ id: "ses-1", metadata: {} }]);
    fixture.ctx.options = optionsWith(forgejo.url, {
      token: SLACK_TOKEN,
      url: slack.url,
    });
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        const before = Date.now();
        const reply = JSON.parse(
          (
            await tool(fixture, "watcher_register").execute(
              { kind: "slack-channel", repo: "slack", ref: CHANNEL_ID },
              { sessionID: "ses-1" },
            )
          ).content,
        );
        assert.equal(reply.ok, true);
        await waitFor(() => slackRow(fixture, "ses-1") !== undefined);
        const pending = slackRow(fixture, "ses-1")!;
        assert.equal(pending.baseline, "pending");
        assert.ok(
          typeof pending.baselineAt === "number" &&
            pending.baselineAt >= before &&
            pending.baselineAt <= Date.now(),
          `baselineAt ${pending.baselineAt}`,
        );

        // A message lands during the outage, after the register.
        const during = tsAt(3600 + 30);
        state.messages.push({ ts: during, text: "posted during the outage" });
        await settle(10);
        assert.equal(fixture.mails.length, 0);

        state.outage = false;
        await waitFor(() => fixture.mails.length === 1);
        assert.ok(
          envelope(fixture.mails[0].text).includes(`message ${during}`),
          fixture.mails[0].text,
        );
        assert.ok(
          fixture.mails[0].text.includes("posted during the outage"),
          fixture.mails[0].text,
        );
        const row = slackRow(fixture, "ses-1")!;
        assert.equal(row.baseline, undefined);
        assert.equal(row.baselineAt, undefined);
        assert.deepEqual(row.delivered, {
          [tsAt(1)]: true,
          [during]: true,
        });
        await settle(60);
        assert.equal(fixture.mails.length, 1);
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await slack.close();
    await forgejo.close();
  }
});
test("a pending row stamped without a register time holds: nothing spends, nothing wakes, the remedy is said once", async () => {
  const state = slackState();
  state.messages = [
    { ts: tsAt(1), text: "older backlog" },
    { ts: tsAt(3600 + 30), text: "newer than now" },
  ];
  const slack = await startSlack(state);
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
                id: "w-legacy1",
                session: "ses-1",
                kind: "slack-channel",
                repo: "slack",
                ref: CHANNEL_ID,
                baseline: "pending",
                delivered: {},
              },
            ],
          },
        },
      },
    ]);
    fixture.ctx.options = optionsWith(forgejo.url, {
      token: SLACK_TOKEN,
      url: slack.url,
    });
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        await waitFor(() =>
          logged.some(
            (line) =>
              line.includes("w-legacy1") &&
              line.includes("neither spends nor wakes"),
          ),
        );
        await settle(60);
        const row = slackRow(fixture, "ses-1")!;
        assert.equal(row.baseline, "pending", "the hold keeps the flag");
        assert.deepEqual(row.delivered, {}, "the hold spends nothing");
        assert.equal(fixture.mails.length, 0, "the hold wakes nobody");
        assert.equal(
          logged.filter(
            (line) =>
              line.includes("w-legacy1") &&
              line.includes("neither spends nor wakes"),
          ).length,
          1,
          "the remedy is said once, not once per pass",
        );
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    console.error = original;
    await slack.close();
    await forgejo.close();
  }
});
test("a restart between a failed baseline read and its recovery keeps the register time: the later post wakes once", async () => {
  const state = slackState();
  state.outage = true;
  state.messages = [{ ts: tsAt(1), text: "the pre-watch history" }];
  const slack = await startSlack(state);
  const forgejo = await startForgejoFake();
  try {
    const first = fakeContext([{ id: "ses-1", metadata: {} }]);
    first.ctx.options = optionsWith(forgejo.url, {
      token: SLACK_TOKEN,
      url: slack.url,
    });
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(first);
      try {
        const reply = JSON.parse(
          (
            await tool(first, "watcher_register").execute(
              { kind: "slack-channel", repo: "slack", ref: CHANNEL_ID },
              { sessionID: "ses-1" },
            )
          ).content,
        );
        assert.equal(reply.ok, true);
        await waitFor(() => slackRow(first, "ses-1") !== undefined);
      } finally {
        await cleanup?.();
      }
    });
    const stamped = slackRow(first, "ses-1")!;
    assert.equal(stamped.baseline, "pending");
    assert.equal(typeof stamped.baselineAt, "number");

    const during = tsAt(3600 + 30);
    state.messages.push({ ts: during, text: "posted while down" });

    const second = fakeContext([
      {
        id: "ses-1",
        metadata: structuredClone(first.sessions.get("ses-1")!.metadata),
      },
    ]);
    second.ctx.options = optionsWith(forgejo.url, {
      token: SLACK_TOKEN,
      url: slack.url,
    });
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(second);
      try {
        state.outage = false;
        await waitFor(() => second.mails.length === 1);
        assert.ok(
          envelope(second.mails[0].text).includes(`message ${during}`),
          second.mails[0].text,
        );
        assert.deepEqual(slackRow(second, "ses-1")!.delivered, {
          [tsAt(1)]: true,
          [during]: true,
        });
        await settle(60);
        assert.equal(second.mails.length, 1);
      } finally {
        await cleanup?.();
      }
    });
    assert.equal(first.mails.length, 0);
  } finally {
    await slack.close();
    await forgejo.close();
  }
});
test("two sessions subscribed to one channel each wake exactly once per message", async () => {
  const state = slackState();
  state.messages = [{ ts: tsAt(1), text: "the pre-watch history" }];
  const slack = await startSlack(state);
  const forgejo = await startForgejoFake();
  try {
    const fixture = fakeContext([
      { id: "ses-1", metadata: {} },
      { id: "ses-2", metadata: {} },
    ]);
    fixture.ctx.options = optionsWith(forgejo.url, {
      token: SLACK_TOKEN,
      url: slack.url,
    });
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        for (const session of ["ses-1", "ses-2"]) {
          const reply = JSON.parse(
            (
              await tool(fixture, "watcher_register").execute(
                { kind: "slack-channel", repo: "slack", ref: CHANNEL_ID },
                { sessionID: session },
              )
            ).content,
          );
          assert.equal(reply.ok, true);
          assert.equal(reply.existing, false);
        }
        await waitFor(() => historyCalls(state).length > 0);
        await settle(40);
        assert.equal(fixture.mails.length, 0);
        assert.equal(stampedWatches(fixture, "ses-1").length, 1);
        assert.equal(stampedWatches(fixture, "ses-2").length, 1);

        // One message, two watches: each subscriber wakes exactly once.
        state.messages.push({
          ts: tsAt(500),
          text: "one message, two subscribers",
        });
        await waitFor(() => fixture.mails.length === 2);
        const sessions = fixture.mails.map((mail) => mail.sessionID).sort();
        assert.deepEqual(sessions, ["ses-1", "ses-2"]);
        assert.deepEqual(slackRow(fixture, "ses-1")!.delivered, {
          [tsAt(1)]: true,
          [tsAt(500)]: true,
        });
        assert.deepEqual(slackRow(fixture, "ses-2")!.delivered, {
          [tsAt(1)]: true,
          [tsAt(500)]: true,
        });
        await settle(60);
        assert.equal(fixture.mails.length, 2);
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await slack.close();
    await forgejo.close();
  }
});
test("subtype and hidden rows never wake, and a bot message wakes with its username", async () => {
  const state = slackState();
  const slack = await startSlack(state);
  const forgejo = await startForgejoFake();
  try {
    const fixture = fakeContext([{ id: "ses-1", metadata: {} }]);
    fixture.ctx.options = optionsWith(forgejo.url, {
      token: SLACK_TOKEN,
      url: slack.url,
    });
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        await tool(fixture, "watcher_register").execute(
          { kind: "slack-channel", repo: "slack", ref: CHANNEL_ID },
          { sessionID: "ses-1" },
        );
        await waitFor(() => historyCalls(state).length > 0);
        await settle(40);
        assert.equal(fixture.mails.length, 0);

        // A tombstone row, a hidden row, and one real message from a
        // bot (username carried, no user id): only the bot's message
        // wakes.
        state.messages.push(
          { ts: tsAt(500), subtype: "message_deleted", text: "gone" },
          { ts: tsAt(501), hidden: true, text: "hidden row" },
          {
            ts: tsAt(502),
            bot_id: "B1",
            username: "the bot",
            text: "beep",
          },
        );
        await waitFor(() => fixture.mails.length === 1);
        const text = envelope(fixture.mails[0].text);
        assert.ok(text.includes(`message ${tsAt(502)} from the bot`), text);
        assert.ok(text.includes("  beep"), text);
        assert.deepEqual(slackRow(fixture, "ses-1")!.delivered, {
          [tsAt(502)]: true,
        });
        await settle(60);
        assert.equal(fixture.mails.length, 1);
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await slack.close();
    await forgejo.close();
  }
});
test("a sender the directory cannot name rides the raw id, and the directory read is memoized per pass", async () => {
  const state = slackState();
  // U9 is deliberately absent from the directory: users.info answers
  // user_not_found and the wake falls back to the raw id.
  state.users = { U1: "Ada Lovelace" };
  const slack = await startSlack(state);
  const forgejo = await startForgejoFake();
  try {
    const fixture = fakeContext([{ id: "ses-1", metadata: {} }]);
    fixture.ctx.options = optionsWith(forgejo.url, {
      token: SLACK_TOKEN,
      url: slack.url,
    });
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        await tool(fixture, "watcher_register").execute(
          { kind: "slack-channel", repo: "slack", ref: CHANNEL_ID },
          { sessionID: "ses-1" },
        );
        await waitFor(() => historyCalls(state).length > 0);
        await settle(40);

        state.messages.push(
          { ts: tsAt(500), text: "from an unknown user", user: "U9" },
          { ts: tsAt(501), text: "from a known user", user: "U1" },
          { ts: tsAt(502), text: "another from the unknown user", user: "U9" },
        );
        await waitFor(() => fixture.mails.length === 3);
        const texts = fixture.mails.map((mail) => envelope(mail.text));
        assert.ok(
          texts.some((text) => text.includes(`message ${tsAt(500)} from U9`)),
          texts.join("\n---\n"),
        );
        assert.ok(
          texts.some((text) =>
            text.includes(`message ${tsAt(501)} from Ada Lovelace`),
          ),
          texts.join("\n---\n"),
        );
        assert.ok(
          texts.some((text) => text.includes(`message ${tsAt(502)} from U9`)),
          texts.join("\n---\n"),
        );
        // The failed lookup memoized: U9's directory read ran once for
        // its two messages.
        const userCalls = state.calls.filter(
          (call) =>
            call.path === "users.info" && call.query.get("user") === "U9",
        );
        assert.equal(userCalls.length, 1, String(userCalls.length));
        await settle(60);
        assert.equal(fixture.mails.length, 3);
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await slack.close();
    await forgejo.close();
  }
});
test("an api error or an outage keeps its pass, names the method, and leaks no credential", async () => {
  for (const flavor of ["api", "outage"] as const) {
    const state = slackState();
    if (flavor === "api") {
      state.apiError = "invalid_auth";
    } else {
      state.outage = true;
      state.echo = " (upstream hunter2)";
    }
    const slack = await startSlack(state);
    const forgejo = await startForgejoFake();
    const logged: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
    };
    try {
      const fixture = fakeContext([{ id: "ses-1", metadata: {} }]);
      fixture.ctx.options = optionsWith(forgejo.url, {
        token: SLACK_TOKEN,
        url: slack.url,
      });
      await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
        const cleanup = await boot(fixture);
        try {
          await tool(fixture, "watcher_register").execute(
            { kind: "slack-channel", repo: "slack", ref: CHANNEL_ID },
            { sessionID: "ses-1" },
          );
          await waitFor(() =>
            logged.some((line) =>
              line.includes(
                `the slack read for channel ${CHANNEL_ID} keeps its pass`,
              ),
            ),
          );
          await settle(30);
        } finally {
          await cleanup?.();
        }
      });
      const failure = logged.find((line) =>
        line.includes(
          `the slack read for channel ${CHANNEL_ID} keeps its pass`,
        ),
      )!;
      if (flavor === "api") {
        assert.ok(
          failure.includes(
            "GET /conversations.history → the api said invalid_auth",
          ),
          failure,
        );
      } else {
        assert.ok(
          failure.includes("GET /conversations.history → HTTP 500"),
          failure,
        );
      }
      for (const line of logged) {
        assert.ok(!line.includes(SLACK_TOKEN), line);
        assert.ok(!line.includes("hunter2"), line);
      }
      assert.equal(fixture.mails.length, 0);
    } finally {
      console.error = original;
      await slack.close();
      await forgejo.close();
    }
  }
});
test("a slack block without a token disables the slack source with its named line; the Forgejo source still stands", async () => {
  const state = slackState();
  const slack = await startSlack(state);
  const forgejo = await startForgejoFake();
  const logged: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  };
  try {
    const fixture = fakeContext([{ id: "ses-1", metadata: {} }]);
    fixture.ctx.options = optionsWith(forgejo.url, { url: slack.url });
    await withEnv(
      { WATCHER_POLL_SECONDS: "0.05", SLACK_TOKEN: undefined },
      async () => {
        const cleanup = await boot(fixture);
        try {
          assert.ok(
            logged.some((line) =>
              line.includes(
                "the slack source is off: no api token — set options.watcher.slack.token on the watcher's plugins entry, or SLACK_TOKEN in the host's environment",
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
          // The slack kind has no source standing: the register says so.
          await assert.rejects(
            tool(fixture, "watcher_register").execute(
              { kind: "slack-channel", repo: "slack", ref: CHANNEL_ID },
              { sessionID: "ses-1" },
            ),
            /kind must be one of run, pr, branch, pr-reviews, pr-ci, repo \(got "slack-channel"\)/,
          );
          await settle(60);
          // The slack source made no read and stamped no watch row.
          assert.equal(state.calls.length, 0);
          assert.equal(stampedWatches(fixture, "ses-1").length, 1);
        } finally {
          await cleanup?.();
        }
      },
    );
  } finally {
    console.error = original;
    await slack.close();
    await forgejo.close();
  }
});
