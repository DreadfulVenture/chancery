// The projection suite's sync scenarios, split from the
// mail-watcher-projection suite (PRJ-582).

import test from "node:test";
import assert from "node:assert/strict";
import {
  boot,
  callsOf,
  captureErrors,
  fakeContext,
  fixtureOptions,
  listCalls,
  makePr,
  mcpState,
  newDb,
  openReader,
  plain,
  settle,
  startForgejo,
  waitFor,
} from "./projection-suite.ts";

test("a pass mirrors Forgejo's open pull requests, their reviews, and their head statuses", async () => {
  const state = mcpState();
  const sha43 = `s43${"3".repeat(36)}`;
  const sha44 = `s44${"4".repeat(36)}`;
  state.repos.set("acme/widgets", [
    makePr({
      index: 43,
      title: "first change",
      headSha: sha43,
      reviews: [
        {
          id: 163,
          reviewer: "zenigata",
          state: "APPROVED",
          body: "looks right",
          submittedAt: "2026-11-18T01:00:00Z",
        },
      ],
      statuses: [
        { context: "ci/test", state: "success" },
        { context: "ci/lint", state: "success", description: "clean" },
      ],
    }),
    makePr({
      index: 44,
      title: "second change",
      headSha: sha44,
      draft: true,
      statuses: [{ context: "ci/test", state: "failure", flavor: "state" }],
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
        () => reader.rows("select count(*) as n from pr_state")[0]?.n === 2,
      );
      const prs = plain(
        reader.rows(
          "select repo, pr, head_sha, base_ref, title, state, draft, merged_at, closed_at, synced_at from pr_state order by pr",
        ),
      );
      assert.deepEqual(prs, [
        {
          repo: "acme/widgets",
          pr: 43,
          head_sha: sha43,
          base_ref: "main",
          title: "first change",
          state: "open",
          draft: 0,
          merged_at: null,
          closed_at: null,
          synced_at: (prs[0] as any).synced_at,
        },
        {
          repo: "acme/widgets",
          pr: 44,
          head_sha: sha44,
          base_ref: "main",
          title: "second change",
          state: "open",
          draft: 1,
          merged_at: null,
          closed_at: null,
          synced_at: (prs[1] as any).synced_at,
        },
      ]);
      const reviews = plain(
        reader.rows(
          "select repo, pr, review_id, reviewer, state, body, submitted_at from review_log",
        ),
      );
      assert.equal(reviews.length, 1);
      assert.deepEqual(reviews[0], {
        repo: "acme/widgets",
        pr: 43,
        review_id: 163,
        reviewer: "zenigata",
        state: "APPROVED",
        body: "looks right",
        submitted_at: "2026-11-18T01:00:00Z",
      });
      // Both status-leaf flavors — `status` and `state` — map to the
      // same column, each keyed by its context on the sha.
      const ci = plain(
        reader.rows(
          "select sha, context, state, description, logged_at from ci_log order by sha, context",
        ),
      );
      assert.deepEqual(
        ci.map((row: any) => ({
          sha: row.sha,
          context: row.context,
          state: row.state,
          description: row.description,
        })),
        [
          {
            sha: sha43,
            context: "ci/lint",
            state: "success",
            description: "clean",
          },
          {
            sha: sha43,
            context: "ci/test",
            state: "success",
            description: null,
          },
          {
            sha: sha44,
            context: "ci/test",
            state: "failure",
            description: null,
          },
        ],
      );
      // A merged pull request closes in place on the sweep's direct
      // word: pr 44 merges on Forgejo, pr 45 opens, pr 43's title
      // changes. The list stops naming 44; the direct read closes it.
      state.repos.set("acme/widgets", [
        makePr({
          index: 43,
          title: "retitled change",
          headSha: sha43,
          reviews: [
            {
              id: 163,
              reviewer: "zenigata",
              state: "APPROVED",
              body: "looks right",
              submittedAt: "2026-11-18T01:00:00Z",
            },
          ],
          statuses: [
            { context: "ci/test", state: "success" },
            { context: "ci/lint", state: "success", description: "clean" },
          ],
        }),
        makePr({
          index: 45,
          title: "third change",
          headSha: sha44,
          reviews: [
            {
              id: 171,
              reviewer: "example-user",
              state: "COMMENT",
              submittedAt: "2026-11-18T02:00:00Z",
            },
          ],
          statuses: [{ context: "ci/test", state: "success" }],
        }),
      ]);
      state.records.set(44, {
        state: "closed",
        merged: true,
        mergedAt: "2026-11-18T05:00:00Z",
        closedAt: "2026-11-18T05:00:00Z",
      });
      await waitFor(
        () =>
          reader.rows("select title from pr_state where pr = 43")[0]?.title ===
          "retitled change",
      );
      await waitFor(
        () =>
          (reader.rows("select state from pr_state where pr = 44")[0] as any)
            ?.state === "closed",
      );
      assert.deepEqual(
        plain(reader.rows("select pr, state from pr_state order by pr")),
        [
          { pr: 43, state: "open" },
          { pr: 44, state: "closed" },
          { pr: 45, state: "open" },
        ],
      );
      // The merged row carries its terminal timestamps.
      const merged = plain(
        reader.rows(
          "select merged_at, closed_at from pr_state where pr = 44",
        )[0],
      );
      assert.deepEqual(merged, {
        merged_at: "2026-11-18T05:00:00Z",
        closed_at: "2026-11-18T05:00:00Z",
      });
      // pr 44's review rows retired with its close; its sha keeps its
      // statuses because pr 45's head now carries them.
      assert.equal(
        reader.rows("select count(*) as n from review_log where pr = 44")[0].n,
        0,
      );
      assert.deepEqual(
        reader
          .rows("select pr from review_log order by pr")
          .map((r: any) => r.pr),
        [43, 45],
      );
      assert.deepEqual(
        plain(reader.rows("select count(*) as n from ci_log"))[0],
        { n: 3 },
      );
    } finally {
      await cleanup?.();
    }
  } finally {
    await forgejo.close();
  }
});
test("every row is stamped: a re-read row's syncedAt advances and its first logged_at keeps", async () => {
  const state = mcpState();
  const sha = `s43${"3".repeat(36)}`;
  state.repos.set("acme/widgets", [
    makePr({
      index: 43,
      headSha: sha,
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
      const start = Date.now();
      await waitFor(
        () => reader.rows("select count(*) as n from pr_state")[0]?.n === 1,
      );
      const first = reader.rows("select synced_at from pr_state")[0] as any;
      const firstCi = reader.rows(
        "select logged_at, synced_at from ci_log",
      )[0] as any;
      // The stamp is an ISO moment the pass wrote it in.
      const stamped = Date.parse(first.synced_at);
      assert.ok(
        !Number.isNaN(stamped) &&
          stamped >= start - 1_000 &&
          stamped <= Date.now(),
      );
      // The re-read re-stamps wholesale: the same row carries a later
      // synced_at, while its logged_at keeps the first pass's moment.
      await new Promise((resolve) => setTimeout(resolve, 30));
      state.repos.set("acme/widgets", [
        makePr({
          index: 43,
          title: "titled again",
          headSha: sha,
          statuses: [{ context: "ci/test", state: "success" }],
        }),
      ]);
      await waitFor(
        () =>
          (reader.rows("select title from pr_state")[0] as any)?.title ===
          "titled again",
      );
      const second = reader.rows("select synced_at from pr_state")[0] as any;
      assert.ok(Date.parse(second.synced_at) > Date.parse(first.synced_at));
      const secondCi = reader.rows(
        "select logged_at, synced_at from ci_log",
      )[0] as any;
      assert.equal(secondCi.logged_at, firstCi.logged_at);
      assert.ok(Date.parse(secondCi.synced_at) > Date.parse(firstCi.synced_at));
    } finally {
      await cleanup?.();
    }
  } finally {
    await forgejo.close();
  }
});
test("the wake and the projection share the pass's reads: one reviews read serves both", async () => {
  const state = mcpState();
  state.repos.set("acme/widgets", [
    makePr({ index: 43 }),
    makePr({ index: 44 }),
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
      // The watch registers against a reviewless pr: its baseline read
      // spends an empty page, so the wake itself happens on a later pass
      // — its read then rides the same memo the projection reads from.
      await fixture.tools
        .get("watcher_register")!
        .execute(
          { kind: "pr-reviews", repo: "acme/widgets", ref: "43" },
          { sessionID: "ses-1" },
        );
      const listReads = () => listCalls(state, "acme", "widgets");
      const reviews43 = () => callsOf(state, "/pulls/43/reviews");
      const reviews44 = () => callsOf(state, "/pulls/44/reviews");
      const atBaseline = {
        list: listReads(),
        r43: reviews43(),
        r44: reviews44(),
      };
      const reader = openReader(dbPath);
      await waitFor(
        () => reader.rows("select count(*) as n from pr_state")[0]?.n === 2,
      );
      // A review arrives; the wake fires once and the projection's
      // review_log row lands from the same shared read.
      state.repos.set("acme/widgets", [
        makePr({
          index: 43,
          reviews: [
            {
              id: 163,
              reviewer: "zenigata",
              state: "APPROVED",
              submittedAt: "2026-11-18T01:00:00Z",
            },
          ],
        }),
        makePr({ index: 44 }),
      ]);
      await waitFor(() => fixture.mails.length === 1);
      await waitFor(
        () => reader.rows("select count(*) as n from review_log")[0]?.n === 1,
      );
      // Every pass read each open pr's reviews exactly once — the wake's
      // read served the projection too, never doubled — and the list
      // walk's reads (its pages plus the empty end-proof) never fall
      // below one per pass.
      const deltas = {
        list: listReads() - atBaseline.list,
        r43: reviews43() - atBaseline.r43,
        r44: reviews44() - atBaseline.r44,
      };
      assert.equal(deltas.r43, deltas.r44);
      assert.ok(deltas.r43 >= 1, String(deltas.r43));
      assert.ok(deltas.list >= deltas.r43, JSON.stringify(deltas));
      assert.ok(fixture.mails.length === 1);
    } finally {
      await cleanup?.();
    }
  } finally {
    await forgejo.close();
  }
});
test("unwatched repos project nothing", async () => {
  const state = mcpState();
  state.repos.set("acme/widgets", [makePr({ index: 43 })]);
  state.repos.set("acme/other", [makePr({ index: 7 })]);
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
        () => reader.rows("select count(*) as n from pr_state")[0]?.n === 1,
      );
      assert.equal(
        reader.rows(
          "select count(*) as n from pr_state where repo = 'acme/other'",
        )[0].n,
        0,
      );
      assert.equal(
        reader.rows(
          "select count(*) as n from review_log where repo = 'acme/other'",
        )[0].n,
        0,
      );
      assert.equal(
        reader.rows(
          "select count(*) as n from ci_log where repo = 'acme/other'",
        )[0].n,
        0,
      );
    } finally {
      await cleanup?.();
    }
  } finally {
    await forgejo.close();
  }
});
test("a response zod refuses never touches the projection; a failed read keeps the rows it would replace", async () => {
  const state = mcpState();
  state.repos.set("acme/widgets", [makePr({ index: 43, title: "the truth" })]);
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
        () => reader.rows("select count(*) as n from pr_state")[0]?.n === 1,
      );
      // The list answer drifts into a non-array: the sync refuses it
      // before the projection sees it, says so once (the reason holds),
      // and the rows keep theirs — stale, never invented.
      const logged = await captureErrors(async () => {
        state.listAnswer = { not: "a list" };
        await settle(60);
      });
      assert.equal(
        (reader.rows("select title from pr_state")[0] as any)?.title,
        "the truth",
      );
      const refusals = logged.filter((line) =>
        line.includes("did not parse as a pull-request list"),
      );
      assert.equal(refusals.length, 1, logged.join("\n"));
      // A failed list read keeps the rows too, with its own reason.
      state.listAnswer = undefined;
      state.listFails = true;
      const kept = await captureErrors(async () => {
        await settle(60);
      });
      assert.equal(
        (reader.rows("select title from pr_state")[0] as any)?.title,
        "the truth",
      );
      assert.equal(
        kept.filter((line) => line.includes("the open-pr list read failed"))
          .length,
        1,
        kept.join("\n"),
      );
      // The read recovers: the mirror lands Forgejo's current answer.
      state.listFails = false;
      state.repos.set("acme/widgets", [
        makePr({ index: 43, title: "the newer truth" }),
      ]);
      await waitFor(
        () =>
          (reader.rows("select title from pr_state")[0] as any)?.title ===
          "the newer truth",
      );
    } finally {
      await cleanup?.();
    }
  } finally {
    await forgejo.close();
  }
});
