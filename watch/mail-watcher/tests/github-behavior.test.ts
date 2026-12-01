// The github watcher suite's scenarios, split from the
// github-watcher suite (PRJ-582).

import test from "node:test";
import assert from "node:assert/strict";
import {
  GH_TOKEN,
  REPO,
  boot,
  envelope,
  fakeContext,
  ghRow,
  ghState,
  githubOptions,
  mkComment,
  mkIssue,
  mkPull,
  mkReview,
  optionsWith,
  register,
  settle,
  startForgejoFake,
  startGithub,
  tool,
  waitFor,
  withEnv,
} from "./github-suite.ts";
test("the reviews read walks to the Link header's last page, and a tail review wakes", async () => {
  const state = ghState();
  state.pull = mkPull();
  // 150 reviews: page 1 holds the oldest 100, the Link's last page holds
  // the newest 50 — the window the watch wakes on.
  state.reviews = Array.from({ length: 150 }, (_, index) =>
    mkReview(101 + index),
  );
  state.reviewsLinkLast = 2;
  const gh = await startGithub(state);
  const forgejo = await startForgejoFake();
  try {
    const fixture = fakeContext([{ id: "ses-1", metadata: {} }]);
    fixture.ctx.options = optionsWith(forgejo.url, githubOptions(gh));
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        await register(fixture, "ses-1", {
          kind: "github-pr",
          repo: REPO,
          ref: "12",
        });
        await settle(40);
        assert.equal(fixture.mails.length, 0, "the whole tail is the backlog");
        // The tail page's ids are spent — the register walked to the
        // Link's last page (r250 is a tail id page 1 never carries).
        assert.equal(
          (
            ghRow(fixture, "ses-1", "github-pr")!.delivered as Record<
              string,
              boolean
            >
          ).r250,
          true,
        );
        assert.ok(
          state.calls.filter(
            (call) => call.includes("/reviews") && call.includes("page=2"),
          ).length > 0,
          "the read walked to the last page",
        );

        // A review arrives on the tail page: it wakes, once.
        state.reviews = [
          ...state.reviews,
          mkReview(251, { submitted_at: new Date().toISOString() }),
        ];
        await waitFor(() => fixture.mails.length === 1);
        assert.ok(fixture.mails[0].text.includes("review 251 by ada"));
        await settle(60);
        assert.equal(fixture.mails.length, 1);
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await gh.close();
    await forgejo.close();
  }
});
test("an outage keeps its pass, names the route and the status, and leaks no credential", async () => {
  const state = ghState();
  state.pull = mkPull();
  state.outage = true;
  state.echo = " (upstream hunter2)";
  const gh = await startGithub(state);
  const forgejo = await startForgejoFake();
  const logged: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  };
  try {
    const fixture = fakeContext([{ id: "ses-1", metadata: {} }]);
    fixture.ctx.options = optionsWith(forgejo.url, githubOptions(gh));
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        // The register's baseline read fails: the row stamps
        // baseline-pending, and the pass's reads keep failing, said on
        // the kernel's per-watch line.
        await register(fixture, "ses-1", {
          kind: "github-pr",
          repo: REPO,
          ref: "12",
        });
        await waitFor(
          () =>
            logged.some((line) =>
              line.includes("GET /repos/acme/widgets/pulls/12 → HTTP 500"),
            ),
          1200,
        );
        await settle(40);
        const row = ghRow(fixture, "ses-1", "github-pr")!;
        assert.equal(
          row.baseline,
          "pending",
          "the failed read left the row pending",
        );
      } finally {
        await cleanup?.();
      }
    });
    assert.ok(logged.length > 0);
    for (const line of logged) {
      assert.ok(!line.includes(GH_TOKEN), line);
      assert.ok(!line.includes("hunter2"), line);
    }
    assert.equal(fixture.mails.length, 0);
  } finally {
    console.error = original;
    await gh.close();
    await forgejo.close();
  }
});
test("the rate limit holds the reads until the reset, and the wake lands exactly once after it", async () => {
  // The two legs split the timing boundary that flaked the old single
  // shape under load (PRJ-515): the hold was armed with its reset one
  // wall-clock second out, so a loaded runner could cross the reset
  // between arming the hold and asserting on it — the reads that then
  // resumed were the expiry working, and the mid-hold assertion failed
  // on its own timing. Each leg now owns one side of the boundary and
  // asserts nothing across it.
  //
  // The hold leg arms its reset a full minute out: nothing can expire
  // mid-leg under any load, so a read during the settle is a real hold
  // failure, never the reset arriving. The wake leg arms a reset about
  // a second out and makes no mid-hold assertion — the fake stops
  // refusing at its own reset, the same wall-clock boundary the
  // source's hold expires at, so the first pass after expiry reads the
  // pending change and wakes, exactly once, whatever the runner's load.
  const holdLeg = async () => {
    const state = ghState();
    state.pull = mkPull();
    const gh = await startGithub(state);
    const forgejo = await startForgejoFake();
    const logged: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
    };
    try {
      const fixture = fakeContext([{ id: "ses-1", metadata: {} }]);
      fixture.ctx.options = optionsWith(forgejo.url, githubOptions(gh));
      await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
        const cleanup = await boot(fixture);
        try {
          await register(fixture, "ses-1", {
            kind: "github-pr",
            repo: REPO,
            ref: "12",
          });
          await settle(40);
          assert.equal(fixture.mails.length, 0);

          // The api starts refusing with its reset a minute out, and a
          // change pends behind the hold: the held passes must read
          // nothing and wake nobody.
          state.rateLimit = true;
          state.rateLimitReset = Math.floor(Date.now() / 1000) + 60;
          state.pull = {
            ...state.pull,
            updated_at: new Date().toISOString(),
            draft: true,
          };
          await waitFor(
            () =>
              logged.some((line) =>
                line.includes("the github source hit the api rate limit"),
              ),
            1200,
          );
          const callsAtHold = state.calls.length;
          await settle(150);
          assert.equal(
            state.calls.length,
            callsAtHold,
            "no reads ride the held backoff",
          );
          assert.equal(fixture.mails.length, 0, "the held passes wake nobody");
        } finally {
          await cleanup?.();
        }
      });
    } finally {
      console.error = original;
      await gh.close();
      await forgejo.close();
    }
  };
  await holdLeg();

  const wakeLeg = async () => {
    const state = ghState();
    state.pull = mkPull();
    const gh = await startGithub(state);
    const forgejo = await startForgejoFake();
    const logged: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
    };
    try {
      const fixture = fakeContext([{ id: "ses-1", metadata: {} }]);
      fixture.ctx.options = optionsWith(forgejo.url, githubOptions(gh));
      await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
        const cleanup = await boot(fixture);
        try {
          await register(fixture, "ses-1", {
            kind: "github-pr",
            repo: REPO,
            ref: "12",
          });
          await settle(40);
          assert.equal(fixture.mails.length, 0);

          // The api starts refusing with its reset about a second out,
          // and a change pends behind the hold. No assertion rides the
          // hold here: on a loaded runner the hold may expire before
          // the next look, and in the boundary case the first read can
          // land past the reset with no hold armed at all — either way
          // the reads resume at the reset and the wake lands once.
          state.rateLimit = true;
          state.rateLimitReset = Math.floor(Date.now() / 1000) + 1;
          state.pull = {
            ...state.pull,
            updated_at: new Date().toISOString(),
            draft: true,
          };
          await waitFor(() => fixture.mails.length === 1, 2000);
          const text = envelope(fixture.mails[0].text);
          assert.ok(text.includes("GitHub mail — PR change"), text);
          await settle(60);
          assert.equal(fixture.mails.length, 1);
        } finally {
          await cleanup?.();
        }
      });
    } finally {
      console.error = original;
      await gh.close();
      await forgejo.close();
    }
  };
  await wakeLeg();
});
test("a missing token disables the github source with its named line; the Forgejo source still stands; the absent block is silent", async () => {
  const state = ghState();
  state.pull = mkPull();
  const gh = await startGithub(state);
  const forgejo = await startForgejoFake();
  const logged: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  };
  try {
    // A present block with no token: the source is off, said once on its
    // named line, and the Forgejo tools still register a Forgejo watch.
    const fixture = fakeContext([{ id: "ses-1", metadata: {} }]);
    fixture.ctx.options = optionsWith(forgejo.url, { url: gh.url });
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        assert.ok(
          logged.some((line) =>
            line.includes(
              "the github source is off: no api token — set options.watcher.github.token on the watcher's plugins entry, or GITHUB_TOKEN in the host's environment",
            ),
          ),
          logged.join("\n"),
        );
        assert.ok(tool(fixture, "watcher_register"));
        await assert.rejects(
          register(fixture, "ses-1", {
            kind: "github-pr",
            repo: REPO,
            ref: "12",
          }),
          /kind must be one of run, pr, branch, pr-reviews/,
        );
        const forgejoReply = await register(fixture, "ses-1", {
          kind: "run",
          repo: "acme/forgejo-side",
          ref: "18197",
        });
        assert.equal(forgejoReply.ok, true);
        await settle(60);
        // The github source made no read.
        assert.equal(state.calls.length, 0);
      } finally {
        await cleanup?.();
      }
    });

    // An absent block: the source is opt-in, and the absence is silent.
    logged.length = 0;
    const silent = fakeContext([{ id: "ses-1", metadata: {} }]);
    silent.ctx.options = optionsWith(forgejo.url, undefined);
    const cleanup = await boot(silent);
    try {
      assert.ok(
        !logged.some((line) => line.includes("the github source is off")),
        logged.join("\n"),
      );
      await assert.rejects(
        register(silent, "ses-1", {
          kind: "github-issue",
          repo: REPO,
          ref: "7",
        }),
        /kind must be one of run, pr, branch, pr-reviews/,
      );
      await settle(40);
      assert.equal(state.calls.length, 0);
    } finally {
      await cleanup?.();
    }
  } finally {
    console.error = original;
    await gh.close();
    await forgejo.close();
  }
});
test("a row the boundary cannot name is dropped and the page's survivors still wake", async () => {
  const state = ghState();
  state.pull = mkPull();
  // One comment the boundary cannot name (no id) beside one it can.
  state.comments = [
    {
      created_at: new Date(Date.now() - 60_000).toISOString(),
      user: { login: "ghost" },
    },
    mkComment(502),
  ];
  const gh = await startGithub(state);
  const forgejo = await startForgejoFake();
  try {
    const fixture = fakeContext([{ id: "ses-1", metadata: {} }]);
    fixture.ctx.options = optionsWith(forgejo.url, githubOptions(gh));
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        await register(fixture, "ses-1", {
          kind: "github-pr",
          repo: REPO,
          ref: "12",
        });
        await settle(40);
        assert.equal(fixture.mails.length, 0, "the backlog never wakes");

        const arrivedAt = new Date().toISOString();
        state.comments = [
          { created_at: arrivedAt, user: { login: "ghost" } },
          mkComment(503, { created_at: arrivedAt }),
        ];
        state.pull = { ...state.pull, updated_at: arrivedAt };
        await waitFor(() => fixture.mails.length === 1);
        assert.ok(fixture.mails[0].text.includes("comment 503"));
        await settle(60);
        assert.equal(fixture.mails.length, 1);
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await gh.close();
    await forgejo.close();
  }
});
test("a second register on the same repo and number returns the claimed watch; a github-issue watch claims nothing", async () => {
  const state = ghState();
  state.pull = mkPull();
  state.issue = mkIssue();
  const gh = await startGithub(state);
  const forgejo = await startForgejoFake();
  try {
    const fixture = fakeContext([
      { id: "ses-1", metadata: {} },
      { id: "ses-2", metadata: {} },
    ]);
    fixture.ctx.options = optionsWith(forgejo.url, githubOptions(gh));
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        const first = await register(fixture, "ses-1", {
          kind: "github-pr",
          repo: REPO,
          ref: "12",
        });
        const second = await register(fixture, "ses-2", {
          kind: "github-pr",
          repo: REPO,
          ref: "12",
        });
        assert.equal(second.ok, true);
        assert.equal(second.existing, true);
        assert.equal(second.id, first.id);
        assert.equal(second.claimedBy, "ses-1");

        // The issue kind claims nothing: another session's register is
        // its own watch, its own row.
        const issueA = await register(fixture, "ses-1", {
          kind: "github-issue",
          repo: REPO,
          ref: "7",
        });
        const issueB = await register(fixture, "ses-2", {
          kind: "github-issue",
          repo: REPO,
          ref: "7",
        });
        assert.equal(issueB.existing, false);
        assert.notEqual(issueB.id, issueA.id);
        assert.ok(ghRow(fixture, "ses-2", "github-issue"));
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await gh.close();
    await forgejo.close();
  }
});
