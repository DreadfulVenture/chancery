// The watcher suite's scheduled-merge scenarios (DV-787): the operator's
// scheduled-merge state rides the issue timeline's
// `pull_scheduled_merge` rows, and the pr and pr-ci watches wake once
// per scheduled merge (and again after a cancel) — never while the merge is unchosen, never
// for the backlog a register already carries. The fake's timeline route
// answers the fixture rows the live surface's shape carries.

import test from "node:test";
import assert from "node:assert/strict";
import {
  NAMED,
  boot,
  fakeContext,
  forgejoState,
  settle,
  stampedWatches,
  startForgejo,
  waitFor,
  withEnv,
} from "./watcher-suite.ts";
import type { TimelineFixture } from "./watcher-suite.ts";
import {
  BASE,
  CANCELLED,
  SCHEDULED,
  SHA,
  capLines,
  fillerRows,
  register,
  scheduledMails,
} from "./scheduled-merge-helpers.ts";

test("a pr watch wakes once when the pull request is scheduled to auto merge, with the scheduler and the timestamp", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    state.prHeads.set("43", SHA);
    state.prBases.set("43", BASE);
    // The timeline carries a push and a review request before the schedule —
    // the rows the scheduled-merge read passes over.
    state.timeline.set("43", [
      { id: 800, type: "pull_push", createdAt: "2026-12-09T04:00:00Z" },
      {
        id: 801,
        type: "review_request",
        user: "grace",
        createdAt: "2026-12-09T04:05:00Z",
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
          kind: "pr",
          repo: "acme/widgets",
          ref: "43",
        });
        assert.equal(reply.ok, true);
        await settle(60);
        assert.equal(
          fixture.mails.length,
          0,
          "a PR with no scheduled merge says nothing",
        );

        // The operator schedules the merge: one timeline row, one wake.
        state.timeline.set("43", [
          ...state.timeline.get("43")!,
          {
            id: 900,
            type: SCHEDULED,
            user: "grace",
            createdAt: "2026-12-09T05:20:27Z",
          },
        ]);
        await waitFor(() => fixture.mails.length === 1);
        const mail = fixture.mails[0];
        assert.equal(mail.sessionID, "ses-1");
        assert.ok(mail.text.includes("Forgejo mail — watch merge scheduled"));
        assert.ok(
          mail.text.includes(
            "PR acme/widgets#43 scheduled to auto merge when checks succeed by grace at 2026-12-09T05:20:27Z",
          ),
          mail.text,
        );

        // The marker rides the row id, prefixed, and the delivery
        // carried the read's floor: the second pass wakes nothing.
        const row = stampedWatches(fixture, "ses-1").find(
          (candidate) => candidate.kind === "pr",
        )!;
        assert.ok(Object.keys(row.delivered).includes("scheduled-900"));
        assert.ok(
          Object.keys(row.delivered).includes(
            "scheduled-since-2026-12-09T05:20:27Z",
          ),
        );
        await settle(60);
        assert.equal(fixture.mails.length, 1, "one wake per scheduled merge");
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});

test("a cancel says nothing and a re-schedule wakes again", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    state.prHeads.set("43", SHA);
    state.prBases.set("43", BASE);
    // The register's read bounds the leg: the timeline it saw stamps
    // the floor, and the schedules that land after it wake.
    state.timeline.set("43", [
      { id: 800, type: "pull_push", createdAt: "2026-12-09T04:00:00Z" },
    ]);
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
        await settle(60);
        assert.equal(fixture.mails.length, 0);

        // The first schedule wakes once.
        state.timeline.set("43", [
          {
            id: 900,
            type: SCHEDULED,
            user: "grace",
            createdAt: "2026-12-09T05:20:27Z",
          },
        ]);
        await waitFor(() => fixture.mails.length === 1);

        // The cancel: a cancel row lands and the pass reads past it —
        // no wake for the cancel, the wake is per scheduled row.
        state.timeline.set("43", [
          ...state.timeline.get("43")!,
          { id: 901, type: CANCELLED, createdAt: "2026-12-09T06:00:00Z" },
        ]);
        await settle(60);
        assert.equal(fixture.mails.length, 1, "the cancel itself wakes nobody");

        // The re-schedule: a new scheduled row, a second wake.
        state.timeline.set("43", [
          ...state.timeline.get("43")!,
          {
            id: 902,
            type: SCHEDULED,
            user: "grace",
            createdAt: "2026-12-09T06:05:00Z",
          },
        ]);
        await waitFor(() => fixture.mails.length === 2);
        assert.ok(
          fixture.mails[1].text.includes("by grace at 2026-12-09T06:05:00Z"),
          fixture.mails[1].text,
        );
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});

