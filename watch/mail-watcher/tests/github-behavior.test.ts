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
import { GitHubSource } from "../github/source.ts";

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
          /kind must be one of run, pr, branch, pr-reviews, pr-ci/,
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
        /kind must be one of run, pr, branch, pr-reviews, pr-ci/,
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

// A github-pr watch registered while the api fails, with one review and
// one comment as its backlog: `arrive` lands what the outage hides,
// then the api recovers and the pass settles. The arrive's boundary
// argument is the pending row's own split point, so the arrived stamps
// it writes sit a full minute past it — the backlog side stays out of
// reach under any load, where a wall-clock offset from the test start
// can be overtaken by a slow boot and register. The recovery wait
// reads the journal, never a clock: `settled` names the ids the pass
// must have marked when the row is no longer pending, and the probe
// drives the passes itself so the answer turns on the pass's work, not
// on timer gaps.
const pendingThenRecovered = async (
  arrive: (state: ReturnType<typeof ghState>, boundary: number) => void,
  settled: Record<string, boolean>,
) => {
  const state = ghState();
  state.pull = mkPull();
  state.reviews = [mkReview(101)];
  state.comments = [mkComment(201)];
  state.outage = true;
  const gh = await startGithub(state);
  const forgejo = await startForgejoFake();
  try {
    const fixture = fakeContext([{ id: "ses-1", metadata: {} }]);
    fixture.ctx.options = optionsWith(forgejo.url, githubOptions(gh));
    let row: ReturnType<typeof ghRow>;
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        await register(fixture, "ses-1", {
          kind: "github-pr",
          repo: REPO,
          ref: "12",
        });
        await waitFor(() => ghRow(fixture, "ses-1", "github-pr") !== undefined);
        const pending = ghRow(fixture, "ses-1", "github-pr")!;
        assert.equal(pending.baseline, "pending");
        assert.equal(typeof pending.baselineAt, "number");
        arrive(state, Number(pending.baselineAt));
        await settle(10);
        assert.equal(fixture.mails.length, 0);
        state.outage = false;
        await waitFor(() => {
          // The probe drives the passes itself: a wake while a pass is
          // polling re-arms at its end, so the recovery pass runs
          // back-to-back with the outage ones instead of waiting on the
          // poll timer's own pacing. The property reads the journal —
          // the stamps the pass wrote — never a clock. The budget is a
          // tick count that outlasts the pass under a loaded runner;
          // a healthy run still exits after a handful of ticks.
          fixture.kernel?.wake();
          row = ghRow(fixture, "ses-1", "github-pr");
          const delivered = (row?.delivered ?? {}) as Record<string, boolean>;
          return (
            row !== undefined &&
            row.baseline === undefined &&
            row.baselineAt === undefined &&
            Object.keys(settled).every((id) => delivered[id] === true)
          );
        }, 20000);
        await settle(60);
        row = ghRow(fixture, "ses-1", "github-pr")!;
        assert.equal(row.baselineAt, undefined);
      } finally {
        await cleanup?.();
      }
    });
    return { mails: fixture.mails.map((mail) => mail.text), row: row! };
  } finally {
    await gh.close();
    await forgejo.close();
  }
};

test("a review and a comment made while the register's baseline read was failing each wake once when the api recovers; the backlog never does", async () => {
  const { mails, row } = await pendingThenRecovered(
    (state, boundary) => {
      const later = new Date(boundary + 60_000).toISOString();
      state.reviews.push(mkReview(102, { submitted_at: later }));
      state.comments.push(mkComment(202, { created_at: later }));
      state.pull = mkPull({ updated_at: later });
    },
    { r101: true, c201: true, r102: true, c202: true },
  );
  assert.equal(mails.length, 2, mails.join("\n---\n"));
  assert.ok(mails.some((text) => text.includes("review 102 by ada")));
  assert.ok(mails.some((text) => text.includes("comment 202")));
  assert.ok(!mails.some((text) => text.includes("review 101")));
  assert.ok(!mails.some((text) => text.includes("comment 201")));
  assert.ok(
    !mails.some((text) => text.includes("— changed")),
    "the comment accounts for the bump",
  );
  assert.deepEqual(row.delivered, {
    r101: true,
    c201: true,
    r102: true,
    c202: true,
  });
});

