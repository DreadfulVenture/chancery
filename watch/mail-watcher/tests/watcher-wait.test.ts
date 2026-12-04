// The watcher suite's wait scenarios (PRJ-403): the batched
// wait-for-pending-review tool through the split's real chain — the
// watcher_wait_reviews tool, the route, the kernel's batch arm, the
// Forgejo source's wait probe and wake filter, the loopback fake. The
// pending signal is the reviews page's REQUEST_REVIEW marker; the
// pending-aware point is that the arm spends the page WITHOUT eating
// the verdict the page is waiting for.

import test from "node:test";
import assert from "node:assert/strict";
import {
  NAMED,
  boot,
  fakeContext,
  forgejoState,
  gated,
  settle,
  stampedWatches,
  startForgejo,
  tool,
  waitFor,
  withEnv,
} from "./watcher-suite.ts";

// The zenigata review request the family's flow carries: a REQUEST_REVIEW
// marker on the page, the bot's login the request is for. When the bot
// answers, its verdict lands as a later review id.
const request = (id: number, reviewer = "zenigata") => ({
  id,
  reviewer,
  state: "REQUEST_REVIEW",
});

test("a batch arms a pending pull request as its own wait row: one reviews read, the page spent, the marker not eaten", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    // PR 83: two verdicts, then the request — the bot owes a review.
    state.reviews.set("83", [
      { id: 141, reviewer: "example-user", state: "COMMENT" },
      { id: 165, reviewer: "example-user", state: "REQUEST_CHANGES" },
      request(200),
    ]);
    // PR 44: the same shape — its own row, its own read.
    state.reviews.set("44", [request(170)]);
    const fixture = fakeContext(
      [{ id: "ses-1", metadata: {} }],
      NAMED(forgejo.url),
    );
    // The poller idles for this test so the read counts are the arm's
    // alone: one reviews read per entry, and no second read behind the
    // row's creation — the register baseline does not re-read.
    await withEnv({ WATCHER_POLL_SECONDS: "3600" }, async () => {
      const cleanup = await boot(fixture);
      try {
        const reply = JSON.parse(
          (
            await tool(fixture, "watcher_wait_reviews").execute(
              {
                prs: [
                  { repo: "acme/widgets", pr: "83" },
                  { repo: "acme/widgets", pr: "44" },
                ],
              },
              { sessionID: "ses-1" },
            )
          ).content,
        );
        assert.deepEqual(reply, {
          ok: true,
          prs: [
            {
              repo: "acme/widgets",
              pr: "83",
              ok: true,
              pending: true,
              existing: false,
              id: reply.prs[0].id,
            },
            {
              repo: "acme/widgets",
              pr: "44",
              ok: true,
              pending: true,
              existing: false,
              id: reply.prs[1].id,
            },
          ],
        });
        assert.match(reply.prs[0].id, /^w-/);
        assert.notEqual(reply.prs[0].id, reply.prs[1].id);

        // One read per entry, page 50, and no second read behind the
        // row's creation — the arm does not re-read the page through
        // the register baseline (the poller idles here, so every reviews
        // read is the arm's).
        await settle(40);
        assert.equal(
          state.calls.filter((call) => call.path.endsWith("/pulls/83/reviews"))
            .length,
          1,
          "the arm read each pull request's reviews exactly once",
        );
        assert.equal(
          state.calls.filter((call) => call.path.endsWith("/pulls/44/reviews"))
            .length,
          1,
        );

        // Each pull request fans into its own row: the page spent whole
        // (the backlog and the request markers), the unanswered requests'
        // reviewers riding the row, and no baseline flag — the spend is
        // the arm's, not a pending first pass's.
        const rows = stampedWatches(fixture, "ses-1");
        assert.equal(rows.length, 2);
        const row83 = rows.find((row) => row.ref === "83");
        assert.equal(row83.kind, "pr-review-wait");
        assert.deepEqual(row83.delivered, {
          141: true,
          165: true,
          200: true,
        });
        assert.deepEqual(row83.reviewers, ["zenigata"]);
        assert.equal(row83.baseline, undefined);

        // The batch slept through: nothing mails at arm time.
        await settle(60);
        assert.equal(fixture.mails.length, 0, "the arm mails nothing");
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});

test("the requested reviewer's verdict wakes once, mails per the pr-reviews precedent, and dissolves the row", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    // The request is the latest interaction: the bot owes a review.
    state.reviews.set("83", [
      { id: 141, reviewer: "example-user", state: "COMMENT" },
      { id: 165, reviewer: "example-user", state: "REQUEST_CHANGES" },
      request(200),
    ]);
    const fixture = fakeContext(
      [{ id: "ses-1", metadata: {} }],
      NAMED(forgejo.url),
    );
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        const reply = JSON.parse(
          (
            await tool(fixture, "watcher_wait_reviews").execute(
              { prs: [{ repo: "acme/widgets", pr: "83" }] },
              { sessionID: "ses-1" },
            )
          ).content,
        );
        assert.equal(reply.prs[0].ok, true);
        assert.equal(reply.prs[0].pending, true);

        // Zenigata answers: one mail, the pr-reviews precedent's fields.
        state.reviews.set("83", [
          { id: 141, reviewer: "example-user", state: "COMMENT" },
          { id: 165, reviewer: "example-user", state: "REQUEST_CHANGES" },
          request(200),
          {
            id: 250,
            reviewer: "zenigata",
            state: "REQUEST_CHANGES",
            url: "https://example.invalid/acme/widgets/pulls/83#issuecomment-15302",
          },
        ]);
        await waitFor(() => fixture.mails.length === 1);
        const mail = fixture.mails[0];
        assert.equal(mail.sessionID, "ses-1");
        assert.ok(mail.text.includes("Forgejo mail — watch review"));
        assert.ok(
          mail.text.includes(
            `watch ${reply.prs[0].id} — pr-review-wait 83 on acme/widgets`,
          ),
        );
        assert.ok(
          mail.text.includes(
            "review 250 by zenigata — REQUEST_CHANGES on acme/widgets#83",
          ),
        );
        assert.ok(
          mail.text.includes(
            "url https://example.invalid/acme/widgets/pulls/83#issuecomment-15302",
          ),
        );

        // One wake, then the row is gone: the wait is over, no forget.
        assert.deepEqual(stampedWatches(fixture, "ses-1"), []);
        await settle(60);
        assert.equal(fixture.mails.length, 1, "no wake repeats");
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});

test("a fresh request marker and another reviewer's verdict never wake the row", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    state.reviews.set("83", [request(160)]);
    const fixture = fakeContext(
      [{ id: "ses-1", metadata: {} }],
      NAMED(forgejo.url),
    );
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        await tool(fixture, "watcher_wait_reviews").execute(
          { prs: [{ repo: "acme/widgets", pr: "83" }] },
          { sessionID: "ses-1" },
        );
        await settle(40);

        // A second request marker (an unanswered request stacked on the
        // row's own) is a request, not an answer. Another reviewer's
        // verdict is not the awaited one either. Neither wakes.
        state.reviews.set("83", [
          request(160),
          request(191, "example-user"),
          { id: 200, reviewer: "example-user", state: "APPROVED" },
        ]);
        await settle(120);
        assert.equal(fixture.mails.length, 0);

        // The awaited verdict still wakes, once: the row kept its aim.
        state.reviews.set("83", [
          request(160),
          request(191, "example-user"),
          { id: 200, reviewer: "example-user", state: "APPROVED" },
          { id: 205, reviewer: "zenigata", state: "COMMENT" },
        ]);
        await waitFor(() => fixture.mails.length === 1);
        assert.ok(
          fixture.mails[0].text.includes(
            "review 205 by zenigata — COMMENT on acme/widgets#83",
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

test("a draft by the requested reviewer never wakes; submitting it does", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    state.reviews.set("83", [request(160)]);
    const fixture = fakeContext(
      [{ id: "ses-1", metadata: {} }],
      NAMED(forgejo.url),
    );
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        await tool(fixture, "watcher_wait_reviews").execute(
          { prs: [{ repo: "acme/widgets", pr: "83" }] },
          { sessionID: "ses-1" },
        );
        await settle(40);

        // The bot drafts its review: the page carries a PENDING row, the
        // parser drops it, the id never spends.
        state.reviews.set("83", [
          request(160),
          { id: 210, reviewer: "zenigata", state: "PENDING" },
        ]);
        await settle(120);
        assert.equal(fixture.mails.length, 0);

        // The draft submits: the same id flips state, the verdict wakes.
        state.reviews.set("83", [
          request(160),
          { id: 210, reviewer: "zenigata", state: "REQUEST_CHANGES" },
        ]);
        await waitFor(() => fixture.mails.length === 1);
        assert.ok(
          fixture.mails[0].text.includes(
            "review 210 by zenigata — REQUEST_CHANGES on acme/widgets#83",
          ),
        );
        assert.deepEqual(stampedWatches(fixture, "ses-1"), []);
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

test("nothing pending answers in the result: the latest verdict (or none), no row", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    // Three answers, one batch: the latest interaction is a verdict; the
    // pull request carries no reviews at all; the request marker has a
    // verdict after it (the literal rule — answered, whoever wrote it).
    state.reviews.set("83", [
      request(160),
      { id: 171, reviewer: "example-user", state: "APPROVED" },
    ]);
    state.reviews.set("44", []);
    state.reviews.set("51", [
      request(160),
      { id: 190, reviewer: "example-user", state: "REQUEST_CHANGES" },
      request(205),
      { id: 220, reviewer: "example-user", state: "COMMENT" },
    ]);
    const fixture = fakeContext(
      [{ id: "ses-1", metadata: {} }],
      NAMED(forgejo.url),
    );
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        const reply = JSON.parse(
          (
            await tool(fixture, "watcher_wait_reviews").execute(
              {
                prs: [
                  { repo: "acme/widgets", pr: "83" },
                  { repo: "acme/widgets", pr: "44" },
                  { repo: "acme/widgets", pr: "51" },
                ],
              },
              { sessionID: "ses-1" },
            )
          ).content,
        );
        assert.deepEqual(reply, {
          ok: true,
          prs: [
            {
              repo: "acme/widgets",
              pr: "83",
              ok: true,
              pending: false,
              latest: {
                reviewer: "example-user",
                state: "APPROVED",
                id: 171,
              },
            },
            {
              repo: "acme/widgets",
              pr: "44",
              ok: true,
              pending: false,
              latest: null,
            },
            {
              repo: "acme/widgets",
              pr: "51",
              ok: true,
              pending: false,
              latest: {
                reviewer: "example-user",
                state: "COMMENT",
                id: 220,
              },
            },
          ],
        });
        assert.deepEqual(
          stampedWatches(fixture, "ses-1"),
          [],
          "no rows, armed or otherwise",
        );
        await settle(80);
        assert.equal(fixture.mails.length, 0);
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});

test("a second call on an armed pull request is idempotent; after the wake it reads fresh and answers nothing-pending", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    state.reviews.set("83", [request(160)]);
    const fixture = fakeContext(
      [{ id: "ses-1", metadata: {} }],
      NAMED(forgejo.url),
    );
    // The poller idles for this test: the read-count assertions are the
    // tool calls' and the one driven pass's alone, with no timer tick
    // able to interleave a pass into the measured window (the CI race).
    await withEnv({ WATCHER_POLL_SECONDS: "3600" }, async () => {
      const cleanup = await boot(fixture);
      try {
        const first = JSON.parse(
          (
            await tool(fixture, "watcher_wait_reviews").execute(
              { prs: [{ repo: "acme/widgets", pr: "83" }] },
              { sessionID: "ses-1" },
            )
          ).content,
        );
        // The re-call answers the existing row and reads nothing: still
        // one row, still one reviews read at arm.
        const readsBefore = state.calls.filter((call) =>
          call.path.endsWith("/pulls/83/reviews"),
        ).length;
        const again = JSON.parse(
          (
            await tool(fixture, "watcher_wait_reviews").execute(
              { prs: [{ repo: "acme/widgets", pr: "83" }] },
              { sessionID: "ses-1" },
            )
          ).content,
        );
        assert.equal(again.prs[0].ok, true);
        assert.equal(again.prs[0].pending, true);
        assert.equal(again.prs[0].existing, true);
        assert.equal(again.prs[0].id, first.prs[0].id);
        assert.equal(
          state.calls.filter((call) => call.path.endsWith("/pulls/83/reviews"))
            .length,
          readsBefore,
          "the idempotent re-call reads nothing",
        );
        assert.equal(stampedWatches(fixture, "ses-1").length, 1);

        // The requested reviewer's verdict lands; the harness drives one
        // pass through the kernel's own wake ask (the ingest's surface),
        // no timer behind it: the wake mails once and dissolves the row.
        state.reviews.set("83", [
          request(160),
          { id: 182, reviewer: "zenigata", state: "APPROVED" },
        ]);
        fixture.kernel?.wake();
        await waitFor(() => fixture.mails.length === 1);
        assert.ok(
          fixture.mails[0].text.includes(
            "review 182 by zenigata — APPROVED on acme/widgets#83",
          ),
        );
        assert.deepEqual(stampedWatches(fixture, "ses-1"), []);

        // A third call reads fresh and finds the verdict — nothing
        // pending, no row resurrected.
        const third = JSON.parse(
          (
            await tool(fixture, "watcher_wait_reviews").execute(
              { prs: [{ repo: "acme/widgets", pr: "83" }] },
              { sessionID: "ses-1" },
            )
          ).content,
        );
        assert.deepEqual(third.prs[0], {
          repo: "acme/widgets",
          pr: "83",
          ok: true,
          pending: false,
          latest: { reviewer: "zenigata", state: "APPROVED", id: 182 },
        });
        assert.deepEqual(stampedWatches(fixture, "ses-1"), []);
        await settle(60);
        assert.equal(fixture.mails.length, 1, "no wake repeats");
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});

test("a Forgejo outage at the arm refuses the entry named and arms nothing; its batchmate arms", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    // PR 83's reviews read refuses on its own name; PR 44's page stands.
    state.fail.add("pulls/83/reviews");
    state.reviews.set("44", [request(160)]);
    const fixture = fakeContext(
      [{ id: "ses-1", metadata: {} }],
      NAMED(forgejo.url),
    );
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        const reply = JSON.parse(
          (
            await tool(fixture, "watcher_wait_reviews").execute(
              {
                prs: [
                  { repo: "acme/widgets", pr: "83" },
                  { repo: "acme/widgets", pr: "44" },
                ],
              },
              { sessionID: "ses-1" },
            )
          ).content,
        );
        assert.equal(reply.prs[0].ok, false);
        assert.match(
          reply.prs[0].error,
          /watcher_wait_reviews: the reviews read for acme\/widgets#83 failed/,
        );
        // No dead row, and no baseline-pending row either — an unread
        // arm is a refused entry, never a first-pass spend.
        assert.equal(
          stampedWatches(fixture, "ses-1").filter((row) => row.ref === "83")
            .length,
          0,
          "an unread arm creates no row of any shape",
        );
        // The batchmate arms regardless.
        assert.equal(
          stampedWatches(fixture, "ses-1").filter((row) => row.ref === "44")
            .length,
          1,
        );
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});

test("a 404 on the reviews read names the forge host and the github-pr pointer", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    // The repo is not on the forge host: the reviews read answers 404,
    // the way the reported lane hit when a GitHub pull request was
    // given to the batched wait.
    state.notFound.add("pulls/99/reviews");
    const fixture = fakeContext(
      [{ id: "ses-1", metadata: {} }],
      NAMED(forgejo.url),
    );
    await withEnv({}, async () => {
      const cleanup = await boot(fixture);
      try {
        const reply = JSON.parse(
          (
            await tool(fixture, "watcher_wait_reviews").execute(
              { prs: [{ repo: "acme/widgets", pr: "99" }] },
              { sessionID: "ses-1" },
            )
          ).content,
        );
        assert.equal(reply.prs[0].ok, false);
        assert.match(
          reply.prs[0].error,
          /the reviews read for acme\/widgets#99 failed: GET .* → HTTP 404/,
        );
        assert.match(
          reply.prs[0].error,
          /absent on the forge host this watcher serves/,
        );
        assert.match(reply.prs[0].error, /register a github-pr watch instead/);
        assert.equal(
          stampedWatches(fixture, "ses-1").length,
          0,
          "an unread arm creates no row of any shape",
        );
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});

test("a pull request closed while its row waits mails the lifecycle word and dissolves; a same-pass verdict outranks the close", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    state.prHeads.set("83", "sha-83");
    state.reviews.set("83", [request(160)]);
    const fixture = fakeContext(
      [{ id: "ses-1", metadata: {} }],
      NAMED(forgejo.url),
    );
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        const reply = JSON.parse(
          (
            await tool(fixture, "watcher_wait_reviews").execute(
              { prs: [{ repo: "acme/widgets", pr: "83" }] },
              { sessionID: "ses-1" },
            )
          ).content,
        );
        await settle(40);

        // Closed unmerged, no verdict: the wait ends with the close.
        state.prStates.set("83", {
          state: "closed",
          merged: false,
          closed_at: "2026-11-28T12:00:00Z",
        });
        await waitFor(() => fixture.mails.length === 1);
        assert.ok(
          fixture.mails[0].text.includes(
            `watch ${reply.prs[0].id} — pr-review-wait 83 on acme/widgets`,
          ),
        );
        assert.ok(
          fixture.mails[0].text.includes(
            "PR acme/widgets#83 closed: closed unmerged at 2026-11-28T12:00:00Z",
          ),
        );
        assert.deepEqual(stampedWatches(fixture, "ses-1"), []);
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

test("a merged pull request with a same-pass verdict mails the verdict only", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    state.prHeads.set("83", "sha-83");
    state.reviews.set("83", [request(160)]);
    const fixture = fakeContext(
      [{ id: "ses-1", metadata: {} }],
      NAMED(forgejo.url),
    );
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        await tool(fixture, "watcher_wait_reviews").execute(
          { prs: [{ repo: "acme/widgets", pr: "83" }] },
          { sessionID: "ses-1" },
        );
        await settle(40);

        // The verdict and the merge land inside one pass: the verdict is
        // the wake, the row dissolves, the close never mails.
        state.reviews.set("83", [
          request(160),
          { id: 182, reviewer: "zenigata", state: "APPROVED" },
        ]);
        state.prStates.set("83", {
          state: "closed",
          merged: true,
          merged_at: "2026-11-28T12:00:00Z",
        });
        await waitFor(() => fixture.mails.length === 1);
        assert.ok(
          fixture.mails[0].text.includes(
            "review 182 by zenigata — APPROVED on acme/widgets#83",
          ),
        );
        assert.deepEqual(stampedWatches(fixture, "ses-1"), []);
        await settle(80);
        assert.equal(fixture.mails.length, 1, "the close mails nothing after");
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});

test("a close read that answers past the pass's reviews page still loses to the verdict", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    state.prHeads.set("83", "sha-83");
    state.reviews.set("83", [request(160)]);
    const fixture = fakeContext(
      [{ id: "ses-1", metadata: {} }],
      NAMED(forgejo.url),
    );
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        await tool(fixture, "watcher_wait_reviews").execute(
          { prs: [{ repo: "acme/widgets", pr: "83" }] },
          { sessionID: "ses-1" },
        );
        await settle(40);

        // The straddle a loaded pass can race into (CI run 502's
        // failure): the pass's reviews page answers the request marker
        // alone, and the close read answers after the merge lands — the
        // two reads of one pass straddle the change. The fake's gate
        // composes at request time, so holding the routes through the
        // change replays it: the held reviews response predates the
        // merge, the close read does not.
        const gate = gated();
        state.gates.set("/pulls/83", gate.gate);
        await waitFor(() => state.held.length > 0);
        state.reviews.set("83", [
          request(160),
          { id: 182, reviewer: "zenigata", state: "APPROVED" },
        ]);
        state.prStates.set("83", {
          state: "closed",
          merged: true,
          merged_at: "2026-11-28T12:00:00Z",
        });
        state.gates.delete("/pulls/83");
        gate.open();
        await waitFor(() => fixture.mails.length === 1);
        assert.ok(
          fixture.mails[0].text.includes(
            "review 182 by zenigata — APPROVED on acme/widgets#83",
          ),
          fixture.mails[0].text,
        );
        assert.deepEqual(stampedWatches(fixture, "ses-1"), []);
        await settle(80);
        assert.equal(fixture.mails.length, 1, "the close mails nothing after");
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});

test("a staged wait row re-adopts with its reviewers and wakes as stamped", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    state.reviews.set("83", [
      request(160),
      { id: 182, reviewer: "zenigata", state: "APPROVED" },
    ]);
    const fixture = fakeContext(
      [
        {
          id: "ses-1",
          metadata: {
            chancery: {
              watches: [
                {
                  id: "w-adopted",
                  session: "ses-1",
                  kind: "pr-review-wait",
                  repo: "acme/widgets",
                  ref: "83",
                  reviewers: ["zenigata"],
                  delivered: { 160: true, 182: true },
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
        // The page the stamp already spent wakes nobody on adoption.
        await settle(80);
        assert.equal(fixture.mails.length, 0);

        // A later verdict by the adopted reviewer wakes once, and the
        // row dissolves as stamped.
        state.reviews.set("83", [
          request(160),
          { id: 182, reviewer: "zenigata", state: "APPROVED" },
          { id: 250, reviewer: "zenigata", state: "REQUEST_CHANGES" },
        ]);
        await waitFor(() => fixture.mails.length === 1);
        assert.ok(
          fixture.mails[0].text.includes(
            "watch w-adopted — pr-review-wait 83 on acme/widgets",
          ),
        );
        assert.ok(
          fixture.mails[0].text.includes(
            "review 250 by zenigata — REQUEST_CHANGES on acme/widgets#83",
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

test("a filled reviews page refuses the arm named, and watcher_register refuses the wait kind", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    // The fake windows by limit: a 50-row page answers full — the arm
    // cannot prove the state from one page and refuses named.
    state.reviews.set(
      "83",
      Array.from({ length: 50 }, (_, i) => ({
        id: 100 + i,
        reviewer: "example-user",
        state: "COMMENT",
      })),
    );
    const fixture = fakeContext(
      [{ id: "ses-1", metadata: {} }],
      NAMED(forgejo.url),
    );
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        const reply = JSON.parse(
          (
            await tool(fixture, "watcher_wait_reviews").execute(
              { prs: [{ repo: "acme/widgets", pr: "83" }] },
              { sessionID: "ses-1" },
            )
          ).content,
        );
        assert.equal(reply.prs[0].ok, false);
        assert.match(
          reply.prs[0].error,
          /filled its 50-row read; the pending state cannot be read from one page/,
        );
        assert.deepEqual(stampedWatches(fixture, "ses-1"), []);

        // The generic register refuses the wait kind with the pointer,
        // and an empty batch refuses the call.
        await assert.rejects(
          tool(fixture, "watcher_register").execute(
            { kind: "pr-review-wait", repo: "acme/widgets", ref: "83" },
            { sessionID: "ses-1" },
          ),
          /arms through watcher_wait_reviews/,
        );
        await assert.rejects(
          tool(fixture, "watcher_wait_reviews").execute(
            { prs: [] },
            { sessionID: "ses-1" },
          ),
          /prs must carry at least one \{repo, pr\}/,
        );
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});
