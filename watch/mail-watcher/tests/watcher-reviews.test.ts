// The watcher suite's reviews scenarios, split from the mail-watcher
// suite (PRJ-582).

import test from "node:test";
import assert from "node:assert/strict";
import {
  NAMED,
  boot,
  fakeContext,
  forgejoState,
  routeCount,
  settle,
  stampedWatches,
  startForgejo,
  tool,
  waitFor,
  withEnv,
} from "./watcher-suite.ts";
test("a pr-reviews watch wakes once per new review, the next pass re-delivers nothing, and a second review wakes again", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    const fixture = fakeContext(
      [{ id: "ses-1", metadata: {} }],
      NAMED(forgejo.url),
    );
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        const reply = JSON.parse(
          (
            await tool(fixture, "watcher_register").execute(
              { kind: "pr-reviews", repo: "acme/widgets", ref: "83" },
              { sessionID: "ses-1" },
            )
          ).content,
        );
        assert.equal(reply.ok, true);
        assert.equal(reply.existing, false);

        // A review arrives after the watch: it wakes, exactly once —
        // whoever wrote it, the registering session's own reviewer
        // identity included, because the agent asked to know.
        state.reviews.set("83", [
          {
            id: 163,
            reviewer: "zenigata",
            state: "REQUEST_CHANGES",
            url: "https://example.invalid/acme/widgets/pulls/83#issuecomment-15302",
          },
        ]);
        await waitFor(() => fixture.mails.length === 1);
        const mail = fixture.mails[0];
        assert.equal(mail.sessionID, "ses-1");
        assert.ok(mail.text.startsWith("<system-reminder>"));
        assert.ok(mail.text.endsWith("</system-reminder>"));
        assert.ok(mail.text.includes("Forgejo mail — watch review"));
        assert.ok(
          mail.text.includes(
            `watch ${reply.id} — pr-reviews 83 on acme/widgets`,
          ),
        );
        assert.ok(
          mail.text.includes(
            "review 163 by zenigata — REQUEST_CHANGES on acme/widgets#83",
          ),
        );
        assert.ok(
          mail.text.includes(
            "url https://example.invalid/acme/widgets/pulls/83#issuecomment-15302",
          ),
        );

        const row = stampedWatches(fixture, "ses-1").at(0)!;
        assert.deepEqual(row.delivered, { 163: true });
        assert.equal(row.claimedBy, undefined);

        // The poll budget rode as one read: the tool's largest page, and
        // never a page walk.
        assert.ok(routeCount(state, /\/pulls\/83\/reviews$/) >= 1);
        for (const read of state.calls.filter((call) =>
          call.path.endsWith("/pulls/83/reviews"),
        )) {
          assert.deepEqual(read.query, { limit: "50" });
        }

        // Delivered once, ever: further passes re-send nothing.
        await settle(60);
        assert.equal(fixture.mails.length, 1);

        // A second review — a new id, by the registering session's own
        // reviewer identity — wakes again, once.
        state.reviews.set("83", [
          {
            id: 163,
            reviewer: "zenigata",
            state: "REQUEST_CHANGES",
            url: "https://example.invalid/acme/widgets/pulls/83#issuecomment-15302",
          },
          {
            id: 165,
            reviewer: "example-user",
            state: "COMMENT",
          },
        ]);
        await waitFor(() => fixture.mails.length === 2);
        assert.ok(
          fixture.mails[1].text.includes(
            "review 165 by example-user — COMMENT on acme/widgets#83",
          ),
        );
        assert.ok(
          !fixture.mails[1].text.includes("url "),
          "no url is invented where the server gave none",
        );
        assert.deepEqual(stampedWatches(fixture, "ses-1").at(0)!.delivered, {
          163: true,
          165: true,
        });
        await settle(60);
        assert.equal(fixture.mails.length, 2, "no wake repeats");
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});
test("a PENDING review never wakes; submitting it later wakes its verdict", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    const fixture = fakeContext(
      [{ id: "ses-1", metadata: {} }],
      NAMED(forgejo.url),
    );
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        await tool(fixture, "watcher_register").execute(
          { kind: "pr-reviews", repo: "acme/widgets", ref: "83" },
          { sessionID: "ses-1" },
        );
        await waitFor(() => routeCount(state, /\/pulls\/83\/reviews$/) > 0);
        await settle(30);
        assert.equal(
          fixture.mails.length,
          0,
          "an empty pull request says nothing",
        );

        // A draft and a verdict ride the same page: the draft (PENDING)
        // never wakes, the verdict does.
        state.reviews.set("83", [
          { id: 180, reviewer: "zenigata", state: "PENDING" },
          { id: 181, reviewer: "zenigata", state: "APPROVED" },
        ]);
        await waitFor(() => fixture.mails.length === 1);
        assert.ok(
          fixture.mails[0].text.includes(
            "review 181 by zenigata — APPROVED on acme/widgets#83",
          ),
        );
        assert.ok(
          !fixture.mails[0].text.includes("review 180"),
          "the draft is not named in any mail",
        );
        assert.deepEqual(stampedWatches(fixture, "ses-1").at(0)!.delivered, {
          181: true,
        });
        await settle(60);
        assert.equal(fixture.mails.length, 1);

        // Submitting the draft flips its state; the id was never spent,
        // so the verdict wakes.
        state.reviews.set("83", [
          { id: 180, reviewer: "zenigata", state: "APPROVED" },
          { id: 181, reviewer: "zenigata", state: "APPROVED" },
        ]);
        await waitFor(() => fixture.mails.length === 2);
        assert.ok(
          fixture.mails[1].text.includes(
            "review 180 by zenigata — APPROVED on acme/widgets#83",
          ),
        );
        assert.deepEqual(stampedWatches(fixture, "ses-1").at(0)!.delivered, {
          180: true,
          181: true,
        });
        await settle(60);
        assert.equal(fixture.mails.length, 2, "no wake repeats");
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});
test("register spends the backlog: a PR already carrying reviews wakes nobody until a new id arrives", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    state.reviews.set("83", [
      {
        id: 163,
        reviewer: "zenigata",
        state: "REQUEST_CHANGES",
        url: "https://example.invalid/acme/widgets/pulls/83#issuecomment-15302",
      },
      { id: 165, reviewer: "example-user", state: "COMMENT" },
    ]);
    const fixture = fakeContext(
      [{ id: "ses-1", metadata: {} }],
      NAMED(forgejo.url),
    );
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        await tool(fixture, "watcher_register").execute(
          { kind: "pr-reviews", repo: "acme/widgets", ref: "83" },
          { sessionID: "ses-1" },
        );
        // The register path's own baseline read: one read, the tool's
        // largest page, and the page's ids ride the watch's stamp as
        // spent markers at creation.
        const reads = state.calls.filter((call) =>
          call.path.endsWith("/pulls/83/reviews"),
        );
        assert.equal(reads.length, 1);
        assert.deepEqual(reads[0].query, { limit: "50" });
        const row = stampedWatches(fixture, "ses-1").at(0)!;
        assert.deepEqual(row.delivered, { 163: true, 165: true });
        assert.equal(row.baseline, undefined);
        assert.equal(fixture.mails.length, 0);

        // The poll passes read the same page and wake nobody: both ids
        // are idempotent-spent.
        await settle(60);
        assert.equal(fixture.mails.length, 0, "the backlog never wakes");
        assert.equal(stampedWatches(fixture, "ses-1").length, 1);

        // A review that arrives after the register wakes once.
        state.reviews.set("83", [
          {
            id: 163,
            reviewer: "zenigata",
            state: "REQUEST_CHANGES",
            url: "https://example.invalid/acme/widgets/pulls/83#issuecomment-15302",
          },
          { id: 165, reviewer: "example-user", state: "COMMENT" },
          { id: 171, reviewer: "zenigata", state: "APPROVED" },
        ]);
        await waitFor(() => fixture.mails.length === 1);
        assert.ok(
          fixture.mails[0].text.includes(
            "review 171 by zenigata — APPROVED on acme/widgets#83",
          ),
        );
        assert.deepEqual(stampedWatches(fixture, "ses-1").at(0)!.delivered, {
          163: true,
          165: true,
          171: true,
        });
        await settle(60);
        assert.equal(fixture.mails.length, 1);
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});
test("a register whose baseline read cannot run stamps baseline-pending; the first pass spends the page and wakes nobody", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    state.reviews.set("83", [
      { id: 163, reviewer: "zenigata", state: "REQUEST_CHANGES" },
      { id: 165, reviewer: "example-user", state: "COMMENT" },
    ]);
    const fixture = fakeContext(
      [{ id: "ses-1", metadata: {} }],
      NAMED(forgejo.url),
    );
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        // Forgejo is down at register: the baseline read fails, and
        // the watch still stands — stamped baseline-pending.
        state.outage = true;
        await tool(fixture, "watcher_register").execute(
          { kind: "pr-reviews", repo: "acme/widgets", ref: "83" },
          { sessionID: "ses-1" },
        );
        const row = stampedWatches(fixture, "ses-1").at(0)!;
        assert.equal(row.baseline, "pending");
        assert.deepEqual(row.delivered, {});

        // Recovery: the first pass takes the baseline instead — the page
        // as it stands is the backlog, spent whole, waking nobody.
        state.outage = false;
        await waitFor(() => {
          const current = stampedWatches(fixture, "ses-1").at(0)!;
          return current.baseline === undefined;
        });
        assert.deepEqual(stampedWatches(fixture, "ses-1").at(0)!.delivered, {
          163: true,
          165: true,
        });
        assert.equal(fixture.mails.length, 0, "the backlog never wakes");
        await settle(60);
        assert.equal(fixture.mails.length, 0);

        // A review that arrives after the register wakes once.
        state.reviews.set("83", [
          { id: 163, reviewer: "zenigata", state: "REQUEST_CHANGES" },
          { id: 165, reviewer: "example-user", state: "COMMENT" },
          { id: 171, reviewer: "zenigata", state: "APPROVED" },
        ]);
        await waitFor(() => fixture.mails.length === 1);
        assert.ok(
          fixture.mails[0].text.includes(
            "review 171 by zenigata — APPROVED on acme/widgets#83",
          ),
        );
        await settle(60);
        assert.equal(fixture.mails.length, 1);
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});
test("a review submitted while the register's baseline read was failing wakes once when Forgejo recovers; the backlog never does", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    const before = new Date(Date.now() - 60_000).toISOString();
    state.reviews.set("83", [
      {
        id: 163,
        reviewer: "zenigata",
        state: "REQUEST_CHANGES",
        submittedAt: before,
      },
      { id: 165, reviewer: "example-user", state: "COMMENT" },
    ]);
    const fixture = fakeContext(
      [{ id: "ses-1", metadata: {} }],
      NAMED(forgejo.url),
    );
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        state.outage = true;
        await tool(fixture, "watcher_register").execute(
          { kind: "pr-reviews", repo: "acme/widgets", ref: "83" },
          { sessionID: "ses-1" },
        );
        const row = stampedWatches(fixture, "ses-1").at(0)!;
        assert.equal(row.baseline, "pending");
        assert.equal(typeof row.baselineAt, "number");

        // A review lands during the outage, after the register.
        state.reviews.get("83")!.push({
          id: 171,
          reviewer: "zenigata",
          state: "APPROVED",
          submittedAt: new Date(Date.now() + 1000).toISOString(),
        });
        await settle(10);
        assert.equal(fixture.mails.length, 0);

        state.outage = false;
        await waitFor(() => fixture.mails.length === 1);
        assert.ok(
          fixture.mails[0].text.includes(
            "review 171 by zenigata — APPROVED on acme/widgets#83",
          ),
          fixture.mails[0].text,
        );
        await settle(60);
        assert.equal(fixture.mails.length, 1, "the backlog never wakes");
        const current = stampedWatches(fixture, "ses-1").at(0)!;
        assert.equal(current.baseline, undefined);
        assert.equal(current.baselineAt, undefined);
        assert.deepEqual(current.delivered, {
          163: true,
          165: true,
          171: true,
        });
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});
test("a pr-reviews pending row stamped without a register time holds: nothing spends, nothing wakes, the remedy is said once", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  const logged: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  };
  try {
    state.reviews.set("83", [
      { id: 163, reviewer: "zenigata", state: "REQUEST_CHANGES" },
      {
        id: 171,
        reviewer: "zenigata",
        state: "APPROVED",
        submittedAt: new Date(Date.now() + 60_000).toISOString(),
      },
    ]);
    const fixture = fakeContext(
      [
        {
          id: "ses-1",
          metadata: {
            chancery: {
              watches: [
                {
                  id: "w-legacy1",
                  session: "ses-1",
                  kind: "pr-reviews",
                  repo: "acme/widgets",
                  ref: "83",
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
        const row = stampedWatches(fixture, "ses-1").at(0)!;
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
        assert.equal(
          state.calls.filter((call) => call.path.includes("/pulls/83")).length,
          0,
          "a held watch makes no reads on its pull request",
        );
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    console.error = original;
    await forgejo.close();
  }
});
test("the pr-reviews kind validates at register and is idempotent per session; another session owns its own watch", async () => {
  const forgejo = await startForgejo(forgejoState());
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
              { kind: "pr-reviews", repo: "acme/widgets", ref: "83" },
              { sessionID: "ses-1" },
            )
          ).content,
        );
        assert.equal(first.ok, true);
        assert.equal(first.existing, false);

        // Idempotent per session, like the existing kinds.
        const again = JSON.parse(
          (
            await register.execute(
              { kind: "pr-reviews", repo: "acme/widgets", ref: "83" },
              { sessionID: "ses-1" },
            )
          ).content,
        );
        assert.equal(again.existing, true);
        assert.equal(again.id, first.id);
        assert.equal(
          again.delivery,
          "already watching (this session owns the watch)",
        );
        assert.equal(stampedWatches(fixture, "ses-1").length, 1);

        // A review watch is not claimed across sessions: the second
        // session's register mints its own watch, stamped on its own
        // session, so both wake.
        const other = JSON.parse(
          (
            await register.execute(
              { kind: "pr-reviews", repo: "acme/widgets", ref: "83" },
              { sessionID: "ses-2" },
            )
          ).content,
        );
        assert.equal(other.ok, true);
        assert.equal(other.existing, false);
        assert.notEqual(other.id, first.id);
        assert.equal(stampedWatches(fixture, "ses-2").length, 1);

        await assert.rejects(
          register.execute(
            { kind: "pr-review", repo: "acme/widgets", ref: "83" },
            { sessionID: "ses-1" },
          ),
          /kind must be one of run, pr, branch, pr-reviews, pr-ci/,
        );
        await assert.rejects(
          register.execute(
            { kind: "pr-reviews", repo: "acme/widgets", ref: "eighty-three" },
            { sessionID: "ses-1" },
          ),
          /numeric pr-reviews index/,
        );
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});
test("a Forgejo outage waits on a pr-reviews watch too; the next pass still delivers", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    const fixture = fakeContext(
      [{ id: "ses-1", metadata: {} }],
      NAMED(forgejo.url),
    );
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        await tool(fixture, "watcher_register").execute(
          { kind: "pr-reviews", repo: "acme/widgets", ref: "83" },
          { sessionID: "ses-1" },
        );
        // The outage begins mid-life: the passes now skip and say, and
        // nothing delivers until the server recovers.
        state.outage = true;
        state.reviews.set("83", [
          { id: 163, reviewer: "zenigata", state: "APPROVED" },
        ]);
        await settle(60);
        assert.equal(fixture.mails.length, 0, "an outage delivers nothing");

        state.outage = false;
        await waitFor(() => fixture.mails.length === 1);
        assert.ok(
          fixture.mails[0].text.includes(
            "review 163 by zenigata — APPROVED on acme/widgets#83",
          ),
        );
        await settle(40);
        assert.equal(fixture.mails.length, 1);
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});
test("reviews on an unregistered pull request wake nobody", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    // Reviews sit on PR 44, which nobody watches; PR 43 carries none.
    state.reviews.set("44", [
      { id: 170, reviewer: "zenigata", state: "REQUEST_CHANGES" },
    ]);
    const fixture = fakeContext(
      [{ id: "ses-1", metadata: {} }],
      NAMED(forgejo.url),
    );
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        await tool(fixture, "watcher_register").execute(
          { kind: "pr-reviews", repo: "acme/widgets", ref: "43" },
          { sessionID: "ses-1" },
        );
        await settle(60);
        assert.equal(fixture.mails.length, 0);
        assert.ok(
          !state.calls.some((call) => call.path.endsWith("/pulls/44/reviews")),
          "the watcher read only the registered pull request",
        );

        // A review on the registered pull request wakes.
        state.reviews.set("43", [
          { id: 171, reviewer: "example-user", state: "COMMENT" },
        ]);
        await waitFor(() => fixture.mails.length === 1);
        assert.ok(
          fixture.mails[0].text.includes(
            "review 171 by example-user — COMMENT on acme/widgets#43",
          ),
        );

        // More reviews on the unregistered pull request stay silent.
        state.reviews.set("44", [
          { id: 170, reviewer: "zenigata", state: "REQUEST_CHANGES" },
          { id: 172, reviewer: "zenigata", state: "COMMENT" },
        ]);
        await settle(40);
        assert.equal(fixture.mails.length, 1);
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});
