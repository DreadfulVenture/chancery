// The scheduled-merge scenarios' fault-path and boundary pins (DV-787):
// the burst halt at a failed stamp write, the timestamp the floor never
// carries, and the window that exactly fills the walk's budget. The
// happy paths and the walk's shapes live in watcher-scheduled-merge.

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

test("a failed stamp write ends the burst: the sibling stays unspent and both wake on the retry", async () => {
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

        // Two scheduled rows land in one window, so one pass carries
        // both events: the burst's first write fails exactly once, and
        // the sibling's write would have succeeded after it. The burst
        // ends at the failure — the sibling's annotate can never plant
        // the floor past the failed row and bury its wake.
        const realUpdate = fixture.ctx.session.update;
        let faults = 1;
        fixture.ctx.session.update = async (input: never) => {
          if (faults > 0) {
            faults -= 1;
            throw new Error("stamp write exploded once");
          }
          return realUpdate(input);
        };
        state.timeline.set("43", [
          ...state.timeline.get("43")!,
          {
            id: 901,
            type: SCHEDULED,
            user: "grace",
            createdAt: "2026-12-09T05:20:27Z",
          },
          {
            id: 902,
            type: SCHEDULED,
            user: "grace",
            createdAt: "2026-12-09T05:25:00Z",
          },
        ]);

        // The retry pass re-derives both rows from the floor the failed
        // write left standing: one wake per scheduled row, both after
        // the fault.
        await waitFor(() => scheduledMails(fixture).length === 2, 8000);
        await settle(60);
        assert.equal(
          scheduledMails(fixture).length,
          2,
          "the failed row's wake is not buried: both rows wake",
        );
        const row = stampedWatches(fixture, "ses-1").find(
          (candidate) => candidate.kind === "pr",
        )!;
        assert.ok(Object.keys(row.delivered).includes("scheduled-901"));
        assert.ok(Object.keys(row.delivered).includes("scheduled-902"));
        assert.deepEqual(
          Object.keys(row.delivered).filter((key) =>
            key.startsWith("scheduled-since-"),
          ),
          ["scheduled-since-2026-12-09T05:25:00Z"],
          "the floor sits at the newest delivered row",
        );
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});