test("a pull request with no scheduled merge says nothing, however the timeline moves", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    state.prHeads.set("43", SHA);
    state.prBases.set("43", BASE);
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
        // Pushes, a review, and even a cancel row land — the pull
        // request was never scheduled, so no scheduled marker, no wake.
        state.timeline.set("43", [
          { id: 800, type: "pull_push", createdAt: "2026-12-09T04:00:00Z" },
          {
            id: 801,
            type: "comment",
            user: "grace",
            createdAt: "2026-12-09T04:30:00Z",
          },
          { id: 901, type: CANCELLED, createdAt: "2026-12-09T06:00:00Z" },
        ]);
        await settle(60);
        assert.equal(fixture.mails.length, 0);
        const row = stampedWatches(fixture, "ses-1").find(
          (candidate) => candidate.kind === "pr",
        )!;
        const scheduledMarkers = Object.keys(row.delivered).filter((key) =>
          /^scheduled-\d/.test(key),
        );
        assert.deepEqual(scheduledMarkers, []);
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});

test("the register baseline spends the scheduled merges the PR already carries, pr and pr-ci alike", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    state.prHeads.set("43", SHA);
    state.prBases.set("43", BASE);
    state.prHeads.set("44", SHA);
    state.prBases.set("44", BASE);
    // The schedule predates both watches: it is the backlog, spent silently.
    state.timeline.set("43", [
      {
        id: 900,
        type: SCHEDULED,
        user: "grace",
        createdAt: "2026-12-09T05:20:27Z",
      },
    ]);
    state.timeline.set("44", [
      {
        id: 910,
        type: SCHEDULED,
        user: "grace",
        createdAt: "2026-12-09T05:20:27Z",
      },
    ]);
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
          ref: "44",
        });
        await settle(60);
        assert.equal(fixture.mails.length, 0, "the backlog never wakes");
        const rows = stampedWatches(fixture, "ses-1");
        const pr = rows.find((candidate) => candidate.kind === "pr")!;
        assert.ok(Object.keys(pr.delivered).includes("scheduled-900"));
        assert.ok(
          Object.keys(pr.delivered).some((key) =>
            key.startsWith("scheduled-since-"),
          ),
          "the baseline carries the read's floor",
        );
        const composite = rows.find((candidate) => candidate.kind === "pr-ci")!;
        assert.ok(Object.keys(composite.delivered).includes("scheduled-910"));
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});

test("a session holding the pr watch and the pr-ci watch on the same pull request gets one scheduled-merge wake", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    state.prHeads.set("43", SHA);
    state.prBases.set("43", BASE);
    // The register's read bounds the leg on both rows: the timeline it
    // saw stamps each watch's floor, and the schedule after it wakes.
    state.timeline.set("43", [
      { id: 800, type: "pull_push", createdAt: "2026-12-09T04:00:00Z" },
    ]);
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
        await settle(60);
        assert.equal(fixture.mails.length, 0);

        // Both watches read the same scheduled row: the lane dedup delivers
        // it once — the second watch marks the same event spent.
        state.timeline.set("43", [
          {
            id: 900,
            type: SCHEDULED,
            user: "grace",
            createdAt: "2026-12-09T05:20:27Z",
          },
        ]);
        await waitFor(() => scheduledMails(fixture).length === 1);
        await settle(60);
        assert.equal(scheduledMails(fixture).length, 1, "one wake per session");
        const rows = stampedWatches(fixture, "ses-1");
        const pr = rows.find((candidate) => candidate.kind === "pr")!;
        const composite = rows.find((candidate) => candidate.kind === "pr-ci")!;
        assert.ok(Object.keys(pr.delivered).includes("scheduled-900"));
        assert.ok(
          Object.keys(composite.delivered).includes("scheduled-900"),
          "the deduped watch still carries its own marker",
        );
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});

