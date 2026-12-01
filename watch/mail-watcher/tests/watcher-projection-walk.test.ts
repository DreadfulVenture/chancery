// The projection suite's walk scenarios, split from the
// mail-watcher-projection suite (PRJ-582).

import test from "node:test";
import assert from "node:assert/strict";
import {
  boot,
  callsOf,
  captureErrors,
  fakeContext,
  fixtureOptions,
  makePr,
  mcpState,
  newDb,
  openReader,
  plain,
  settle,
  startForgejo,
  waitFor,
} from "./projection-suite.ts";

test("a walk that cannot finish keeps the repo's rows and says why", async () => {
  const state = mcpState();
  const many = Array.from({ length: 55 }, (_, i) =>
    makePr({ index: i + 1, title: `pr ${i + 1}` }),
  );
  state.repos.set("acme/widgets", many);
  const forgejo = await startForgejo(state);
  const dbPath = newDb();
  try {
    const fixture = fakeContext(
      [{ id: "ses-1", metadata: {} }],
      fixtureOptions(dbPath, forgejo.url),
    );
    const cleanup = await boot(fixture);
    try {
      await fixture.tools
        .get("watcher_register")!
        .execute(
          { kind: "pr-reviews", repo: "acme/widgets", ref: "1" },
          { sessionID: "ses-1" },
        );
      const reader = openReader(dbPath);
      await waitFor(
        () => reader.rows("select count(*) as n from pr_state")[0]?.n === 55,
      );
      // Page 2's read breaks: the walk refuses, the board keeps its
      // 55 rows, and the reason lands once.
      state.listPagesFails = new Set([2]);
      const logged = await captureErrors(async () => {
        await settle(60);
      });
      assert.equal(reader.rows("select count(*) as n from pr_state")[0].n, 55);
      const refusals = logged.filter((line) =>
        line.includes("the open-pr list read failed on page 2"),
      );
      assert.equal(refusals.length, 1, logged.join("\n"));
      // The walk recovers: the mirror lands Forgejo's current answer.
      state.listPagesFails = new Set();
      state.repos.set(
        "acme/widgets",
        many.map((pr) =>
          pr.index === 1 ? makePr({ index: 1, title: "titled later" }) : pr,
        ),
      );
      await waitFor(
        () =>
          (reader.rows("select title from pr_state where pr = 1")[0] as any)
            ?.title === "titled later",
      );
      assert.equal(reader.rows("select count(*) as n from pr_state")[0].n, 55);
    } finally {
      await cleanup?.();
    }
  } finally {
    await forgejo.close();
  }
});
test("two open prs sharing a head keep that head's status rows once, named by the first pr", async () => {
  const state = mcpState();
  const shared = `shared${"5".repeat(34)}`;
  state.repos.set("acme/widgets", [
    makePr({
      index: 46,
      headSha: shared,
      statuses: [
        { context: "ci/one", state: "success" },
        { context: "ci/two", state: "failure" },
      ],
    }),
    makePr({ index: 47, headSha: shared }),
  ]);
  const forgejo = await startForgejo(state);
  const dbPath = newDb();
  try {
    const fixture = fakeContext(
      [{ id: "ses-1", metadata: {} }],
      fixtureOptions(dbPath, forgejo.url),
    );
    const cleanup = await boot(fixture);
    try {
      await fixture.tools
        .get("watcher_register")!
        .execute(
          { kind: "pr-reviews", repo: "acme/widgets", ref: "46" },
          { sessionID: "ses-1" },
        );
      const reader = openReader(dbPath);
      await waitFor(
        () => reader.rows("select count(*) as n from pr_state")[0]?.n === 2,
      );
      assert.deepEqual(
        plain(
          reader.rows(
            "select pr, sha, context, state from ci_log order by context",
          ),
        ),
        [
          { pr: 46, sha: shared, context: "ci/one", state: "success" },
          { pr: 46, sha: shared, context: "ci/two", state: "failure" },
        ],
      );
    } finally {
      await cleanup?.();
    }
  } finally {
    await forgejo.close();
  }
});
test("a reviews page that fills its limit refuses that pr's write", async () => {
  const state = mcpState();
  const review = (id: number): ReviewSpec => ({
    id,
    reviewer: `reviewer ${id}`,
    state: "APPROVED",
    submittedAt: "2026-11-18T01:00:00Z",
  });
  state.repos.set("acme/widgets", [
    makePr({
      index: 48,
      reviews: [review(1), review(2), review(3)],
    }),
  ]);
  const forgejo = await startForgejo(state);
  const dbPath = newDb();
  try {
    const fixture = fakeContext(
      [{ id: "ses-1", metadata: {} }],
      fixtureOptions(dbPath, forgejo.url),
    );
    const cleanup = await boot(fixture);
    try {
      await fixture.tools
        .get("watcher_register")!
        .execute(
          { kind: "pr-reviews", repo: "acme/widgets", ref: "48" },
          { sessionID: "ses-1" },
        );
      const reader = openReader(dbPath);
      await waitFor(
        () => reader.rows("select count(*) as n from review_log")[0]?.n === 3,
      );
      // The pr grows past the page: the read answers a full page of 50,
      // the write refuses (older pages may follow that the wake's
      // one-read budget never chases), and the pr's rows keep theirs.
      state.repos.set("acme/widgets", [
        makePr({
          index: 48,
          reviews: Array.from({ length: 51 }, (_, i) => review(i + 1)),
        }),
      ]);
      const logged = await captureErrors(async () => {
        await settle(60);
      });
      assert.equal(reader.rows("select count(*) as n from review_log")[0].n, 3);
      const refusals = logged.filter((line) =>
        line.includes(
          "the reviews answer for acme/widgets#48 filled its page of 50",
        ),
      );
      assert.equal(refusals.length, 1, logged.join("\n"));
      // The pr shrinks back under the page: the write replaces again.
      state.repos.set("acme/widgets", [
        makePr({ index: 48, reviews: [review(1), review(2), review(3)] }),
      ]);
      await settle(60);
      assert.equal(reader.rows("select count(*) as n from review_log")[0].n, 3);
    } finally {
      await cleanup?.();
    }
  } finally {
    await forgejo.close();
  }
});
test("a status page that fills its limit refuses that sha's write", async () => {
  const state = mcpState();
  const leaf = (i: number) => ({ context: `ctx-${i}`, state: "success" });
  const sha = `s49${"9".repeat(36)}`;
  state.repos.set("acme/widgets", [
    makePr({ index: 49, headSha: sha, statuses: [leaf(1), leaf(2)] }),
  ]);
  const forgejo = await startForgejo(state);
  const dbPath = newDb();
  try {
    const fixture = fakeContext(
      [{ id: "ses-1", metadata: {} }],
      fixtureOptions(dbPath, forgejo.url),
    );
    const cleanup = await boot(fixture);
    try {
      await fixture.tools
        .get("watcher_register")!
        .execute(
          { kind: "pr-reviews", repo: "acme/widgets", ref: "49" },
          { sessionID: "ses-1" },
        );
      const reader = openReader(dbPath);
      await waitFor(
        () => reader.rows("select count(*) as n from ci_log")[0]?.n === 2,
      );
      // The sha grows past the page: the write refuses and the sha's
      // rows keep theirs.
      state.repos.set("acme/widgets", [
        makePr({
          index: 49,
          headSha: sha,
          statuses: Array.from({ length: 51 }, (_, i) => leaf(i + 1)),
        }),
      ]);
      const logged = await captureErrors(async () => {
        await settle(60);
      });
      assert.equal(reader.rows("select count(*) as n from ci_log")[0].n, 2);
      const refusals = logged.filter((line) =>
        line.includes(
          `the commit-status answer for ${sha} filled its page of 50`,
        ),
      );
      assert.equal(refusals.length, 1, logged.join("\n"));
      // Under the page again: the write replaces.
      state.repos.set("acme/widgets", [
        makePr({ index: 49, headSha: sha, statuses: [leaf(1), leaf(2)] }),
      ]);
      await settle(60);
      assert.equal(reader.rows("select count(*) as n from ci_log")[0].n, 2);
    } finally {
      await cleanup?.();
    }
  } finally {
    await forgejo.close();
  }
});
test("a pr the list drops but Forgejo calls open keeps its row with a fresh stamp", async () => {
  const state = mcpState();
  state.repos.set("acme/widgets", [
    makePr({ index: 43 }),
    makePr({ index: 44, title: "still open" }),
  ]);
  const forgejo = await startForgejo(state);
  const dbPath = newDb();
  try {
    const fixture = fakeContext(
      [{ id: "ses-1", metadata: {} }],
      fixtureOptions(dbPath, forgejo.url),
    );
    const cleanup = await boot(fixture);
    try {
      await fixture.tools
        .get("watcher_register")!
        .execute(
          { kind: "pr-reviews", repo: "acme/widgets", ref: "43" },
          { sessionID: "ses-1" },
        );
      const reader = openReader(dbPath);
      await waitFor(
        () => reader.rows("select count(*) as n from pr_state")[0]?.n === 2,
      );
      const stampedAt = (
        reader.rows("select synced_at from pr_state where pr = 44")[0] as any
      ).synced_at;
      // The list stops naming 44 while the direct read still says open —
      // an API race, a paging artifact: the row keeps, freshly stamped,
      // and the pass says so.
      state.repos.set("acme/widgets", [makePr({ index: 43 })]);
      state.records.set(44, { state: "open" });
      const logged = await captureErrors(async () => {
        await settle(60);
      });
      const kept = plain(
        reader.rows(
          "select pr, state, synced_at from pr_state where pr = 44",
        )[0],
      ) as any;
      assert.equal(kept.pr, 44);
      assert.equal(kept.state, "open");
      assert.ok(Date.parse(kept.synced_at) > Date.parse(stampedAt));
      // Each pass that re-observes the artifact says so; at least the
      // first one landed.
      assert.ok(
        logged.filter((line) =>
          line.includes(
            "does not name pr 44, but the direct read says it is open",
          ),
        ).length >= 1,
        logged.join("\n"),
      );
    } finally {
      await cleanup?.();
    }
  } finally {
    await forgejo.close();
  }
});
test("a pr the direct read finds merged closes in the projection with its mergedAt set", async () => {
  const state = mcpState();
  state.repos.set("acme/widgets", [
    makePr({ index: 43 }),
    makePr({ index: 44, title: "to merge" }),
  ]);
  const forgejo = await startForgejo(state);
  const dbPath = newDb();
  try {
    const fixture = fakeContext(
      [{ id: "ses-1", metadata: {} }],
      fixtureOptions(dbPath, forgejo.url),
    );
    const cleanup = await boot(fixture);
    try {
      await fixture.tools
        .get("watcher_register")!
        .execute(
          { kind: "pr-reviews", repo: "acme/widgets", ref: "43" },
          { sessionID: "ses-1" },
        );
      const reader = openReader(dbPath);
      await waitFor(
        () => reader.rows("select count(*) as n from pr_state")[0]?.n === 2,
      );
      // The list stops naming 44; the direct read says merged: the row
      // closes in place, carrying the terminal state and timestamps.
      state.repos.set("acme/widgets", [makePr({ index: 43 })]);
      state.records.set(44, {
        state: "closed",
        merged: true,
        mergedAt: "2026-11-18T06:00:00Z",
        closedAt: "2026-11-18T06:00:00Z",
      });
      await waitFor(
        () =>
          (reader.rows("select state from pr_state where pr = 44")[0] as any)
            ?.state === "closed",
      );
      const closed = plain(
        reader.rows(
          "select pr, state, merged_at, closed_at, synced_at from pr_state where pr = 44",
        )[0],
      ) as any;
      assert.equal(closed.pr, 44);
      assert.equal(closed.state, "closed");
      assert.equal(closed.merged_at, "2026-11-18T06:00:00Z");
      assert.equal(closed.closed_at, "2026-11-18T06:00:00Z");
      // Closed is final: the sweep never re-sweeps it, and no further
      // direct read for the pr follows.
      const directReads = callsOf(state, "/pulls/44");
      await settle(60);
      assert.equal(callsOf(state, "/pulls/44"), directReads);
    } finally {
      await cleanup?.();
    }
  } finally {
    await forgejo.close();
  }
});
test("a pr the direct read finds gone is removed with its rows", async () => {
  const state = mcpState();
  const sha = `s44${"4".repeat(36)}`;
  state.repos.set("acme/widgets", [
    makePr({ index: 43 }),
    makePr({
      index: 44,
      headSha: sha,
      reviews: [
        {
          id: 170,
          reviewer: "zenigata",
          state: "APPROVED",
          submittedAt: "2026-11-18T01:00:00Z",
        },
      ],
      statuses: [{ context: "ci/test", state: "success" }],
    }),
  ]);
  const forgejo = await startForgejo(state);
  const dbPath = newDb();
  try {
    const fixture = fakeContext(
      [{ id: "ses-1", metadata: {} }],
      fixtureOptions(dbPath, forgejo.url),
    );
    const cleanup = await boot(fixture);
    try {
      await fixture.tools
        .get("watcher_register")!
        .execute(
          { kind: "pr-reviews", repo: "acme/widgets", ref: "43" },
          { sessionID: "ses-1" },
        );
      const reader = openReader(dbPath);
      await waitFor(
        () => reader.rows("select count(*) as n from review_log")[0]?.n === 1,
      );
      // The list stops naming 44 and the direct read 404s: the pr is
      // gone from Forgejo, and every row of it leaves.
      state.repos.set("acme/widgets", [makePr({ index: 43 })]);
      state.records.set(44, { notFound: true });
      await waitFor(
        () =>
          reader.rows("select count(*) as n from pr_state where pr = 44")[0]
            ?.n === 0,
      );
      assert.equal(
        reader.rows("select count(*) as n from review_log where pr = 44")[0].n,
        0,
      );
      assert.equal(
        reader.rows("select count(*) as n from ci_log where sha = ?", sha)[0].n,
        0,
      );
      assert.equal(reader.rows("select count(*) as n from pr_state")[0].n, 1);
    } finally {
      await cleanup?.();
    }
  } finally {
    await forgejo.close();
  }
});
test("a repo whose walk refuses keeps its review rows and reads no PR directly", async () => {
  const state = mcpState();
  const sha = `s43${"3".repeat(36)}`;
  state.repos.set("acme/widgets", [
    makePr({
      index: 43,
      headSha: sha,
      reviews: [
        {
          id: 163,
          reviewer: "zenigata",
          state: "APPROVED",
          submittedAt: "2026-11-18T01:00:00Z",
        },
      ],
      statuses: [{ context: "ci/test", state: "success" }],
    }),
  ]);
  const forgejo = await startForgejo(state);
  const dbPath = newDb();
  try {
    const fixture = fakeContext(
      [{ id: "ses-1", metadata: {} }],
      fixtureOptions(dbPath, forgejo.url),
    );
    const cleanup = await boot(fixture);
    try {
      await fixture.tools
        .get("watcher_register")!
        .execute(
          { kind: "pr-reviews", repo: "acme/widgets", ref: "43" },
          { sessionID: "ses-1" },
        );
      const reader = openReader(dbPath);
      await waitFor(
        () => reader.rows("select count(*) as n from review_log")[0]?.n === 1,
      );
      // The wire carried the open filter (verified live by the
      // operator: the deployed route's x-total-count answers the open
      // set, not every PR ever).
      assert.ok(
        state.calls.some(
          (call) =>
            call.path === "/api/v1/repos/acme/widgets/pulls" &&
            call.query.state === "open",
        ),
        JSON.stringify(state.calls.slice(0, 3)),
      );
      // The walk refuses (the repo's route answers wrong — deleted,
      // renamed, token scope lost): the sweep skips, nothing retires,
      // and no direct read fires — the per-PR reads would only pile up
      // against an unreadable repo.
      state.listFails = true;
      const directReads = () =>
        state.calls.filter((call) => /\/pulls\/\d+$/.test(call.path)).length;
      const before = {
        reviews: plain(reader.rows("select count(*) as n from review_log"))[0]
          .n,
        direct: directReads(),
      };
      const logged = await captureErrors(async () => {
        await settle(60);
      });
      assert.equal(
        plain(reader.rows("select count(*) as n from review_log"))[0].n,
        before.reviews,
        "the review rows keep theirs",
      );
      assert.equal(
        plain(reader.rows("select count(*) as n from pr_state"))[0].n,
        1,
      );
      assert.equal(directReads(), before.direct, "no direct read ran");
      assert.equal(
        logged.filter((line) => line.includes("the open-pr list read failed"))
          .length,
        1,
        logged.join("\n"),
      );
      // The walk recovers: the mirror catches up.
      state.listFails = false;
      await waitFor(
        () =>
          (reader.rows("select title from pr_state")[0] as any)?.title ===
          "pr 43 change",
      );
      assert.equal(reader.rows("select count(*) as n from review_log")[0].n, 1);
    } finally {
      await cleanup?.();
    }
  } finally {
    await forgejo.close();
  }
});
