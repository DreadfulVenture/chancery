// The watcher suite's pr-ci composite scenarios (DV-674/DV-689 half
// two): one watch per pull request carrying the review wakes and the
// head's CI verdicts — the pr watch's close and head-run legs plus the
// pr-reviews watch's review leg, under one row.

import test from "node:test";
import assert from "node:assert/strict";
import {
  NAMED,
  boot,
  fakeContext,
  forgejoState,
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
const SHA_TWO = "879fe5e67e4dbcdb277b5372abd39c7c5ceae1de";

const register = async (
  fixture: ReturnType<typeof fakeContext>,
  input: Record<string, unknown>,
  sessionID = "ses-1",
) =>
  JSON.parse(
    (await tool(fixture, "watcher_register").execute(input, { sessionID }))
      .content,
  ) as { ok: boolean; existing: boolean; id: string };

test("a pr-ci register spends the reviews the PR carries and the head's terminal runs, follows the in-flight run to its verdict, and a new review wakes", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    state.prHeads.set("43", SHA_ONE);
    // The head's runs: one already terminal (the spent backlog) and one
    // in flight at register (followed to its verdict).
    state.runs.set(
      18197,
      makeRun({
        id: 18197,
        index_in_repo: 62,
        status: "success",
        commit_sha: SHA_ONE,
      }),
    );
    state.runs.set(
      18199,
      makeRun({
        id: 18199,
        index_in_repo: 63,
        status: "running",
        commit_sha: SHA_ONE,
      }),
    );
    state.reviews.set("43", [
      {
        id: 163,
        reviewer: "zenigata",
        state: "REQUEST_CHANGES",
        url: "https://example.invalid/acme/widgets/pulls/43#issuecomment-15302",
      },
    ]);
    const fixture = fakeContext(
      [{ id: "ses-1", metadata: {} }],
      NAMED(forgejo.url),
    );
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        const reply = await register(fixture, {
          kind: "pr-ci",
          repo: "acme/widgets",
          ref: "43",
        });
        assert.equal(reply.ok, true);
        assert.equal(reply.existing, false);

        // The backlog never wakes: the spent reviews and the terminal
        // run sit in the delivered map.
        await settle(60);
        assert.equal(fixture.mails.length, 0);
        const rows = stampedWatches(fixture, "ses-1");
        const row = rows.find((candidate) => candidate.kind === "pr-ci")!;
        assert.deepEqual(Object.keys(row.delivered).sort(), ["163", "18197"]);

        // The in-flight run reaches its verdict: one wake.
        state.runs.set(
          18199,
          makeRun({
            id: 18199,
            index_in_repo: 63,
            status: "success",
            commit_sha: SHA_ONE,
          }),
        );
        await waitFor(() => fixture.mails.length === 1);
        assert.ok(
          fixture.mails[0].text.includes("Forgejo mail — watch verdict"),
          fixture.mails[0].text,
        );
        assert.ok(fixture.mails[0].text.includes("run 18199 (#63) — success"));

        // A review lands after the register: it wakes too, one mail.
        state.reviews.set("43", [
          {
            id: 163,
            reviewer: "zenigata",
            state: "REQUEST_CHANGES",
            url: "https://example.invalid/acme/widgets/pulls/43#issuecomment-15302",
          },
          {
            id: 164,
            reviewer: "nalabelle",
            state: "APPROVED",
            url: "https://example.invalid/acme/widgets/pulls/43#issuecomment-15303",
          },
        ]);
        await waitFor(() => fixture.mails.length === 2);
        assert.ok(fixture.mails[1].text.includes("review 164 by nalabelle"));
        await settle(60);
        assert.equal(fixture.mails.length, 2, "no replays");
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});

test("a failed verdict carries the workflow's job states and the failing job's log tail, and a head push starts the next round", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    state.prHeads.set("43", SHA_ONE);
    state.runs.set(
      18197,
      makeRun({
        id: 18197,
        index_in_repo: 62,
        status: "running",
        commit_sha: SHA_ONE,
      }),
    );
    state.jobs.set(18197, [
      { id: 9001, name: "nix flake check", status: "success" },
      { id: 9002, name: "prek", status: "failure" },
    ]);
    state.logs.set(
      9002,
      [
        "2026-12-04T22:00:00Z running prek",
        "2026-12-04T22:00:01Z \x1b[31merror: the hook failed\x1b[0m",
      ].join("\n"),
    );
    const fixture = fakeContext(
      [{ id: "ses-1", metadata: {} }],
      NAMED(forgejo.url),
    );
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        await register(fixture, {
          kind: "pr-ci",
          repo: "acme/widgets",
          ref: "43",
        });
        // The in-flight run lands red: the wake carries the verdict, the
        // job states, and the failing job's log tail.
        state.runs.set(
          18197,
          makeRun({
            id: 18197,
            index_in_repo: 62,
            status: "failure",
            commit_sha: SHA_ONE,
          }),
        );
        await waitFor(() => fixture.mails.length === 1);
        const mail = fixture.mails[0];
        assert.ok(mail.text.includes("run 18197 (#62) — failure"), mail.text);
        assert.ok(
          mail.text.includes("jobs: nix flake check success, prek failure"),
        );
        assert.ok(mail.text.includes('last lines of job "prek"'));
        assert.ok(mail.text.includes("error: the hook failed"), mail.text);

        // A head push: the new head's run is a fresh round, one wake.
        state.prHeads.set("43", SHA_TWO);
        state.runs.set(
          18200,
          makeRun({
            id: 18200,
            index_in_repo: 64,
            status: "success",
            commit_sha: SHA_TWO,
          }),
        );
        await waitFor(() => fixture.mails.length === 2);
        assert.ok(fixture.mails[1].text.includes("run 18200 (#64) — success"));
        await settle(60);
        assert.equal(fixture.mails.length, 2);
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});

