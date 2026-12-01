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
