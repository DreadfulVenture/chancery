// The watcher suite's lane pins (review 23627, DV-689): one wake per
// event per session across the event family's two id forms — the
// webhook delivery's content-derived id and the REST row's plain id —
// whichever watch polls first, plus the boundary take's own
// interleaving: a delivery landing inside the taker's held read still
// wakes under the webhook form.

import test from "node:test";
import assert from "node:assert/strict";
import {
  NAMED,
  boot,
  fakeContext,
  forgejoState,
  gated,
  makeRun,
  settle,
  stampedWatches,
  startForgejo,
  tool,
  waitFor,
  withEnv,
} from "./watcher-suite.ts";
import { normalizeForgejoDelivery } from "../forgejo/webhook.ts";

const SHA_ONE = "49583ae5f3f234e83f61027992b56271acbf1ffa";
const SHA_BASE = "0f1e2d3c4b5a69788796a5b4c3d2e1f00f9e8d7a";

// The lane tests' clock: the delivery's wake asks for the pass, so the
// poll timer must not have a pass in flight at the push — a mid-pass
// landing after the taker's leg lets the lane-mate's leg take the
// entry first, and the marker forms land on the wrong watches. The
// interval is far beyond these tests' lifetime; the wake pass is the
// only pass a lane runs.
const LANE_TEST_POLL_SECONDS = "3600";

const register = async (
  fixture: ReturnType<typeof fakeContext>,
  input: Record<string, unknown>,
  sessionID = "ses-1",
) =>
  JSON.parse(
    (await tool(fixture, "watcher_register").execute(input, { sessionID }))
      .content,
  ) as { ok: boolean; existing: boolean; id: string };

// The lane's ingest half: the verified delivery the test pushes into
// the queue the source drains at each pass.
type IngestQueue = {
  push: (repo: string, entry: unknown) => void;
};

const ingestOf = (fixture: ReturnType<typeof fakeContext>): IngestQueue =>
  (fixture as unknown as { ingest: IngestQueue }).ingest;

// The webhook half of the lane (review 23627): the queue's delivery is
// taken by whichever watch polls first, and the other's REST read
// builds the same event in the second id form. One mail either way.

const runDeliveryOf = () =>
  normalizeForgejoDelivery({
    action: "completed",
    repository: { full_name: "acme/widgets" },
    workflow_run: {
      id: 18197,
      status: "success",
      updated_at: "2026-12-05T00:00:00Z",
      head_sha: SHA_ONE,
      html_url: "https://example.invalid/acme/widgets/actions/runs/18197",
      run_number: 62,
    },
  });

const closeDeliveryOf = () =>
  normalizeForgejoDelivery({
    action: "closed",
    repository: { full_name: "acme/widgets" },
    pull_request: {
      number: 43,
      merged: true,
      merged_at: "2026-12-05T00:00:00Z",
      closed_at: "2026-12-05T00:00:00Z",
      updated_at: "2026-12-05T00:00:00Z",
    },
  });