test("a session holding both a pr watch and a pr-ci watch on the same pull request gets one wake per event, not two", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    state.prHeads.set("43", SHA_ONE);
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
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        // The pr watch registers first (the registry's iteration order),
        // the composite beside it — same session, same pull request,
        // the run still in flight so neither baseline spends it.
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
        assert.equal(
          composite.existing,
          false,
          "the composite joins no claim group",
        );
        await settle(40);
        assert.equal(fixture.mails.length, 0);

        // The run reaches its verdict: the pr watch (first in the
        // registry) mails it, the composite marks the same event spent
        // silently — one wake per event.
        state.runs.set(
          18197,
          makeRun({
            id: 18197,
            index_in_repo: 62,
            status: "success",
            commit_sha: SHA_ONE,
          }),
        );
        await waitFor(() => fixture.mails.length === 1);
        assert.ok(
          fixture.mails[0].text.includes("Forgejo mail — watch verdict"),
          fixture.mails[0].text,
        );
        await settle(80);
        assert.equal(fixture.mails.length, 1, "one wake per event");
        const rows = stampedWatches(fixture, "ses-1");
        assert.deepEqual(
          Object.keys(
            rows.find((candidate) => candidate.kind === "pr-ci")!.delivered,
          ).sort(),
          ["18197"],
          "the composite's marker rode silently beside the pr watch's mail",
        );
        assert.deepEqual(
          Object.keys(
            rows.find((candidate) => candidate.kind === "pr")!.delivered,
          ).sort(),
          ["18197"],
        );

        // A review: the composite's leg alone wakes it (the pr watch
        // carries no review leg), still one wake.
        state.reviews.set("43", [
          {
            id: 163,
            reviewer: "zenigata",
            state: "APPROVED",
            url: "https://example.invalid/acme/widgets/pulls/43#issuecomment-15302",
          },
        ]);
        await waitFor(() => fixture.mails.length === 2);
        assert.ok(
          fixture.mails[1].text.includes("Forgejo mail — watch review"),
        );
        await settle(60);
        assert.equal(fixture.mails.length, 2);
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});

test("a second session's composite on the same pull request registers in parallel and each lane wakes its own session", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    state.prHeads.set("43", SHA_ONE);
    state.runs.set(
      18197,
      makeRun({
        id: 18197,
        index_in_repo: 62,
        status: "running",
        commit_sha: SHA_ONE,
      }),
    );
    const fixture = fakeContext([
      { id: "ses-1", metadata: {} },
      { id: "ses-2", metadata: {} },
    ]);
    fixture.ctx.options = NAMED(forgejo.url);
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        await register(fixture, {
          kind: "pr-ci",
          repo: "acme/widgets",
          ref: "43",
        });
        const second = await register(
          fixture,
          { kind: "pr-ci", repo: "acme/widgets", ref: "43" },
          "ses-2",
        );
        assert.equal(second.existing, false, "the lanes live in parallel");
        await settle(40);
        assert.equal(fixture.mails.length, 0);

        // The run's verdict: two different sessions watching the same
        // pull request each get their own wake — a wake to one lane is
        // not a wake to the other.
        state.runs.set(
          18197,
          makeRun({
            id: 18197,
            index_in_repo: 62,
            status: "success",
            commit_sha: SHA_ONE,
          }),
        );
        await waitFor(() => fixture.mails.length === 2);
        assert.deepEqual(fixture.mails.map((mail) => mail.sessionID).sort(), [
          "ses-1",
          "ses-2",
        ]);
        await settle(60);
        assert.equal(fixture.mails.length, 2);
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});

test("the close ends the composite with one terminal mail and the row dissolves", async () => {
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
        const reply = await register(fixture, {
          kind: "pr-ci",
          repo: "acme/widgets",
          ref: "43",
        });
        await settle(60);
        assert.equal(fixture.mails.length, 0, "no CI, no wake");
        state.prStates.set("43", {
          state: "closed",
          merged: true,
          merged_at: "2026-12-04T23:00:00Z",
          closed_at: "2026-12-04T23:00:00Z",
        });
        await waitFor(() => fixture.mails.length === 1);
        assert.ok(
          fixture.mails[0].text.includes(
            "PR acme/widgets#43 closed: merged at 2026-12-04T23:00:00Z",
          ),
          fixture.mails[0].text,
        );
        await settle(60);
        assert.equal(
          stampedWatches(fixture, "ses-1").filter((row) => row.id === reply.id)
            .length,
          0,
          "the watch dissolved",
        );
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});

test("a register whose record answers 404 refuses named", async () => {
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
        await assert.rejects(
          register(fixture, { kind: "pr-ci", repo: "acme/widgets", ref: "43" }),
          /HTTP 404.*the pull request is absent on the configured forge host/s,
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

// The webhook half of the lane (review 23627): the queue's delivery is
// taken by whichever watch polls first, and the other's REST read
// builds the same event in the second id form. One mail either way.

type IngestQueue = {
  push: (repo: string, entry: unknown) => void;
};

const ingestOf = (fixture: ReturnType<typeof fakeContext>): IngestQueue =>
  (fixture as unknown as { ingest: IngestQueue }).ingest;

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
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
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
    });
  } finally {
    await forgejo.close();
  }
});

test("a lane's webhook-delivered verdict wakes once when the composite takes the delivery first", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    state.prHeads.set("43", SHA_ONE);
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
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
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
    });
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
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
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
    });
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
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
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
    });
  } finally {
    await forgejo.close();
  }
});