test("the walk reads past a short page: a scheduled row past the first page's short answer still wakes", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    state.prHeads.set("43", SHA);
    state.prBases.set("43", BASE);
    // The register floor rides the push row's time; the rows after it
    // are the reach the walk must cover.
    state.timeline.set("43", [
      { id: 800, type: "pull_push", createdAt: "2026-12-09T04:00:00Z" },
    ]);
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
        await settle(60);
        assert.equal(fixture.mails.length, 0);

        // The deployed forge's shape: pages run over a join-superset and
        // drop rows past its cap, so page one answers short while the
        // rows continue — the clamp makes 32 the page's yield, and the
        // scheduled row sits at the 35th row past the floor.
        state.timelineClamp = 32;
        const filler: TimelineFixture[] = [];
        for (let n = 1; n <= 33; n += 1) {
          filler.push({
            id: 850 + n,
            type: "pull_push",
            createdAt: `2026-12-09T04:${String(n).padStart(2, "0")}:00Z`,
          });
        }
        state.timeline.set("43", [
          ...state.timeline.get("43")!,
          ...filler,
          {
            id: 900,
            type: SCHEDULED,
            user: "grace",
            createdAt: "2026-12-09T05:20:27Z",
          },
        ]);
        await waitFor(() => scheduledMails(fixture).length === 1);

        // The pages the waking pass walked: the short first page, then
        // the row's page — the walk did not stop at the short page.
        const pages = state.calls
          .filter((call) => call.path.endsWith("/timeline"))
          .map((call) => Number(call.query.page));
        assert.ok(pages.includes(2), JSON.stringify(pages));
        const row = stampedWatches(fixture, "ses-1").find(
          (candidate) => candidate.kind === "pr",
        )!;
        assert.ok(Object.keys(row.delivered).includes("scheduled-900"));
        assert.ok(
          Object.keys(row.delivered).includes(
            "scheduled-since-2026-12-09T05:20:27Z",
          ),
        );
        assert.ok(
          !Object.keys(row.delivered).includes(
            "scheduled-since-2026-12-09T04:00:00Z",
          ),
          "the write dropped the previous floor marker",
        );
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});

test("a past-end page answers null and the walk ends there, the register reads it", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    state.prHeads.set("43", SHA);
    state.prBases.set("43", BASE);
    state.timeline.set("43", [
      { id: 800, type: "pull_push", createdAt: "2026-12-09T04:00:00Z" },
    ]);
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
        await settle(60);
        // The register's walk ran past its one row into the null
        // past-end page and read it as the end — not a failed read, so
        // the row stamped settled, never baseline-pending.
        const row = stampedWatches(fixture, "ses-1").find(
          (candidate) => candidate.kind === "pr",
        )!;
        assert.equal(
          row.baseline,
          undefined,
          "the null past-end page is the walk's end, not a failed read",
        );
        assert.equal(fixture.mails.length, 0);

        state.timeline.set("43", [
          ...state.timeline.get("43")!,
          {
            id: 900,
            type: SCHEDULED,
            user: "grace",
            createdAt: "2026-12-09T05:20:27Z",
          },
        ]);
        await waitFor(() => scheduledMails(fixture).length === 1);
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});