test("a row whose timestamp is not a date never pins the floor", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    state.prHeads.set("43", SHA);
    state.prBases.set("43", BASE);
    // A non-date created_at rides beside good rows in the register's
    // own baseline read: the row drops its timestamp at the boundary,
    // the floor commits from the newest good timestamp, and the read
    // never carries a malformed since.
    state.timeline.set("43", [
      { id: 810, type: "pull_push", createdAt: "not-a-date" },
      { id: 811, type: "pull_push", createdAt: "2026-12-09T04:10:00Z" },
      { id: 812, type: "pull_push", createdAt: "2026-12-09T04:20:00Z" },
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
        const row = stampedWatches(fixture, "ses-1").find(
          (candidate) => candidate.kind === "pr",
        )!;
        assert.deepEqual(
          Object.keys(row.delivered).filter((key) =>
            key.startsWith("scheduled-since-"),
          ),
          ["scheduled-since-2026-12-09T04:20:00Z"],
          "the floor is a date, never the garbage word",
        );

        // The leg keeps working: a scheduled merge after the floor
        // wakes, the read bounded by a since the forge can carry.
        state.timeline.set("43", [
          ...state.timeline.get("43")!,
          {
            id: 901,
            type: SCHEDULED,
            user: "grace",
            createdAt: "2026-12-09T04:30:00Z",
          },
        ]);
        await waitFor(() => scheduledMails(fixture).length === 1, 4000);
        await settle(60);
        assert.equal(scheduledMails(fixture).length, 1);
        const healed = stampedWatches(fixture, "ses-1").find(
          (candidate) => candidate.kind === "pr",
        )!;
        assert.ok(Object.keys(healed.delivered).includes("scheduled-901"));
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});

test("a window exactly the walk's budget reads to its end: the cap stays silent and the register spends", async () => {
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
    // Exactly TIMELINE_PAGES full pages of window: the walk's budget
    // holds to the row, and the extra read after the budget's last
    // page answers the empty end — not over budget, so the register's
    // baseline read neither throws nor journals.
    state.timelineClamp = 32;
    state.timeline.set("43", fillerRows(96, "2026-12-09T00:00:00Z"));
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
        const row = stampedWatches(fixture, "ses-1").find(
          (candidate) => candidate.kind === "pr",
        )!;
        assert.equal(
          row.baseline,
          undefined,
          "the window fit the budget: the register spent, never pended",
        );
        assert.deepEqual(
          Object.keys(row.delivered).filter((key) =>
            key.startsWith("scheduled-since-"),
          ),
          ["scheduled-since-2026-12-09T01:36:00.000Z"],
          "the floor sits at the window's newest row",
        );
        assert.equal(
          capLines(captured),
          0,
          "a window that was not over budget journals nothing",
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

test("a watch adopted before the leg's stamps spends its first read's scheduled rows silently", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    state.prHeads.set("43", SHA);
    state.prBases.set("43", BASE);
    // The pull request's scheduled-merge history predates the leg:
    // the timeline the adoption's first read walks carries scheduled
    // rows and a cancel row, and the persisted row the boot adopts is
    // the pre-feature stamp — the base marker, no floor, no scheduled
    // markers.
    state.timeline.set("43", [
      { id: 810, type: "pull_push", createdAt: "2026-12-09T04:00:00Z" },
      {
        id: 901,
        type: SCHEDULED,
        user: "grace",
        createdAt: "2026-12-09T05:20:27Z",
      },
      { id: 902, type: CANCELLED, createdAt: "2026-12-09T05:30:00Z" },
    ]);
    const fixture = fakeContext(
      [
        {
          id: "ses-1",
          metadata: {
            chancery: {
              watches: [
                {
                  id: "w-upgrade",
                  session: "ses-1",
                  kind: "pr",
                  repo: "acme/widgets",
                  ref: "43",
                  delivered: { [`base-${BASE}`]: true },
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
        await settle(120);
        assert.equal(
          fixture.mails.length,
          0,
          "the historical scheduled rows never wake, the upgrade's backlog rule",
        );
        const row = stampedWatches(fixture, "ses-1").find(
          (candidate) => candidate.kind === "pr",
        )!;
        assert.ok(
          Object.keys(row.delivered).includes("scheduled-901"),
          "the first read spent the scheduled backlog silently",
        );
        assert.deepEqual(
          Object.keys(row.delivered).filter((key) =>
            key.startsWith("scheduled-since-"),
          ),
          ["scheduled-since-2026-12-09T05:30:00Z"],
          "the floor plants at the newest row the first read saw",
        );

        // The leg's promise after the upgrade: a scheduled row that
        // arrives after the first read wakes, once.
        state.timeline.set("43", [
          ...state.timeline.get("43")!,
          {
            id: 903,
            type: SCHEDULED,
            user: "grace",
            createdAt: "2026-12-09T05:40:00Z",
          },
        ]);
        await waitFor(() => scheduledMails(fixture).length === 1, 4000);
        await settle(60);
        assert.equal(
          scheduledMails(fixture).length,
          1,
          "the first wake fires on a row that arrived after the leg's first read",
        );
        const healed = stampedWatches(fixture, "ses-1").find(
          (candidate) => candidate.kind === "pr",
        )!;
        assert.ok(Object.keys(healed.delivered).includes("scheduled-903"));
        assert.deepEqual(
          Object.keys(healed.delivered).filter((key) =>
            key.startsWith("scheduled-since-"),
          ),
          ["scheduled-since-2026-12-09T05:40:00Z"],
        );
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});

test("a timeline row that fails the boundary shape fails the read family", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    state.prHeads.set("43", SHA);
    state.prBases.set("43", BASE);
    // The schedule predates the watch, and one row in the timeline
    // carries no type — a shape the boundary cannot name. The read
    // family fails, the register stamps the row baseline-pending, and
    // the scheduled row behind the malformed one is never silently
    // dropped.
    state.timelineAnswer = [
      { id: 810, createdAt: "2026-12-09T04:00:00Z" },
      {
        id: 901,
        type: SCHEDULED,
        user: "grace",
        createdAt: "2026-12-09T05:20:27Z",
      },
    ];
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
          "the unreadable row fails the read, the register pends",
        );
        assert.equal(fixture.mails.length, 0);

        // The read heals: the pending pass spends the base baseline and
        // the floor together, and the pre-register schedule sits behind
        // that floor — never read, never spent, never waking. The
        // malformed row's failure never buries the schedule: the row
        // holds pending until a readable window arrives.
        state.timelineAnswer = undefined;
        state.timeline.set("43", [
          { id: 810, type: "pull_push", createdAt: "2026-12-09T04:00:00Z" },
          {
            id: 901,
            type: SCHEDULED,
            user: "grace",
            createdAt: "2026-12-09T05:20:27Z",
          },
        ]);
        await settle(120);
        const healed = stampedWatches(fixture, "ses-1").find(
          (candidate) => candidate.kind === "pr",
        )!;
        assert.equal(healed.baseline, undefined);
        assert.equal(fixture.mails.length, 0, "the backlog never wakes");
        assert.ok(
          !Object.keys(healed.delivered).includes("scheduled-901"),
          "the pre-register schedule is behind the floor",
        );
        assert.ok(
          Object.keys(healed.delivered).some((key) =>
            key.startsWith("scheduled-since-"),
          ),
          "the pending spend carried the read's floor",
        );

        // The settled shape the blocker named: a malformed row riding
        // the settled window fails the read, so the floor never
        // advances past it — the wake is late, never lost. A scheduled
        // row behind the malformed one wakes once the window reads
        // clean again.
        state.timelineAnswer = [
          { id: 905, type: "pull_push", createdAt: "2026-12-09T06:00:00Z" },
          { id: "not-a-row" },
        ];
        await settle(60);
        const held = stampedWatches(fixture, "ses-1").find(
          (candidate) => candidate.kind === "pr",
        )!;
        assert.deepEqual(
          Object.keys(held.delivered).filter((key) =>
            key.startsWith("scheduled-since-"),
          ),
          Object.keys(healed.delivered).filter((key) =>
            key.startsWith("scheduled-since-"),
          ),
          "the failed read moves no floor",
        );

        // The window reads clean again: the malformed row leaves, the
        // schedule that arrived behind it wakes once.
        state.timelineAnswer = undefined;
        state.timeline.set("43", [
          ...state.timeline.get("43")!,
          {
            id: 906,
            type: SCHEDULED,
            user: "grace",
            // A row that arrives after the floor the heal planted: the
            // register-time floor bounds the healed read, and the
            // schedule behind it (05:20:27) is the backlog's neighbor,
            // never read again.
            createdAt: new Date(Date.now() + 60_000).toISOString(),
          },
        ]);
        await waitFor(() => scheduledMails(fixture).length === 1, 4000);
        await settle(60);
        assert.equal(
          scheduledMails(fixture).length,
          1,
          "the schedule behind the malformed row wakes once the window reads clean",
        );
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});