test("a record bump no item accounts for, made while the register's baseline read was failing, wakes once as the change", async () => {
  let later = "";
  const settled: Record<string, boolean> = { r101: true, c201: true };
  const { mails, row } = await pendingThenRecovered((state, boundary) => {
    later = new Date(boundary + 60_000).toISOString();
    settled[`chg@${later}`] = true;
    state.pull = mkPull({ updated_at: later });
  }, settled);
  assert.equal(mails.length, 1, mails.join("\n---\n"));
  assert.ok(mails[0].includes("— changed"), mails[0]);
  assert.deepEqual(row.delivered, {
    r101: true,
    c201: true,
    [`chg@${later}`]: true,
  });
});

test("a github register whose record read answers 404 refuses named and stamps no row", async () => {
  const state = ghState();
  // The fake answers 404 on the pulls record while the row is null —
  // the api's own answer for a record the credential cannot see.
  state.pull = null;
  const gh = await startGithub(state);
  const forgejo = await startForgejoFake();
  try {
    const fixture = fakeContext([{ id: "ses-1", metadata: {} }]);
    fixture.ctx.options = optionsWith(forgejo.url, githubOptions(gh));
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        await assert.rejects(
          register(fixture, "ses-1", {
            kind: "github-pr",
            repo: REPO,
            ref: "12",
          }),
          /the record read answered HTTP 404.*absent for this credential.*SAML SSO/s,
        );
        await settle(20);
        assert.equal(
          ghRow(fixture, "ses-1", "github-pr"),
          undefined,
          "no watch was registered",
        );
        assert.equal(fixture.mails.length, 0);
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await gh.close();
    await forgejo.close();
  }
});
test("a github register whose record read answers 403 with the SSO challenge refuses named and stamps no row", async () => {
  const state = ghState();
  // The fake answers the record route 403 with the api's SSO challenge
  // header — GitHub's answer for an org-enforced SAML repo this token
  // cannot authorize. The refusal can only fire through the header: a
  // plain 403 keeps the pending path (the next test).
  state.record403 = "sso";
  const gh = await startGithub(state);
  const forgejo = await startForgejoFake();
  try {
    const fixture = fakeContext([{ id: "ses-1", metadata: {} }]);
    fixture.ctx.options = optionsWith(forgejo.url, githubOptions(gh));
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        await assert.rejects(
          register(fixture, "ses-1", {
            kind: "github-pr",
            repo: REPO,
            ref: "12",
          }),
          /the record read answered HTTP 403.*absent for this credential.*GitHub answers 404.*or 403 with an SSO challenge.*No watch was registered/s,
        );
        await settle(20);
        assert.equal(
          ghRow(fixture, "ses-1", "github-pr"),
          undefined,
          "no watch was registered",
        );
        assert.equal(fixture.mails.length, 0);
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await gh.close();
    await forgejo.close();
  }
});

test("a github register whose record read answers a plain 403 stamps baseline-pending — the transient path", async () => {
  const state = ghState();
  // The same status without the SSO header — no rate-limit reset, no
  // challenge — is not a terminal answer: the watch pends.
  state.record403 = "plain";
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
        await waitFor(() => ghRow(fixture, "ses-1", "github-pr"));
        const row = ghRow(fixture, "ses-1", "github-pr")!;
        assert.equal(row.baseline, "pending");
        assert.equal(typeof row.baselineAt, "number");
        assert.deepEqual(row.delivered, {});
        assert.equal(fixture.mails.length, 0);
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await gh.close();
    await forgejo.close();
  }
});