test("a lane's webhook-delivered verdict wakes once when the pr watch takes the delivery first", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    state.prHeads.set("43", SHA_ONE);
    // The PR record's base sha: the pr watch's register baseline reads
    // it — without it the register pends, and a pending watch takes
    // nothing from the queue (its first pass would wake the run's REST
    // row instead of the delivery).
    state.prBases.set("43", SHA_BASE);
    state.runs.set(
      18197,
      makeRun({
        id: 18197,
        index_in_repo: 62,
        status: "running",
        commit_sha: SHA_ONE,
      }),
    );
    const fixture = fakeContext(
      [{ id: "ses-1", metadata: {} }],
      NAMED(forgejo.url),
    );
    await withEnv(
      { WATCHER_POLL_SECONDS: LANE_TEST_POLL_SECONDS },
      async () => {
        const cleanup = await boot(fixture);
        try {
          // The pr watch registers first: the registry's order polls it
          // ahead of the composite, so the queue's entry is its take.
          await register(fixture, {
            kind: "pr",
            repo: "acme/widgets",
            ref: "43",
          });
          const composite = await register(fixture, {
            kind: "pr-ci",
            repo: "acme/widgets",
            ref: "43",
          });
          await settle(40);
          assert.equal(fixture.mails.length, 0);

          // The run lands and the webhook announces it ahead of the REST
          // reads: the pr watch wakes on the delivery's id, and the
          // composite's REST read of the same run must stay silent.
          state.runs.set(
            18197,
            makeRun({
              id: 18197,
              index_in_repo: 62,
              status: "success",
              commit_sha: SHA_ONE,
            }),
          );
          const delivery = runDeliveryOf();
          assert.ok(delivery, "the run delivery normalizes");
          ingestOf(fixture).push("acme/widgets", delivery);
          await waitFor(() => fixture.mails.length === 1);
          assert.ok(
            fixture.mails[0].text.includes("Forgejo mail — watch verdict"),
            fixture.mails[0].text,
          );
          await settle(120);
          assert.equal(fixture.mails.length, 1, "one wake per event");
          const rows = stampedWatches(fixture, "ses-1");
          const prRow = rows.find((candidate) => candidate.kind === "pr")!;
          assert.ok(
            Object.keys(prRow.delivered).some((key) =>
              key.startsWith("run:acme/widgets:18197:"),
            ),
            JSON.stringify(prRow.delivered),
            "the taker's marker rides the webhook form",
          );
          assert.ok(
            composite.id !== undefined,
            "the composite's row still stands",
          );
          const compositeRow = rows.find(
            (candidate) => candidate.kind === "pr-ci",
          )!;
          assert.ok(
            Object.keys(compositeRow.delivered).includes("18197"),
            JSON.stringify(compositeRow.delivered),
            "the other lane-mate's marker rides the REST form, marked silently",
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

test("a lane's webhook-delivered verdict wakes once when the composite takes the delivery first", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    state.prHeads.set("43", SHA_ONE);
    // The PR record's base sha: the pr watch's register baseline reads
    // it — without it the register pends, and a pending watch takes
    // nothing from the queue (its first pass would wake the run's REST
    // row instead of the delivery).
    state.prBases.set("43", SHA_BASE);
    state.runs.set(
      18197,
      makeRun({
        id: 18197,
        index_in_repo: 62,
        status: "running",
        commit_sha: SHA_ONE,
      }),
    );
    const fixture = fakeContext(
      [{ id: "ses-1", metadata: {} }],
      NAMED(forgejo.url),
    );
    await withEnv(
      { WATCHER_POLL_SECONDS: LANE_TEST_POLL_SECONDS },
      async () => {
        const cleanup = await boot(fixture);
        try {
          // The composite registers first: its poll takes the queue's
          // entry, and the pr watch's REST read follows it.
          const composite = await register(fixture, {
            kind: "pr-ci",
            repo: "acme/widgets",
            ref: "43",
          });
          await register(fixture, {
            kind: "pr",
            repo: "acme/widgets",
            ref: "43",
          });
          await settle(40);
          assert.equal(fixture.mails.length, 0);

          state.runs.set(
            18197,
            makeRun({
              id: 18197,
              index_in_repo: 62,
              status: "success",
              commit_sha: SHA_ONE,
            }),
          );
          const delivery = runDeliveryOf();
          assert.ok(delivery, "the run delivery normalizes");
          ingestOf(fixture).push("acme/widgets", delivery);
          await waitFor(() => fixture.mails.length === 1);
          await settle(120);
          assert.equal(fixture.mails.length, 1, "one wake per event");
          assert.ok(
            fixture.mails[0].text.includes(`watch ${composite.id} — pr-ci`),
            fixture.mails[0].text,
          );
          const rows = stampedWatches(fixture, "ses-1");
          assert.ok(
            Object.keys(
              rows.find((candidate) => candidate.kind === "pr-ci")!.delivered,
            ).some((key) => key.startsWith("run:acme/widgets:18197:")),
            "the taker's marker rides the webhook form",
          );
          assert.ok(
            Object.keys(
              rows.find((candidate) => candidate.kind === "pr")!.delivered,
            ).includes("18197"),
            "the other lane-mate's marker rides the REST form, marked silently",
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

test("a lane's close wakes once: the queue's close delivery first, the other watch's REST word second", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    state.prHeads.set("43", SHA_ONE);
    const fixture = fakeContext(
      [{ id: "ses-1", metadata: {} }],
      NAMED(forgejo.url),
    );
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        await register(fixture, {
          kind: "pr",
          repo: "acme/widgets",
          ref: "43",
        });
        await register(fixture, {
          kind: "pr-ci",
          repo: "acme/widgets",
          ref: "43",
        });
        await settle(40);
        assert.equal(fixture.mails.length, 0);

        // The close lands and the webhook announces it: the pr watch
        // takes the delivery and dissolves on it, the composite's REST
        // lifecycle read follows — the lane still owes one close mail.
        state.prStates.set("43", {
          state: "closed",
          merged: true,
          merged_at: "2026-12-05T00:00:00Z",
          closed_at: "2026-12-05T00:00:00Z",
        });
        const delivery = closeDeliveryOf();
        assert.ok(delivery, "the close delivery normalizes");
        ingestOf(fixture).push("acme/widgets", delivery);
        await waitFor(() => fixture.mails.length === 1);
        assert.ok(
          fixture.mails[0].text.includes("watch closed"),
          fixture.mails[0].text,
        );
        await settle(150);
        assert.equal(fixture.mails.length, 1, "one close mail for the lane");
        assert.equal(
          stampedWatches(fixture, "ses-1").length,
          0,
          "both watches dissolved",
        );
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});

const reviewDeliveryOf = () =>
  normalizeForgejoDelivery({
    action: "submitted",
    repository: { full_name: "acme/widgets" },
    pull_request: { number: 43 },
    review: {
      id: 163,
      user: { login: "zenigata" },
      state: "APPROVED",
      html_url:
        "https://example.invalid/acme/widgets/pulls/43#issuecomment-15302",
    },
  });

test("a lane's webhook-delivered review wakes once when the pr-reviews watch takes the delivery first", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    state.prHeads.set("43", SHA_ONE);
    const fixture = fakeContext(
      [{ id: "ses-1", metadata: {} }],
      NAMED(forgejo.url),
    );
    await withEnv(
      { WATCHER_POLL_SECONDS: LANE_TEST_POLL_SECONDS },
      async () => {
        const cleanup = await boot(fixture);
        try {
          // The pr-reviews watch registers first: the registry's order
          // polls it ahead of the composite, so the queue's entry is its
          // take.
          await register(fixture, {
            kind: "pr-reviews",
            repo: "acme/widgets",
            ref: "43",
          });
          await register(fixture, {
            kind: "pr-ci",
            repo: "acme/widgets",
            ref: "43",
          });
          await settle(40);
          assert.equal(fixture.mails.length, 0);

          // The review lands and the webhook announces it ahead of the
          // REST read: one review, one mail for the lane.
          state.reviews.set("43", [
            {
              id: 163,
              reviewer: "zenigata",
              state: "APPROVED",
              url: "https://example.invalid/acme/widgets/pulls/43#issuecomment-15302",
            },
          ]);
          const delivery = reviewDeliveryOf();
          assert.ok(delivery, "the review delivery normalizes");
          ingestOf(fixture).push("acme/widgets", delivery);
          await waitFor(() => fixture.mails.length === 1);
          assert.ok(
            fixture.mails[0].text.includes("Forgejo mail — watch review"),
            fixture.mails[0].text,
          );
          await settle(120);
          assert.equal(fixture.mails.length, 1, "one wake per event");
          const rows = stampedWatches(fixture, "ses-1");
          const reviewsRow = rows.find(
            (candidate) => candidate.kind === "pr-reviews",
          )!;
          assert.ok(
            Object.keys(reviewsRow.delivered).includes(
              "pr-review:acme/widgets:43:163",
            ),
            JSON.stringify(reviewsRow.delivered),
            "the taker's marker rides the webhook form",
          );
          const compositeRow = rows.find(
            (candidate) => candidate.kind === "pr-ci",
          )!;
          assert.ok(
            Object.keys(compositeRow.delivered).includes("163"),
            JSON.stringify(compositeRow.delivered),
            "the other lane-mate's marker rides the REST form, marked silently",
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

test("a lane's webhook-delivered review wakes once when the composite takes the delivery first", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    state.prHeads.set("43", SHA_ONE);
    const fixture = fakeContext(
      [{ id: "ses-1", metadata: {} }],
      NAMED(forgejo.url),
    );
    await withEnv(
      { WATCHER_POLL_SECONDS: LANE_TEST_POLL_SECONDS },
      async () => {
        const cleanup = await boot(fixture);
        try {
          // The composite registers first: its review leg takes the
          // queue's entry, and the pr-reviews watch's REST read follows.
          const composite = await register(fixture, {
            kind: "pr-ci",
            repo: "acme/widgets",
            ref: "43",
          });
          await register(fixture, {
            kind: "pr-reviews",
            repo: "acme/widgets",
            ref: "43",
          });
          await settle(40);
          assert.equal(fixture.mails.length, 0);

          state.reviews.set("43", [
            {
              id: 163,
              reviewer: "zenigata",
              state: "APPROVED",
              url: "https://example.invalid/acme/widgets/pulls/43#issuecomment-15302",
            },
          ]);
          const delivery = reviewDeliveryOf();
          assert.ok(delivery, "the review delivery normalizes");
          ingestOf(fixture).push("acme/widgets", delivery);
          await waitFor(() => fixture.mails.length === 1);
          await settle(120);
          assert.equal(fixture.mails.length, 1, "one wake per event");
          assert.ok(
            fixture.mails[0].text.includes(`watch ${composite.id} — pr-ci`),
            fixture.mails[0].text,
          );
          const rows = stampedWatches(fixture, "ses-1");
          assert.ok(
            Object.keys(
              rows.find((candidate) => candidate.kind === "pr-ci")!.delivered,
            ).includes("pr-review:acme/widgets:43:163"),
            "the taker's marker rides the webhook form",
          );
          assert.ok(
            Object.keys(
              rows.find((candidate) => candidate.kind === "pr-reviews")!
                .delivered,
            ).includes("163"),
            "the other lane-mate's marker rides the REST form, marked silently",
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
test("a lane's webhook-delivered review wakes once when the delivery lands inside the taker's held read", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    state.prHeads.set("43", SHA_ONE);
    const fixture = fakeContext(
      [{ id: "ses-1", metadata: {} }],
      NAMED(forgejo.url),
    );
    // The boundary take's own interleaving: the taker's reviews read is
    // gated, the timer pass holds it, the delivery lands while the read
    // is in flight, and the release answers a page the review already
    // joined — the REST row the boundary take must displace. The pass
    // comes from the poll timer: the wake-only clock the other lane
    // tests run would never start a pass before the push. The gate and
    // the review join state in one synchronous step, so the held read's
    // composed bytes always carry the review. The registry's order puts
    // the taker first in every pass, and the composite's same-pass leg
    // reads the memo behind the taker's held read — the read the gate
    // holds is always the taker's.
    const gate = gated();
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        await register(fixture, {
          kind: "pr-reviews",
          repo: "acme/widgets",
          ref: "43",
        });
        await register(fixture, {
          kind: "pr-ci",
          repo: "acme/widgets",
          ref: "43",
        });
        state.gates.set("pulls/43/reviews", gate.gate);
        state.reviews.set("43", [
          {
            id: 163,
            reviewer: "zenigata",
            state: "APPROVED",
            url: "https://example.invalid/acme/widgets/pulls/43#issuecomment-15302",
          },
        ]);
        await waitFor(() => state.held.includes("pulls/43/reviews"));
        assert.equal(fixture.mails.length, 0, "the held read holds the wake");
        const delivery = reviewDeliveryOf();
        assert.ok(delivery, "the review delivery normalizes");
        ingestOf(fixture).push("acme/widgets", delivery);
        gate.open();
        await waitFor(() => fixture.mails.length === 1);
        assert.ok(
          fixture.mails[0].text.includes("Forgejo mail — watch review"),
          fixture.mails[0].text,
        );
        await settle(120);
        assert.equal(fixture.mails.length, 1, "one wake per event");
        const rows = stampedWatches(fixture, "ses-1");
        assert.ok(
          Object.keys(
            rows.find((candidate) => candidate.kind === "pr-reviews")!
              .delivered,
          ).includes("pr-review:acme/widgets:43:163"),
          "the taker's marker rides the webhook form",
        );
        assert.ok(
          Object.keys(
            rows.find((candidate) => candidate.kind === "pr-ci")!.delivered,
          ).includes("163"),
          "the other lane-mate's marker rides the REST form, marked silently",
        );
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});
test("a lane's webhook-delivered verdict wakes once when the delivery lands inside the composite's held read", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    state.prHeads.set("43", SHA_ONE);
    // The PR record's base sha: the pr watch's register baseline reads
    // it — without it the register pends, and a pending watch takes
    // nothing from the queue.
    state.prBases.set("43", SHA_BASE);
    state.runs.set(
      18197,
      makeRun({
        id: 18197,
        index_in_repo: 62,
        status: "running",
        commit_sha: SHA_ONE,
      }),
    );
    const fixture = fakeContext(
      [{ id: "ses-1", metadata: {} }],
      NAMED(forgejo.url),
    );
    // The boundary take's own interleaving, on the composite's verdict
    // leg: the composite registers first (its baseline composes the run
    // still running and spends nothing), the run goes terminal with the
    // gate in one synchronous step, the timer pass holds the composite's
    // runs read — the only watch in the registry, so the read the gate
    // holds is the taker's — the delivery lands while the read is in
    // flight, and the release answers a page that carries the terminal
    // run: the REST row the boundary take must displace. The pr watch
    // registers after the hold, so its reads can never take the gate
    // first; its REST read follows and marks the plain form silently.
    // The pass comes from the poll timer: the wake-only clock the other
    // lane tests run would never start a pass before the push.
    const gate = gated();
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        const composite = await register(fixture, {
          kind: "pr-ci",
          repo: "acme/widgets",
          ref: "43",
        });
        state.runs.set(
          18197,
          makeRun({
            id: 18197,
            index_in_repo: 62,
            status: "success",
            commit_sha: SHA_ONE,
          }),
        );
        state.gates.set("actions/runs", gate.gate);
        await waitFor(() => state.held.includes("actions/runs"));
        assert.equal(fixture.mails.length, 0, "the held read holds the wake");
        await register(fixture, {
          kind: "pr",
          repo: "acme/widgets",
          ref: "43",
        });
        const delivery = runDeliveryOf();
        assert.ok(delivery, "the run delivery normalizes");
        ingestOf(fixture).push("acme/widgets", delivery);
        gate.open();
        await waitFor(() => fixture.mails.length === 1);
        assert.ok(
          fixture.mails[0].text.includes(`watch ${composite.id} — pr-ci`),
          fixture.mails[0].text,
        );
        await settle(120);
        assert.equal(fixture.mails.length, 1, "one wake per event");
        const rows = stampedWatches(fixture, "ses-1");
        assert.ok(
          Object.keys(
            rows.find((candidate) => candidate.kind === "pr-ci")!.delivered,
          ).some((key) => key.startsWith("run:acme/widgets:18197:")),
          "the taker's marker rides the webhook form",
        );
        assert.ok(
          Object.keys(
            rows.find((candidate) => candidate.kind === "pr")!.delivered,
          ).includes("18197"),
          "the other lane-mate's marker rides the REST form, marked silently",
        );
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});
