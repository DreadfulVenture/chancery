// The watcher suite's register scenarios, split from the mail-watcher
// suite (PRJ-582).

import test from "node:test";
import assert from "node:assert/strict";
import {
  NAMED,
  TOKEN,
  boot,
  fakeContext,
  forgejoState,
  makeRun,
  stampedWatches,
  startForgejo,
  tool,
  waitFor,
  withEnv,
} from "./watcher-suite.ts";
import { boot as harnessBoot } from "./watcher-harness.ts";
test("setup validates the watcher options; the Forgejo config rides options or the adapter's environment", async () => {
  await withEnv({}, async () => {
    // No base url, no token: each disables the watcher at setup.
    await assert.rejects(
      harnessBoot(fakeContext([], {}).ctx),
      /no Forgejo base url — set options\.watcher\.forgejoUrl.*FORGEJO_BASE_URL/,
    );
    await assert.rejects(
      harnessBoot(
        fakeContext([], { watcher: { forgejoUrl: "https://example.invalid" } })
          .ctx,
      ),
      /no Forgejo token — set options\.watcher\.forgejoToken.*FORGEJO_TOKEN/,
    );
    // A bad poll cadence still disables the plugin at setup.
    await assert.rejects(
      harnessBoot(
        fakeContext([], {
          watcher: {
            forgejoUrl: "https://example.invalid",
            forgejoToken: TOKEN,
            pollSeconds: 0,
          },
        }).ctx,
      ),
      /watcher pollSeconds must be a positive number/,
    );
    // A wrong-typed or wrong-scheme url.
    await assert.rejects(
      harnessBoot(
        fakeContext([], {
          watcher: { forgejoUrl: "ftp://nope", forgejoToken: TOKEN },
        }).ctx,
      ),
      /must be Forgejo's http\(s\) base url/,
    );
    // The environment legs carry the config when the options do not.
    const state = forgejoState();
    state.runs.set(18197, makeRun({ id: 18197, status: "success" }));
    const forgejo = await startForgejo(state);
    try {
      const fixture = fakeContext([{ id: "ses-1", metadata: {} }]);
      await withEnv(
        {
          FORGEJO_BASE_URL: forgejo.url,
          FORGEJO_TOKEN: TOKEN,
          WATCHER_POLL_SECONDS: "0.05",
        },
        async () => {
          const cleanup = await boot(fixture);
          try {
            await tool(fixture, "watcher_register").execute(
              { kind: "run", repo: "acme/widgets", ref: "18197" },
              { sessionID: "ses-1" },
            );
            await waitFor(() => fixture.mails.length === 1);
            assert.ok(
              fixture.mails[0].text.includes("run 18197 (#62) — success"),
            );
            // The token rode every request as the adapter's scheme.
            assert.deepEqual(
              [...new Set(state.auth.filter(Boolean))],
              [`token ${TOKEN}`],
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
});
test("register stamps the requesting session and watcher_list reads it back", async () => {
  const forgejo = await startForgejo(forgejoState());
  try {
    const fixture = fakeContext(
      [
        { id: "ses-1", metadata: {} },
        { id: "ses-2", metadata: {} },
      ],
      NAMED(forgejo.url),
    );
    await withEnv({}, async () => {
      const cleanup = await boot(fixture);
      try {
        const register = tool(fixture, "watcher_register");
        const reply = JSON.parse(
          (
            await register.execute(
              {
                kind: "pr",
                repo: "acme/widgets",
                ref: "43",
                note: "waiting on the review",
              },
              { sessionID: "ses-1" },
            )
          ).content,
        );
        assert.equal(reply.ok, true);
        assert.equal(reply.existing, false);
        assert.match(reply.id, /^w-[0-9a-f]{8}$/);
        assert.equal(
          reply.delivery,
          "watching pr 43 on acme/widgets; the verdict rides mail",
        );

        const row = stampedWatches(fixture, "ses-1").at(0)!;
        assert.equal(row.id, reply.id);
        assert.equal(row.session, "ses-1");
        assert.equal(row.kind, "pr");
        assert.equal(row.repo, "acme/widgets");
        assert.equal(row.ref, "43");
        assert.equal(row.claimedBy, "ses-1");
        assert.equal(row.note, "waiting on the review");
        assert.deepEqual(row.delivered, {});
        assert.deepEqual(stampedWatches(fixture, "ses-2"), []);

        const list = JSON.parse(
          (
            await tool(fixture, "watcher_list").execute(
              {},
              { sessionID: "ses-1" },
            )
          ).content,
        );
        assert.deepEqual(list.watches, [
          {
            id: reply.id,
            kind: "pr",
            repo: "acme/widgets",
            ref: "43",
            note: "waiting on the review",
            delivered: [],
          },
        ]);
        const other = JSON.parse(
          (
            await tool(fixture, "watcher_list").execute(
              {},
              { sessionID: "ses-2" },
            )
          ).content,
        );
        assert.deepEqual(other.watches, []);
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});
test("a second register for a claimed pr returns the claim instead of a second owner", async () => {
  const forgejo = await startForgejo(forgejoState());
  try {
    const fixture = fakeContext(
      [
        { id: "ses-1", metadata: {} },
        { id: "ses-2", metadata: {} },
      ],
      NAMED(forgejo.url),
    );
    await withEnv({}, async () => {
      const cleanup = await boot(fixture);
      try {
        const register = tool(fixture, "watcher_register");
        const first = JSON.parse(
          (
            await register.execute(
              { kind: "pr", repo: "acme/widgets", ref: "43" },
              { sessionID: "ses-1" },
            )
          ).content,
        );
        const second = JSON.parse(
          (
            await register.execute(
              { kind: "pr", repo: "acme/widgets", ref: "43" },
              { sessionID: "ses-2" },
            )
          ).content,
        );
        assert.equal(second.existing, true);
        assert.equal(second.id, first.id);
        assert.equal(second.claimedBy, "ses-1");
        assert.equal(
          second.delivery,
          `the watch is claimed: its verdict rides mail to ses-1`,
        );
        assert.equal(stampedWatches(fixture, "ses-1").length, 1);
        assert.deepEqual(stampedWatches(fixture, "ses-2"), []);

        // The owner re-registering its own watch is idempotent too.
        const again = JSON.parse(
          (
            await register.execute(
              { kind: "pr", repo: "acme/widgets", ref: "43" },
              { sessionID: "ses-1" },
            )
          ).content,
        );
        assert.equal(again.existing, true);
        assert.equal(again.id, first.id);
        assert.equal(stampedWatches(fixture, "ses-1").length, 1);
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});
test("register validates kind, repo, and ref shape; a run watch is idempotent per session", async () => {
  const forgejo = await startForgejo(forgejoState());
  try {
    const fixture = fakeContext(
      [{ id: "ses-1", metadata: {} }],
      NAMED(forgejo.url),
    );
    await withEnv({}, async () => {
      const cleanup = await boot(fixture);
      try {
        const register = tool(fixture, "watcher_register");
        const run = JSON.parse(
          (
            await register.execute(
              { kind: "run", repo: "acme/widgets", ref: "18197" },
              { sessionID: "ses-1" },
            )
          ).content,
        );
        const again = JSON.parse(
          (
            await register.execute(
              { kind: "run", repo: "acme/widgets", ref: "18197" },
              { sessionID: "ses-1" },
            )
          ).content,
        );
        assert.equal(again.existing, true);
        assert.equal(again.id, run.id);

        await assert.rejects(
          register.execute(
            { kind: "merge", repo: "acme/widgets", ref: "43" },
            { sessionID: "ses-1" },
          ),
          /kind must be one of run, pr, branch/,
        );
        await assert.rejects(
          register.execute(
            { kind: "pr", repo: "acme/widgets", ref: "not-a-number" },
            { sessionID: "ses-1" },
          ),
          /numeric pr index/,
        );
        await assert.rejects(
          register.execute(
            { kind: "run", repo: "widgets-only", ref: "18197" },
            { sessionID: "ses-1" },
          ),
          /repo must be owner\/name/,
        );
        await assert.rejects(
          register.execute(
            { kind: "branch", repo: "acme/widgets", ref: "" },
            { sessionID: "ses-1" },
          ),
          /ref must be a branch name/,
        );
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});
test("forget removes the caller's watch; a foreign claimed watch is its owner's to forget", async () => {
  const forgejo = await startForgejo(forgejoState());
  try {
    const fixture = fakeContext(
      [
        { id: "ses-1", metadata: {} },
        { id: "ses-2", metadata: {} },
      ],
      NAMED(forgejo.url),
    );
    await withEnv({}, async () => {
      const cleanup = await boot(fixture);
      try {
        const register = tool(fixture, "watcher_register");
        const forget = tool(fixture, "watcher_forget");
        const created = JSON.parse(
          (
            await register.execute(
              { kind: "pr", repo: "acme/widgets", ref: "43" },
              { sessionID: "ses-1" },
            )
          ).content,
        );

        await assert.rejects(
          forget.execute({ id: created.id }, { sessionID: "ses-2" }),
          new RegExp(`claimed by ses-1`),
        );
        await assert.rejects(
          forget.execute({ id: "w-doesnotexist" }, { sessionID: "ses-2" }),
          /no such watch/,
        );

        const reply = JSON.parse(
          (await forget.execute({ id: created.id }, { sessionID: "ses-1" }))
            .content,
        );
        assert.equal(reply.ok, true);
        assert.deepEqual(stampedWatches(fixture, "ses-1"), []);
        await assert.rejects(
          forget.execute({ id: created.id }, { sessionID: "ses-1" }),
          /no such watch/,
        );
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});