test("a failed timeline read in a baseline-pending pass holds the row pending", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    state.prHeads.set("43", SHA);
    state.prBases.set("43", BASE);
    // The schedule predates the watch: the register's baseline read
    // would spend it — this test breaks that read.
    state.timeline.set("43", [
      {
        id: 900,
        type: SCHEDULED,
        user: "grace",
        createdAt: "2026-12-09T05:20:27Z",
      },
    ]);
    state.fail.add("timeline");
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
        const row = stampedWatches(fixture, "ses-1").find(
          (candidate) => candidate.kind === "pr",
        )!;
        assert.equal(
          row.baseline,
          "pending",
          "the register's failed baseline read left the row pending",
        );
        await settle(60);
        // The pending pass's timeline read fails the same way: the row
        // holds — the baseline never spends without the backlog beside
        // it, and nothing wakes.
        assert.equal(
          stampedWatches(fixture, "ses-1").find(
            (candidate) => candidate.kind === "pr",
          )!.baseline,
          "pending",
        );
        assert.equal(fixture.mails.length, 0);

        // The read heals: the next pending pass spends the base
        // baseline and the floor together — the floor rides the
        // register time, so the pre-register schedule sits behind it,
        // bounded out of every later read. The register's promise
        // (the backlog never waking whatever the timing) holds.
        state.fail.delete("timeline");
        await settle(120);
        const healed = stampedWatches(fixture, "ses-1").find(
          (candidate) => candidate.kind === "pr",
        )!;
        assert.equal(healed.baseline, undefined);
        assert.ok(
          Object.keys(healed.delivered).some((key) =>
            key.startsWith("scheduled-since-"),
          ),
          "the pending spend carried the read's floor",
        );
        assert.ok(
          !Object.keys(healed.delivered).includes("scheduled-900"),
          "the pre-register schedule is behind the floor, never read, never spent",
        );
        assert.equal(fixture.mails.length, 0, "the backlog never wakes");
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});

test("the delivery advances the read's floor in the home the poll consults", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    state.prHeads.set("43", SHA);
    state.prBases.set("43", BASE);
    state.timeline.set("43", [
      { id: 800, type: "pull_push", createdAt: "2026-12-09T04:00:00Z" },
    ]);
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
        state.timeline.set("43", [
          ...state.timeline.get("43")!,
          {
            id: 900,
            type: SCHEDULED,
            user: "grace",
            createdAt: "2026-12-09T05:20:27Z",
          },
        ]);
        await waitFor(() => scheduledMails(fixture).length === 1);

        // The poll's floor read walks the in-memory map the delivery's
        // annotate wrote: the pass after the wake bounds its read with
        // the delivered row's timestamp, the map's own floor — the
        // write landed in the home the read consults.
        await waitFor(() => {
          const timelineCalls = state.calls.filter((call) =>
            call.path.endsWith("/timeline"),
          );
          const last = timelineCalls[timelineCalls.length - 1];
          return last?.query.since === "2026-12-09T05:20:27Z";
        });
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});

