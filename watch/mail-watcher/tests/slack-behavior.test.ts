// The slack watcher suite's scenarios, split from the
// slack-watcher suite (PRJ-582).

import test from "node:test";
import assert from "node:assert/strict";
import {
  CHANNEL_ID,
  SLACK_TOKEN,
  SlackSource,
  boot,
  classifyMessages,
  envelope,
  fakeContext,
  floorOf,
  historyCalls,
  optionsWith,
  parseHistoryPage,
  readConfig,
  settle,
  slackClient,
  slackRow,
  slackState,
  startForgejoFake,
  startSlack,
  tool,
  tsAt,
  tsValue,
  waitFor,
  withEnv,
} from "./slack-suite.ts";
test("readConfig: an absent block is silent, a present one carries token and url, an unusable one names its line", async () => {
  const logged: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  };
  try {
    // No block at all: the source is opt-in, and the absence is silent.
    assert.equal(readConfig({}), null);
    assert.equal(readConfig(undefined), null);
    assert.deepEqual(logged, []);

    // The block's token wins; the url defaults to the public api base.
    // Cleared environment: a host carrying SLACK_API_URL must not read
    // as the default's answer.
    await withEnv({ SLACK_API_URL: undefined }, async () => {
      assert.deepEqual(readConfig({ slack: { token: SLACK_TOKEN } }), {
        token: SLACK_TOKEN,
        url: "https://slack.com/api",
      });
    });

    await withEnv(
      { SLACK_TOKEN: "env-token", SLACK_API_URL: "http://127.0.0.1:9/api" },
      async () => {
        // The env fallbacks ride under an empty block and a bare token.
        assert.deepEqual(readConfig({ slack: {} }), {
          token: "env-token",
          url: "http://127.0.0.1:9/api",
        });
        // The block's own keys win per key.
        assert.deepEqual(
          readConfig({
            slack: { token: SLACK_TOKEN, url: "http://127.0.0.1:8/api" },
          }),
          { token: SLACK_TOKEN, url: "http://127.0.0.1:8/api" },
        );
        // No token anywhere: the named line, the source off.
        await withEnv({ SLACK_TOKEN: undefined }, async () => {
          assert.equal(readConfig({ slack: {} }), null);
          assert.ok(
            logged.some((line) =>
              line.includes(
                "the slack source is off: no api token — set options.watcher.slack.token on the watcher's plugins entry, or SLACK_TOKEN in the host's environment",
              ),
            ),
            logged.join("\n"),
          );
        });
      },
    );

    // An unusable url: not http(s), or carrying a query — each its line.
    assert.equal(
      readConfig({ slack: { token: SLACK_TOKEN, url: "ftp://x/api" } }),
      null,
    );
    assert.ok(
      logged.some((line) =>
        line.includes("url must be the Slack api's http(s) base"),
      ),
      logged.join("\n"),
    );
    assert.equal(
      readConfig({
        slack: { token: SLACK_TOKEN, url: "https://slack.com/api?x=1" },
      }),
      null,
    );
    assert.ok(
      logged.some((line) => line.includes("without a query or a fragment")),
      logged.join("\n"),
    );
  } finally {
    console.error = original;
  }
});
test("a burst wider than the page wakes what it served and says the tail's loss on its line", async () => {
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
    fixture.ctx.options = optionsWith(forgejo.url, {
      token: SLACK_TOKEN,
      url: slack.url,
    });
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        // The channel is empty at register: the baseline spends nothing.
        await tool(fixture, "watcher_register").execute(
          { kind: "slack-channel", repo: "slack", ref: CHANNEL_ID },
          { sessionID: "ses-1" },
        );
        await settle(40);
        assert.equal(fixture.mails.length, 0);

        // A burst wider than the 200-row page: the newest 200 wake —
        // once each — and the five oldest are the tail the page left
        // unserved.
        for (let n = 1; n <= 205; n += 1) {
          state.messages.push({ ts: tsAt(n), text: `burst ${n}` });
        }
        await waitFor(() => {
          // The probe drives the passes itself: a wake while a pass is
          // polling flags an immediate re-arm at its end, so the page's
          // passes run back-to-back instead of waiting on the poll
          // timer's own pacing. The budget is a tick count, so it has
          // to outlast the pass under a loaded runner; nothing the
          // test asserts changes.
          fixture.kernel?.wake();
          return fixture.mails.length === 200;
        }, 20000);
        const row = slackRow(fixture, "ses-1")!;
        assert.equal(Object.keys(row.delivered ?? {}).length, 200);
        // The trade, said on its line — once, not once per pass.
        const why =
          "the history page came back full (200 messages) and claims more";
        assert.ok(
          logged.some((line) => line.includes(why)),
          logged.join("\n"),
        );
        await settle(80);
        assert.equal(fixture.mails.length, 200);
        const said = logged.filter((line) => line.includes(why));
        assert.equal(said.length, 1, logged.join("\n"));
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
test("the slack client holds a 429's Retry-After, retries the read, and throws when the retry is refused too", async () => {
  const state = slackState();
  state.messages = [{ ts: tsAt(1), text: "the body", user: "U1" }];
  const slack = await startSlack(state);
  try {
    const client = slackClient({ token: SLACK_TOKEN, url: slack.url });

    // One refused read, then the api serves: the client holds the named
    // second — not the fallback — and the retry carries the page.
    state.rateLimit = 1;
    state.rateLimitReads = 1;
    const started = Date.now();
    const answer = (await client.get("conversations.history", {
      channel: CHANNEL_ID,
      limit: 20,
    })) as { messages: Array<{ ts: string }> };
    const held = Date.now() - started;
    assert.ok(held >= 900, `the retry waited the named second (${held}ms)`);
    assert.ok(
      held < 10_000,
      `the hold named the header's second, not a fallback (${held}ms)`,
    );
    assert.deepEqual(
      answer.messages.map((row) => row.ts),
      [tsAt(1)],
    );

    // A retry the api refuses too: the second 429 throws, and the
    // callers' discipline holds — a poll read's pass skips, a prepare
    // read leaves its marker unspent.
    state.rateLimitReads = 2;
    await assert.rejects(
      client.get("conversations.history", { channel: CHANNEL_ID, limit: 20 }),
      /GET \/conversations\.history → HTTP 429/,
    );
  } finally {
    await slack.close();
  }
});
test("a prepare read that never arrives keeps the marker unspent; the message re-reads on the next pass and the body lands", async () => {
  const state = slackState();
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
        const reply = JSON.parse(
          (
            await tool(fixture, "watcher_register").execute(
              { kind: "slack-channel", repo: "slack", ref: CHANNEL_ID },
              { sessionID: "ses-1" },
            )
          ).content,
        );
        assert.equal(reply.ok, true);
        await waitFor(() => historyCalls(state).length > 0);
        await settle(40);
        assert.equal(fixture.mails.length, 0);

        // The message arrives; its pass's poll read lands (the window
        // is set two reads out) and the prepare read falls into it and
        // throws. The kernel's per-watch catch keeps the marker
        // unspent: no mail renders, and the loss line is never said for
        // a body a retry could still fetch.
        state.messages.push({
          ts: tsAt(500),
          text: "the late body",
          user: "U1",
        });
        state.failReadsAfter = state.calls.length + 2;
        await waitFor(() =>
          historyCalls(state).some((call) => call.query.get("limit") === "20"),
        );
        await settle(40);
        assert.equal(
          fixture.mails.length,
          0,
          "no mail renders off a failed read",
        );
        assert.equal(
          slackRow(fixture, "ses-1")!.delivered?.[tsAt(500)],
          undefined,
          "the marker stays unspent",
        );

        // The window closes: the next pass re-reads the message — the
        // poll's floor never moved — and the body arrives, once, with
        // no loss line anywhere in the mail.
        state.failReadsAfter = undefined;
        await waitFor(() => fixture.mails.length === 1, 2000);
        const text = envelope(fixture.mails[0].text);
        assert.ok(text.includes("  the late body"), text);
        assert.ok(!text.includes("could not be fetched"), text);
        assert.deepEqual(slackRow(fixture, "ses-1")!.delivered, {
          [tsAt(1)]: true,
          [tsAt(500)]: true,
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
test("an empty message renders no body section and no loss line; null stays the unreadable's answer", async () => {
  const state = slackState();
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
        const reply = JSON.parse(
          (
            await tool(fixture, "watcher_register").execute(
              { kind: "slack-channel", repo: "slack", ref: CHANNEL_ID },
              { sessionID: "ses-1" },
            )
          ).content,
        );
        assert.equal(reply.ok, true);
        await waitFor(() => historyCalls(state).length > 0);
        await settle(40);
        assert.equal(fixture.mails.length, 0);

        // A file share without a caption parses with no text field:
        // Slack served the message fine — the wake renders no body
        // section and never the loss line, and the marker spends (the
        // message is not unreadable; it is empty).
        state.messages.push({ ts: tsAt(500), user: "U1" });
        await waitFor(() => fixture.mails.length === 1, 2000);
        const text = envelope(fixture.mails[0].text);
        assert.ok(
          text.includes(`message ${tsAt(500)} from Ada Lovelace`),
          text,
        );
        assert.ok(!text.includes("could not be fetched"), text);
        assert.ok(!text.includes("\n  "), text);
        assert.deepEqual(slackRow(fixture, "ses-1")!.delivered, {
          [tsAt(1)]: true,
          [tsAt(500)]: true,
        });
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await slack.close();
    await forgejo.close();
  }
});
test("the boundary and the cursor math, composed directly: parseHistoryPage, classifyMessages, floorOf, tsValue", () => {
  // tsValue: the numeric side only; junk and zero are not messages.
  assert.equal(tsValue("1411764713.000001"), 1411764713.000001);
  assert.equal(tsValue("junk"), null);
  assert.equal(tsValue("0"), null);

  // parseHistoryPage: the rows the boundary can name survive; subtype,
  // hidden, and unnameable rows are dropped and counted.
  const page = parseHistoryPage({
    ok: true,
    has_more: true,
    messages: [
      { type: "message", ts: tsAt(3), text: "kept" },
      { type: "message", ts: tsAt(2), subtype: "message_deleted" },
      { type: "message", ts: tsAt(4), hidden: true },
      { type: "message", text: "no ts" },
      "not a record",
    ],
  });
  assert.deepEqual(page && page.rows.map((row) => row.ts), [tsAt(3)]);
  assert.equal(page && page.served, 5);
  assert.equal(page && page.dropped, 4);
  assert.equal(page && page.more, true);
  // A shape that drifts parses to null — the pass is skipped.
  assert.equal(parseHistoryPage({ ok: true }), null);
  assert.equal(parseHistoryPage("not an answer"), null);

  // floorOf: the newest spent ts; junk keys ignored; empty is -Infinity.
  assert.equal(floorOf({}), Number.NEGATIVE_INFINITY);
  assert.equal(
    floorOf({ [tsAt(1)]: true, [tsAt(5)]: true, toString: true }),
    tsValue(tsAt(5)),
  );

  // classifyMessages: the floor's re-check and the markers' — the wire
  // filter is never leaned on alone.
  const rows: any[] = [
    { ts: tsAt(1), tsMs: tsValue(tsAt(1))! },
    { ts: tsAt(5), tsMs: tsValue(tsAt(5))! },
    { ts: tsAt(9), tsMs: tsValue(tsAt(9))! },
  ];
  const delivered = { [tsAt(5)]: true };
  assert.deepEqual(
    classifyMessages(rows, tsValue(tsAt(1))!, delivered).map((row) => row.ts),
    [tsAt(9)],
  );
  // The floor at zero with empty markers: everything above wakes.
  assert.deepEqual(
    classifyMessages(rows, 0, {}).map((row) => row.ts),
    [tsAt(1), tsAt(5), tsAt(9)],
  );
});
test("ready(): the kernel's gate answers honestly when the config would not serve", async () => {
  const source = new SlackSource({
    reads: {
      historyOf: async () => ({}),
      usersInfo: async () => ({}),
    },
    debug: () => {},
  });
  const off = source.ready({});
  assert.deepEqual(off, {
    ok: false,
    reason:
      "its config block is absent or unusable (its own line above said which)",
  });
  // Cleared environment: the default-url claim is tested against a host
  // environment that carries no SLACK_API_URL.
  await withEnv({ SLACK_API_URL: undefined }, async () => {
    const on = source.ready({ slack: { token: SLACK_TOKEN } });
    assert.equal(on.ok, true);
    assert.deepEqual(on.ok && on.config, {
      token: SLACK_TOKEN,
      url: "https://slack.com/api",
    });
  });
});
