// The watcher suite's reload scenarios, split from the mail-watcher
// suite (PRJ-582).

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
test("a Forgejo outage logs and waits; the next pass still delivers", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    state.runs.set(
      18197,
      makeRun({ id: 18197, index_in_repo: 62, status: "success" }),
    );
    const fixture = fakeContext(
      [{ id: "ses-1", metadata: {} }],
      NAMED(forgejo.url),
    );
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        await tool(fixture, "watcher_register").execute(
          { kind: "run", repo: "acme/widgets", ref: "18197" },
          { sessionID: "ses-1" },
        );
        // The outage begins mid-life: the passes now skip and say, and
        // nothing delivers until the server recovers.
        state.outage = true;
        await settle(60);
        assert.equal(fixture.mails.length, 0, "an outage delivers nothing");

        state.outage = false;
        await waitFor(() => fixture.mails.length === 1);
        assert.ok(fixture.mails[0].text.includes("run 18197 (#62) — success"));
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});
test("a reload re-adopts stamped watches and spent verdicts stay spent", async () => {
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
    state.runs.set(
      18199,
      makeRun({
        id: 18199,
        index_in_repo: 64,
        status: "success",
        commit_sha: SHA_TWO,
      }),
    );
    const preexisting = {
      id: "w-pre0000",
      session: "ses-old",
      kind: "pr",
      repo: "acme/widgets",
      ref: "43",
      claimedBy: "ses-old",
      note: "review pending",
      delivered: { 18197: true },
    };
    const fixture = fakeContext(
      [
        { id: "ses-old", metadata: { chancery: { watches: [preexisting] } } },
        { id: "ses-plain", metadata: {} },
      ],
      NAMED(forgejo.url),
    );
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        // The head carries SHA_ONE only so far: run 18197 was already
        // spent before the reload, so this pass must deliver nothing.
        await settle(60);
        assert.equal(
          fixture.mails.length,
          0,
          "a spent verdict never re-delivers",
        );

        state.prHeads.set("43", SHA_TWO);
        await waitFor(() => fixture.mails.length === 1);
        const mail = fixture.mails[0];
        assert.equal(mail.sessionID, "ses-old");
        assert.ok(mail.text.includes("run 18199 (#64) — success"));
        assert.ok(mail.text.includes("watch w-pre0000"));
        assert.ok(
          mail.text.includes("— pr 43 on acme/widgets — review pending"),
        );

        const row = stampedWatches(fixture, "ses-old").at(0)!;
        assert.deepEqual(row.delivered, { 18197: true, 18199: true });
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});
test("a deleted session stops delivering", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    state.prHeads.set("43", "6ee1211ada380e55f6a580c7cc20ec673b7b320b");
    state.runs.set(
      18197,
      makeRun({ id: 18197, index_in_repo: 62, status: "success" }),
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
        await fixture.emit("session.deleted", { sessionID: "ses-1" });
        await settle(60);
        assert.equal(fixture.mails.length, 0);
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});

// DV-806: the archive park. The host publishes session.archived /
// session.unarchived and admits synthetic mail into an archived session
// without a guard, so the kernel parks the archived session's watch
// rows: wakes stop, events are consumed, and unarchiving resumes for
// new events only.
test("an archived session stops waking, and unarchiving resumes it for new events", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    const SHA_ONE = "49583ae5f3f234e83f61027992b56271acbf1ffa";
    const SHA_TWO = "879fe5e67e4dbcdb277b5372abd39c7c5ceae1de";
    const SHA_THREE = "6ee1211ada380e55f6a580c7cc20ec673b7b320b";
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
        // The archive lands before any pass: the watch parks, and a
        // head change arriving during the park is consumed with no wake.
        // The host projects the event into the session row, so the
        // fixture carries both.
        await fixture.emit("session.archived", { sessionID: "ses-1" });
        fixture.sessions.set("ses-1", {
          ...fixture.sessions.get("ses-1")!,
          time: {
            created: 1,
            updated: 2,
            archived: 1750000000000,
          },
        });
        await waitFor(
          () => stampedWatches(fixture, "ses-1")[0]?.parked === true,
        );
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
        await waitFor(
          () =>
            stampedWatches(fixture, "ses-1")[0]?.delivered["18199"] === true,
        );
        await settle(60);
        assert.equal(fixture.mails.length, 0, "a parked watch wakes nothing");

        // The unarchive re-arms the row for new events only: the parked
        // window's run never replays, a fresh one delivers.
        await fixture.emit("session.unarchived", { sessionID: "ses-1" });
        fixture.sessions.set("ses-1", {
          ...fixture.sessions.get("ses-1")!,
          time: { created: 1, updated: 3 },
        });
        await waitFor(
          () => stampedWatches(fixture, "ses-1")[0]?.parked === undefined,
        );
        state.prHeads.set("43", SHA_THREE);
        state.runs.set(
          18200,
          makeRun({
            id: 18200,
            index_in_repo: 66,
            status: "success",
            commit_sha: SHA_THREE,
          }),
        );
        await waitFor(() => fixture.mails.length === 1);
        assert.ok(fixture.mails[0].text.includes("run 18200"));
        assert.ok(
          !fixture.mails[0].text.includes("18199"),
          "the parked window's run is not replayed",
        );
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});