test("a failed stamp write leaves the read's floor where it was, and the retry still wakes", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    state.prHeads.set("43", SHA);
    state.prBases.set("43", BASE);
    state.timeline.set("43", [
      { id: 800, type: "pull_push", createdAt: "2026-12-09T04:00:00Z" },
    ]);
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
        await settle(60);
        assert.equal(fixture.mails.length, 0);

        // The stamp write fails without applying on every write while
        // the fault is active — the scheduled delivery's write and every
        // re-attempt the kernel makes against it (the second write
        // after the register's is the delivery's): the marker lands
        // nowhere, the mail is owed, and the read's floor stays where
        // the register left it.
        const realUpdate = fixture.ctx.session.update;
        let failing = true;
        fixture.ctx.session.update = async (input: never) => {
          if (failing) throw new Error("stamp write exploded");
          return realUpdate(input);
        };
        state.timeline.set("43", [
          ...state.timeline.get("43")!,
          {
            id: 900,
            type: SCHEDULED,
            user: "grace",
            createdAt: "2026-12-09T05:20:27Z",
          },
        ]);
        await settle(120);
        failing = false;
        assert.equal(
          fixture.mails.length,
          0,
          "the failed write mails nothing yet",
        );
        const row = stampedWatches(fixture, "ses-1").find(
          (candidate) => candidate.kind === "pr",
        )!;
        assert.ok(
          !Object.keys(row.delivered).includes("scheduled-900"),
          "the failed write spent nothing",
        );
        assert.ok(
          Object.keys(row.delivered).includes(
            "scheduled-since-2026-12-09T04:00:00Z",
          ),
          "the failed write left the register's floor standing",
        );

        // The retry pass bounds its read with the floor the failed
        // write left — the poll consults the home the write never
        // advanced — and delivers the owed wake once.
        const callsAtFailure = state.calls.length;
        await waitFor(() =>
          state.calls
            .slice(callsAtFailure)
            .some(
              (call) =>
                call.path.endsWith("/timeline") &&
                call.query.since === "2026-12-09T04:00:00Z",
            ),
        );
        await waitFor(() => scheduledMails(fixture).length === 1);
        await settle(60);
        assert.equal(
          scheduledMails(fixture).length,
          1,
          "the retry wakes once, not twice",
        );
        const healed = stampedWatches(fixture, "ses-1").find(
          (candidate) => candidate.kind === "pr",
        )!;
        assert.ok(Object.keys(healed.delivered).includes("scheduled-900"));
        assert.ok(
          Object.keys(healed.delivered).includes(
            "scheduled-since-2026-12-09T05:20:27Z",
          ),
        );
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});

test("a timeline read that answers a non-array body holds a baseline-pending row pending", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    state.prHeads.set("43", SHA);
    state.prBases.set("43", BASE);
    // The schedule predates the watch, and every timeline read answers
    // a 200 body that is not an array — the register's baseline read
    // cannot parse it, and neither can the pending pass's.
    state.timeline.set("43", [
      {
        id: 900,
        type: SCHEDULED,
        user: "grace",
        createdAt: "2026-12-09T05:20:27Z",
      },
    ]);
    state.timelineAnswer = { unexpected: "shape" };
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
        const row = stampedWatches(fixture, "ses-1").find(
          (candidate) => candidate.kind === "pr",
        )!;
        assert.equal(
          row.baseline,
          "pending",
          "the register's unreadable baseline read left the row pending",
        );
        await settle(60);
        // The pending pass's unparsed read throws through the same way
        // the failed one does: the row holds, the baseline never
        // spends without the backlog beside it.
        assert.equal(
          stampedWatches(fixture, "ses-1").find(
            (candidate) => candidate.kind === "pr",
          )!.baseline,
          "pending",
        );
        assert.equal(fixture.mails.length, 0);

        // The read heals: the next pending pass spends the base
        // baseline and the floor together, and the pre-register
        // schedule sits behind the floor — never read, never spent,
        // never waking.
        state.timelineAnswer = undefined;
        await settle(120);
        const healed = stampedWatches(fixture, "ses-1").find(
          (candidate) => candidate.kind === "pr",
        )!;
        assert.equal(healed.baseline, undefined);
        assert.ok(
          Object.keys(healed.delivered).some((key) =>
            key.startsWith("scheduled-since-"),
          ),
          "the pending spend carried the read's floor",
        );
        assert.ok(
          !Object.keys(healed.delivered).includes("scheduled-900"),
          "the pre-register schedule is behind the floor",
        );
        assert.equal(fixture.mails.length, 0, "the backlog never wakes");
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});

// The long-timeline fixtures and the cap journal's line counter live
// beside the other scheduled-merge fixtures in scheduled-merge-helpers.

