// The watcher suite's lifecycle scenarios, split from the mail-watcher
// suite (PRJ-582).

import test from "node:test";
import assert from "node:assert/strict";
import {
  NAMED,
  boot,
  fakeContext,
  forgejoState,
  makeRun,
  prReadCount,
  routeCount,
  settle,
  stampedWatches,
  startForgejo,
  tool,
  waitFor,
  withEnv,
} from "./watcher-suite.ts";
test("a pr watch follows its pull request to the close: one terminal event, then the polling stops", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    const SHA = "49583ae5f3f234e83f61027992b56271acbf1ffa";
    state.prHeads.set("43", SHA);
    state.runs.set(
      18197,
      makeRun({
        id: 18197,
        index_in_repo: 62,
        status: "running",
        commit_sha: SHA,
      }),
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
            await tool(fixture, "watcher_register").execute(
              { kind: "pr", repo: "acme/widgets", ref: "43" },
              { sessionID: "ses-1" },
            )
          ).content,
        );
        await waitFor(() => prReadCount(state) >= 2);
        const openReads = prReadCount(state);
        assert.equal(
          fixture.mails.length,
          0,
          "an open pull request says nothing",
        );
        assert.equal(stampedWatches(fixture, "ses-1").length, 1);

        state.prStates.set("43", {
          state: "closed",
          merged: true,
          merged_at: "2026-11-16T05:55:41.922675Z",
        });
        await waitFor(() => fixture.mails.length === 1);
        const mail = fixture.mails[0];
        assert.equal(mail.sessionID, "ses-1");
        assert.ok(mail.text.startsWith("<system-reminder>"));
        assert.ok(mail.text.endsWith("</system-reminder>"));
        assert.ok(mail.text.includes("Forgejo mail — watch closed"));
        assert.ok(
          mail.text.includes(`watch ${reply.id} — pr 43 on acme/widgets`),
        );
        assert.ok(
          mail.text.includes(
            "PR acme/widgets#43 closed: merged at 2026-11-16T05:55:41.922675Z",
          ),
        );

        // Dissolved: the stamp holds no watch, and no read follows the
        // close — not the pull request's, not one run's.
        await waitFor(() => stampedWatches(fixture, "ses-1").length === 0);
        const closedReads = prReadCount(state);
        const runReads = () => routeCount(state, /\/actions\/runs/);
        const runsAtClose = runReads();
        await settle(60);
        assert.equal(prReadCount(state), closedReads);
        assert.equal(runReads(), runsAtClose);
        assert.equal(
          fixture.mails.length,
          1,
          "the terminal event delivers once",
        );
        assert.ok(closedReads > openReads);
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});
test("registered on a pull request that is already closed: one terminal event, dissolved at the first pass", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    const SHA = "6ee1211ada380e55f6a580c7cc20ec673b7b320b";
    state.prHeads.set("43", SHA);
    state.prStates.set("43", {
      state: "closed",
      merged: false,
      closed_at: "2026-11-16T04:15:18Z",
    });
    state.runs.set(18197, makeRun({ status: "success", commit_sha: SHA }));
    const fixture = fakeContext(
      [{ id: "ses-1", metadata: {} }],
      NAMED(forgejo.url),
    );
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        await tool(fixture, "watcher_register").execute(
          { kind: "pr", repo: "acme/widgets", ref: "43" },
          { sessionID: "ses-1" },
        );
        await waitFor(() => fixture.mails.length === 1);
        assert.ok(
          fixture.mails[0].text.includes("Forgejo mail — watch closed"),
        );
        assert.ok(
          fixture.mails[0].text.includes(
            "PR acme/widgets#43 closed: closed unmerged at 2026-11-16T04:15:18Z",
          ),
        );
        await waitFor(() => stampedWatches(fixture, "ses-1").length === 0);
        // No forget was needed, and nothing reads further: the first pass
        // was the watch's last.
        await settle(60);
        assert.equal(fixture.mails.length, 1);
        assert.ok(
          !state.calls.some((call) => call.path.endsWith("/actions/runs")),
          "the closed pull request never had a run read",
        );
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});
test("a pull request that never closes keeps the CI deliveries flowing with no lifecycle event", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    const SHA_ONE = "49583ae5f3f234e83f61027992b56271acbf1ffa";
    const SHA_TWO = "879fe5e67e4dbcdb277b5372abd39c7c5ceae1de";
    state.prHeads.set("43", SHA_ONE);
    state.runs.set(
      18197,
      makeRun({
        id: 18197,
        index_in_repo: 62,
        status: "success",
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
        await tool(fixture, "watcher_register").execute(
          { kind: "pr", repo: "acme/widgets", ref: "43" },
          { sessionID: "ses-1" },
        );
        await waitFor(() => fixture.mails.length === 1);
        assert.ok(
          fixture.mails[0].text.includes("Forgejo mail — watch verdict"),
          "the mail is a CI verdict",
        );
        const readsAtFirst = prReadCount(state);

        // Pushes ride on; the watch never reads its pull request's close.
        state.prHeads.set("43", SHA_TWO);
        state.runs.set(
          18199,
          makeRun({
            id: 18199,
            index_in_repo: 64,
            status: "success",
            commit_sha: SHA_TWO,
          }),
        );
        await waitFor(() => fixture.mails.length === 2);
        assert.ok(
          fixture.mails.every((mail) => !mail.text.includes("watch closed")),
          "no lifecycle event",
        );
        const row = stampedWatches(fixture, "ses-1").at(0)!;
        // The pending baseline's timeline read carries a floor marker too
        // (DV-787); the assertions read the run markers' own shape.
        const runMarkers = Object.fromEntries(
          Object.entries(row.delivered).filter(
            ([key]) => !key.startsWith("scheduled-since-"),
          ),
        );
        assert.deepEqual(runMarkers, { 18197: true, 18199: true });
        assert.equal(stampedWatches(fixture, "ses-1").length, 1);
        await settle(60);
        assert.equal(fixture.mails.length, 2);
        assert.ok(prReadCount(state) > readsAtFirst, "the PR read goes on");

        // A state the parser does not know reads open, never an end.
        state.prStates.set("43", { state: "galloping" });
        await settle(60);
        assert.equal(fixture.mails.length, 2);
        assert.ok(prReadCount(state) > readsAtFirst + 2);
        assert.equal(stampedWatches(fixture, "ses-1").length, 1);
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});
test("a lifecycle event says the state alone when the server answer carries no timestamp", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    const SHA = "49583ae5f3f234e83f61027992b56271acbf1ffa";
    state.prHeads.set("43", SHA);
    state.prStates.set("43", { state: "closed", merged: true });
    const fixture = fakeContext(
      [{ id: "ses-1", metadata: {} }],
      NAMED(forgejo.url),
    );
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        await tool(fixture, "watcher_register").execute(
          { kind: "pr", repo: "acme/widgets", ref: "43" },
          { sessionID: "ses-1" },
        );
        await waitFor(() => fixture.mails.length === 1);
        const mail = fixture.mails[0].text;
        assert.ok(mail.includes("PR acme/widgets#43 closed: merged"));
        assert.ok(
          !mail.includes("closed: merged at"),
          "no timestamp is invented where the server gave none",
        );
        await waitFor(() => stampedWatches(fixture, "ses-1").length === 0);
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
test("a pr watch's lifecycle stamp write that throws after it was applied still mails the close once", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    const SHA = "49583ae5f3f234e83f61027992b56271acbf1ffa";
    state.prHeads.set("43", SHA);
    state.prStates.set("43", {
      state: "closed",
      merged: true,
      merged_at: "2026-11-16T05:55:41.922675Z",
    });
    state.runs.set(18197, makeRun({ status: "running", commit_sha: SHA }));
    const fixture = fakeContext(
      [{ id: "ses-1", metadata: {} }],
      NAMED(forgejo.url),
    );
    const update = fixture.ctx.session.update;
    let writes = 0;
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        await tool(fixture, "watcher_register").execute(
          { kind: "pr", repo: "acme/widgets", ref: "43" },
          { sessionID: "ses-1" },
        );
        fixture.ctx.session.update = async (input: any) => {
          writes += 1;
          const result = await update(input);
          if (writes === 2) throw new Error("the response was lost");
          return result;
        };
        await waitFor(() => fixture.mails.length === 1);
        assert.ok(
          fixture.mails[0].text.includes("Forgejo mail — watch closed"),
        );
        await waitFor(() => stampedWatches(fixture, "ses-1").length === 0);
        await settle(60);
        assert.equal(fixture.mails.length, 1, "the close delivers once");
      } finally {
        await cleanup?.();
      }
    });
    assert.deepEqual(stampedWatches(fixture, "ses-1"), []);
  } finally {
    await forgejo.close();
  }
});
test("a branch watch resolves the branch commit; a deleted branch dissolves the watch at the second absent pass", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    const SHA = "6ee1211ada380e55f6a580c7cc20ec673b7b320b";
    state.branches = [{ name: "main", sha: SHA }];
    state.runs.set(18197, makeRun({ commit_sha: SHA }));
    const fixture = fakeContext(
      [{ id: "ses-1", metadata: {} }],
      NAMED(forgejo.url),
    );
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        await tool(fixture, "watcher_register").execute(
          { kind: "branch", repo: "acme/widgets", ref: "main" },
          { sessionID: "ses-1" },
        );
        await waitFor(() => fixture.mails.length === 1);
        assert.ok(fixture.mails[0].text.includes("run 18197 (#62) — success"));
        // The branch listing rode its route with the page and limit.
        assert.ok(
          state.calls.some(
            (call) =>
              call.path.endsWith("/branches") &&
              call.query.page === "1" &&
              call.query.limit === "100",
          ),
        );

        // The branch vanishes (merged-and-deleted): the first absent pass
        // holds the watch — one absence is a flake's evidence, not a
        // death — and the second ends it silently, the pr watch's
        // dissolve shape. No mail, no forget owed, and no read follows.
        state.branches = [];
        await waitFor(() => stampedWatches(fixture, "ses-1").length === 0);
        assert.equal(fixture.mails.length, 1, "the dissolve sends no mail");
        const readsAtDissolve = routeCount(state, /\/branches$/);
        await settle(60);
        assert.equal(routeCount(state, /\/branches$/), readsAtDissolve);
        assert.equal(fixture.mails.length, 1);
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});
test("a branch watch on a repo the configured forge does not have dissolves at the second 404 pass", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    const SHA = "6ee1211ada380e55f6a580c7cc20ec673b7b320b";
    state.branches = [{ name: "main", sha: SHA }];
    state.runs.set(18197, makeRun({ commit_sha: SHA }));
    const fixture = fakeContext(
      [{ id: "ses-1", metadata: {} }],
      NAMED(forgejo.url),
    );
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        await tool(fixture, "watcher_register").execute(
          { kind: "branch", repo: "acme/widgets", ref: "main" },
          { sessionID: "ses-1" },
        );
        await waitFor(() => fixture.mails.length === 1);

        // The repo leaves the configured host (the wrong-forge rows the
        // registry accreted): the listing read answers its marked 404
        // every pass. Two of them dissolve the watch — silently, and the
        // 404's error line stops with the watch.
        state.notFound.add("/branches");
        await waitFor(() => stampedWatches(fixture, "ses-1").length === 0);
        assert.equal(fixture.mails.length, 1);
        const readsAtDissolve = routeCount(state, /\/branches$/);
        await settle(60);
        assert.equal(routeCount(state, /\/branches$/), readsAtDissolve);
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});
test("a transient branch-read failure holds the retry path: the watch survives and wakes when the forge answers again", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    const SHA = "6ee1211ada380e55f6a580c7cc20ec673b7b320b";
    const SHA_TWO = "49583ae5f3f234e83f61027992b56271acbf1ffa";
    state.branches = [{ name: "main", sha: SHA }];
    state.runs.set(18197, makeRun({ commit_sha: SHA }));
    const fixture = fakeContext(
      [{ id: "ses-1", metadata: {} }],
      NAMED(forgejo.url),
    );
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        await tool(fixture, "watcher_register").execute(
          { kind: "branch", repo: "acme/widgets", ref: "main" },
          { sessionID: "ses-1" },
        );
        await waitFor(() => fixture.mails.length === 1);

        // The forge read fails (an outage, not a 404): the pass holds,
        // the strike count never moves, and the watch keeps its row
        // through as many failing passes as the settle runs.
        state.fail.add("/branches");
        await settle(60);
        assert.equal(
          stampedWatches(fixture, "ses-1").length,
          1,
          "a failed read dissolves nothing",
        );
        assert.equal(fixture.mails.length, 1);

        // The forge answers again: a pushed new head's verdict wakes —
        // the watch survived.
        state.fail.delete("/branches");
        state.branches = [{ name: "main", sha: SHA_TWO }];
        state.runs.set(18199, makeRun({ id: 18199, commit_sha: SHA_TWO }));
        await waitFor(() => fixture.mails.length === 2);
        assert.ok(fixture.mails[1].text.includes("run 18199"));
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});
test("a branch watch past the forge's page clamp resolves its head on every pass: a clamped page never strikes", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    const SHA = "6ee1211ada380e55f6a580c7cc20ec673b7b320b";
    const SHA_TWO = "49583ae5f3f234e83f61027992b56271acbf1ffa";
    state.branchClamp = 50;
    state.branches = Array.from({ length: 120 }, (_, i) => ({
      name: `branch-${i + 1}`,
      sha: SHA,
    }));
    // The watched branch sits at position 91: the clamp's second page.
    state.branches[90] = { name: "nik/deep", sha: SHA };
    state.runs.set(18197, makeRun({ commit_sha: SHA }));
    const fixture = fakeContext(
      [{ id: "ses-1", metadata: {} }],
      NAMED(forgejo.url),
    );
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        await tool(fixture, "watcher_register").execute(
          { kind: "branch", repo: "acme/widgets", ref: "nik/deep" },
          { sessionID: "ses-1" },
        );
        await waitFor(() => fixture.mails.length === 1);

        // A push: the walk finds the branch on the clamp's second page
        // again and the new head's verdict wakes — the resolution reads
        // past the clamp on every pass, and no absence ever struck.
        state.branches[90] = { name: "nik/deep", sha: SHA_TWO };
        state.runs.set(18199, makeRun({ id: 18199, commit_sha: SHA_TWO }));
        await waitFor(() => fixture.mails.length === 2);
        assert.ok(fixture.mails[1].text.includes("run 18199"));
        assert.equal(stampedWatches(fixture, "ses-1").length, 1);
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});