test("another session's archive leaves a live watch alone", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    state.runs.set(
      18197,
      makeRun({ id: 18197, index_in_repo: 62, status: "success" }),
    );
    const fixture = fakeContext(
      [
        { id: "ses-1", metadata: {} },
        { id: "ses-2", metadata: {} },
      ],
      NAMED(forgejo.url),
    );
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        await tool(fixture, "watcher_register").execute(
          { kind: "run", repo: "acme/widgets", ref: "18197" },
          { sessionID: "ses-1" },
        );
        await fixture.emit("session.archived", { sessionID: "ses-2" });
        await waitFor(() => fixture.mails.length === 1);
        assert.ok(fixture.mails[0].text.includes("run 18197"));
        assert.equal(
          stampedWatches(fixture, "ses-1")[0].parked,
          undefined,
          "a foreign session's archive parks nothing",
        );
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});

test("a pre-stamped parked row survives a reload without waking", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    const SHA_ONE = "49583ae5f3f234e83f61027992b56271acbf1ffa";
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
    const preexisting = {
      id: "w-pre0000",
      session: "ses-old",
      kind: "pr",
      repo: "acme/widgets",
      ref: "43",
      claimedBy: "ses-old",
      delivered: {},
      parked: true,
    };
    // The stamp carries parked, and the session itself is archived —
    // the unarchive event never arrived, so the row's state is the
    // only word.
    const fixture = fakeContext(
      [
        {
          id: "ses-old",
          metadata: { chancery: { watches: [preexisting] } },
          time: { created: 1, updated: 2, archived: 1750000000000 },
        },
      ],
      NAMED(forgejo.url),
    );
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        await settle(60);
        assert.equal(
          fixture.mails.length,
          0,
          "a parked row adopted from the stamp wakes nothing",
        );
        assert.equal(
          stampedWatches(fixture, "ses-old")[0]?.parked,
          true,
          "the park rides the stamp across the reload",
        );
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});

// Review 1760: the parked flag is only as good as event capture, so the
// mail leg reads the target's archive state fresh and treats the flag
// as a fast path — a missed session.archived parks the row at the send,
// a missed session.unarchived re-arms it.
test("a missed session.archived parks the watch at the mail leg", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    state.runs.set(
      18197,
      makeRun({ id: 18197, index_in_repo: 62, status: "success" }),
    );
    // The session is archived on its row, and the event never arrived.
    const fixture = fakeContext(
      [
        {
          id: "ses-1",
          metadata: {},
          time: { created: 1, updated: 2, archived: 1750000000000 },
        },
      ],
      NAMED(forgejo.url),
    );
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        await tool(fixture, "watcher_register").execute(
          { kind: "run", repo: "acme/widgets", ref: "18197" },
          { sessionID: "ses-1" },
        );
        await settle(60);
        assert.equal(
          fixture.mails.length,
          0,
          "an archived target takes no wake",
        );
        assert.equal(
          stampedWatches(fixture, "ses-1")[0]?.parked,
          true,
          "the fresh probe parked the row where the missed event could not",
        );
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});

test("a parked row whose session is not archived re-arms at the first delivery", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    const SHA_ONE = "49583ae5f3f234e83f61027992b56271acbf1ffa";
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
    const preexisting = {
      id: "w-pre0000",
      session: "ses-old",
      kind: "pr",
      repo: "acme/widgets",
      ref: "43",
      claimedBy: "ses-old",
      delivered: {},
      parked: true,
    };
    // The stamp carries parked, but the session itself is live — the
    // unarchive event never arrived. The fresh probe is the authority:
    // the stale park clears before the mail.
    const fixture = fakeContext(
      [{ id: "ses-old", metadata: { chancery: { watches: [preexisting] } } }],
      NAMED(forgejo.url),
    );
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        await waitFor(() => fixture.mails.length === 1);
        assert.ok(fixture.mails[0].text.includes("run 18197"));
        assert.equal(
          stampedWatches(fixture, "ses-old")[0]?.parked,
          undefined,
          "the fresh probe cleared the stale park before the mail",
        );
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});