test("a scheduled merge past the walk's page cap still wakes: the floor walks the window down across passes", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  const captured: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    captured.push(args.join(" "));
  };
  try {
    state.prHeads.set("43", SHA);
    state.prBases.set("43", BASE);
    state.timeline.set("43", [
      { id: 600, type: "pull_push", createdAt: "2026-12-09T00:30:00Z" },
    ]);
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
        await settle(60);
        assert.equal(fixture.mails.length, 0);

        // A window deeper than the walk's three-page budget: the clamp
        // makes 32 the page's yield, so the budget's three pages read
        // 96 of the 102 window rows — the scheduled merge sits past the
        // cut. The cap's extra read answers six more rows, so the walk
        // reads the whole window, journals the once-per-watch word, and
        // the wake's own delivery moves the floor to the timeline's
        // end.
        state.timelineClamp = 32;
        state.timeline.set("43", [
          ...state.timeline.get("43")!,
          ...fillerRows(100, "2026-12-09T00:30:00Z"),
          {
            id: 900,
            type: SCHEDULED,
            user: "grace",
            createdAt: "2026-12-09T05:20:27Z",
          },
        ]);
        await waitFor(() => scheduledMails(fixture).length === 1);
        assert.equal(
          capLines(captured),
          1,
          "the cap said its once-per-watch word",
        );

        // The resume point: the pass after the delivery bounds its read
        // with the floor the wake's own delivery committed — the
        // timeline's end.
        await waitFor(
          () =>
            state.calls.some(
              (call) =>
                call.path.endsWith("/timeline") &&
                call.query.since === "2026-12-09T05:20:27Z",
            ),
          4000,
        );
        const mail = scheduledMails(fixture)[0];
        assert.ok(
          mail.text.includes("by grace at 2026-12-09T05:20:27Z"),
          mail.text,
        );

        // The floor at rest: the wake's own delivery set it to the
        // timeline's newest row — the read's end, never past it.
        const row = stampedWatches(fixture, "ses-1").find(
          (candidate) => candidate.kind === "pr",
        )!;
        const floors = Object.keys(row.delivered).filter((key) =>
          key.startsWith("scheduled-since-"),
        );
        assert.deepEqual(floors, ["scheduled-since-2026-12-09T05:20:27Z"]);
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    console.error = original;
    await forgejo.close();
  }
});

test("the safety cap journals once and the floor never passes the rows the walk read", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  const captured: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    captured.push(args.join(" "));
  };
  try {
    state.prHeads.set("43", SHA);
    state.prBases.set("43", BASE);
    state.timeline.set("43", [
      { id: 600, type: "pull_push", createdAt: "2026-12-09T00:30:00Z" },
    ]);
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

        // A flood with no scheduled merge in it: every capped pass journals the
        // once-per-watch word and commits the read watermark, so the
        // walk eats the flood a window at a time until it reaches the
        // timeline's end — the floor lands there and never past it.
        state.timelineClamp = 32;
        state.timeline.set("43", [
          ...state.timeline.get("43")!,
          ...fillerRows(200, "2026-12-09T00:30:00Z"),
        ]);
        const endFloor = "scheduled-since-2026-12-09T03:50:00.000Z";
        // The predicate stays a plain boolean: waitFor swallows a
        // predicate's throws as not-held, and an assert riding inside
        // would report a generic timeout with the diff swallowed — the
        // assertions live outside, where a regression surfaces.
        await waitFor(() => {
          const row = stampedWatches(fixture, "ses-1").find(
            (candidate) => candidate.kind === "pr",
          )!;
          const floors = Object.keys(row.delivered).filter((key) =>
            key.startsWith("scheduled-since-"),
          );
          return capLines(captured) === 1 && floors.length === 1;
        }, 4000);
        await settle(120);
        assert.equal(capLines(captured), 1, "said once, not per pass");
        assert.equal(fixture.mails.length, 0, "a flood wakes nobody");
        const row = stampedWatches(fixture, "ses-1").find(
          (candidate) => candidate.kind === "pr",
        )!;
        assert.deepEqual(
          Object.keys(row.delivered).filter((key) =>
            key.startsWith("scheduled-since-"),
          ),
          [endFloor],
          "the floor sits at the timeline's end, never past what the walk read",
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