test("a reviews or comments page whose every row fails the boundary is a failed read: the register pends, and the healed wire's backlog never wakes", async () => {
  const state = ghState();
  state.pull = mkPull();
  state.reviews = [{ gone: "not a review" }];
  state.comments = [{ gone: "not a comment" }];
  const gh = await startGithub(state);
  const forgejo = await startForgejoFake();
  try {
    const fixture = fakeContext([{ id: "ses-1", metadata: {} }]);
    fixture.ctx.options = optionsWith(forgejo.url, githubOptions(gh));
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        // The record reads, the pages do not: the baseline read answers
        // null and the row stamps pending.
        await register(fixture, "ses-1", {
          kind: "github-pr",
          repo: REPO,
          ref: "12",
        });
        await waitFor(() => ghRow(fixture, "ses-1", "github-pr"));
        assert.equal(ghRow(fixture, "ses-1", "github-pr")!.baseline, "pending");
        assert.equal(fixture.mails.length, 0);

        // The wire heals with the pages' real backlog (older than the
        // register): the split spends it without waking, and the record
        // bump — no item accounts for it — wakes once as the change.
        const later = new Date(Date.now() + 1000).toISOString();
        state.reviews = [mkReview(101)];
        state.comments = [mkComment(201)];
        state.pull = mkPull({ updated_at: later });
        await waitFor(
          () => ghRow(fixture, "ses-1", "github-pr")!.baseline === undefined,
        );
        await waitFor(() => fixture.mails.length === 1);
        assert.ok(
          fixture.mails[0].text.includes("— changed"),
          fixture.mails[0],
        );
        await settle(60);
        assert.equal(fixture.mails.length, 1, "the backlog never wakes");
        assert.deepEqual(ghRow(fixture, "ses-1", "github-pr")!.delivered, {
          r101: true,
          c201: true,
          [`chg@${later}`]: true,
        });
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await gh.close();
    await forgejo.close();
  }
});

test("a github pending row stamped without a register time holds: nothing spends, nothing wakes, the remedy is said once", async () => {
  const later = new Date(Date.now() + 60_000).toISOString();
  const state = ghState();
  state.pull = mkPull({ updated_at: later });
  state.reviews = [mkReview(101), mkReview(102, { submitted_at: later })];
  state.comments = [mkComment(202, { created_at: later })];
  const gh = await startGithub(state);
  const forgejo = await startForgejoFake();
  const logged: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  };
  try {
    const fixture = fakeContext([
      {
        id: "ses-1",
        metadata: {
          chancery: {
            watches: [
              {
                id: "w-legacy1",
                session: "ses-1",
                kind: "github-pr",
                repo: REPO,
                ref: "12",
                baseline: "pending",
                delivered: {},
              },
            ],
          },
        },
      },
    ]);
    fixture.ctx.options = optionsWith(forgejo.url, githubOptions(gh));
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        await waitFor(() =>
          logged.some(
            (line) =>
              line.includes("w-legacy1") &&
              line.includes("neither spends nor wakes"),
          ),
        );
        await settle(60);
        const row = ghRow(fixture, "ses-1", "github-pr")!;
        assert.equal(row.baseline, "pending", "the hold keeps the flag");
        assert.equal(row.baselineAt, undefined, "the hold stamps no time");
        assert.deepEqual(row.delivered, {}, "the hold spends nothing");
        assert.equal(fixture.mails.length, 0, "the hold wakes nobody");
        assert.equal(
          logged.filter(
            (line) =>
              line.includes("w-legacy1") &&
              line.includes("neither spends nor wakes"),
          ).length,
          1,
          "the remedy is said once, not once per pass",
        );
        assert.equal(
          state.calls.length,
          0,
          "a held watch makes no reads at all",
        );
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    console.error = original;
    await gh.close();
    await forgejo.close();
  }
});

test("the github leg's pass budget refuses a fresh read once the deadline is spent — named, said once per pass", async () => {
  const state = ghState();
  state.pull = mkPull();
  // Every answer sleeps past the budget: the pass's first fresh read
  // starts inside it and settles, the second trips.
  state.delayMs = 40;
  const gh = await startGithub(state);
  const debugLines: Array<Record<string, unknown>> = [];
  const source = new GitHubSource({
    debug: (op, attrs) => debugLines.push({ op, ...attrs }),
    legBudgetMs: 30,
  });
  try {
    assert.equal(source.ready({ github: githubOptions(gh) }).ok, true);
    const row = {
      source: "github",
      id: "w-budget",
      session: "ses-budget",
      kind: "github-pr",
      repo: REPO,
      ref: "12",
      delivered: {},
    } as unknown as Parameters<GitHubSource["poll"]>[0];
    const cursor = { delivered: {}, baselinePending: false, baselineAt: null };
    await assert.rejects(
      source.poll(row, cursor as never, { memo: new Map() }),
      /the github leg ran out its pass budget/,
    );
    const notes = debugLines.filter((line) => line.op === "github.leg.budget");
    assert.equal(notes.length, 1, "the trip is said once per pass");
    assert.ok(
      String(notes[0]?.why).includes("ran out its 30ms pass budget"),
      JSON.stringify(notes),
    );
  } finally {
    await gh.close();
  }
});
