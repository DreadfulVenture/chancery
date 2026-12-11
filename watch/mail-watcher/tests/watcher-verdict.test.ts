// The watcher suite's verdict scenarios, split from the mail-watcher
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
  settle,
  stampedWatches,
  startForgejo,
  tool,
  waitFor,
  withEnv,
} from "./watcher-suite.ts";
test("a terminal run delivers its verdict mail once and marks the stamp", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    state.runs.set(
      18197,
      makeRun({ id: 18197, index_in_repo: 62, status: "success" }),
    );
    state.jobs.set(18197, [
      { id: 108411, name: "changes", status: "success" },
      { id: 108412, name: "pre-commit", status: "skipped" },
    ]);
    const fixture = fakeContext(
      [{ id: "ses-1", metadata: {} }],
      NAMED(forgejo.url),
    );
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        const register = tool(fixture, "watcher_register");
        const reply = JSON.parse(
          (
            await register.execute(
              { kind: "run", repo: "acme/widgets", ref: "18197" },
              { sessionID: "ses-1" },
            )
          ).content,
        );

        await waitFor(() => fixture.mails.length === 1);
        const mail = fixture.mails[0];
        assert.equal(mail.sessionID, "ses-1");
        assert.ok(mail.text.startsWith("<system-reminder>"));
        assert.ok(mail.text.endsWith("</system-reminder>"));
        assert.ok(mail.text.includes("Forgejo mail — watch verdict"));
        assert.ok(
          mail.text.includes(`watch ${reply.id} — run 18197 on acme/widgets`),
        );
        assert.ok(mail.text.includes("run 18197 (#62) — success"));
        assert.ok(
          mail.text.includes(
            "url https://example.invalid/acme/widgets/actions/runs/62",
          ),
        );
        assert.ok(
          mail.text.includes("sha 8945c5b991e63715f176ab7d29b451627a577f92"),
        );
        assert.ok(mail.text.includes("duration 24s"));
        assert.ok(
          mail.text.includes("jobs: changes success, pre-commit skipped"),
        );
        assert.ok(
          !mail.text.includes("last lines of job"),
          "a success verdict skips log extraction",
        );

        const row = stampedWatches(fixture, "ses-1").at(0)!;
        assert.deepEqual(row.delivered, { 18197: true });

        // The token rode every request, and the verdict was read through
        // the run record's route.
        assert.deepEqual(
          [...new Set(state.auth.filter(Boolean))],
          [`token ${TOKEN}`],
        );
        assert.ok(
          state.calls.some((call) => call.path.endsWith("/actions/runs/18197")),
        );

        // Delivered once, ever: further ticks re-send nothing.
        await settle(60);
        assert.equal(fixture.mails.length, 1);
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});
test("a failure verdict carries per-job states and the failing job's byte-tail log lines", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    // A log larger than one tail window: the mail may only show lines from
    // the last bytes of the log, with the timestamp envelope unwrapped.
    const filler =
      "2026-11-16T05:04:00.000000Z step running with plenty of output padding\n";
    const early =
      filler.repeat(48) +
      "2026-11-16T05:04:01.000000Z early-line-must-not-appear\n" +
      filler.repeat(40);
    const late = [
      "2026-11-16T05:04:06.5325314Z   ✅  Success - Post actions/checkout@3d3c42e5",
      "2026-11-16T05:04:07.1015753Z \x1b[31merror: prettier found differences\x1b[0m",
      "2026-11-16T05:04:07.2015753Z Job 'pre-commit' failed",
      "2026-11-16T05:04:07.3015753Z 🏁  Job failed",
    ].join("\n");
    const failingJobs = [
      { id: 108411, name: "changes", status: "success" },
      { id: 108412, name: "pre-commit", status: "failure" },
      { id: 108413, name: "test", status: "skipped" },
    ];
    state.runs.set(
      18196,
      makeRun({ id: 18196, index_in_repo: 61, status: "failure" }),
    );
    state.jobs.set(18196, failingJobs);
    state.logs.set(108412, early + late);

    const fixture = fakeContext(
      [{ id: "ses-1", metadata: {} }],
      NAMED(forgejo.url),
    );
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        await tool(fixture, "watcher_register").execute(
          { kind: "run", repo: "acme/widgets", ref: "18196" },
          { sessionID: "ses-1" },
        );
        await waitFor(() => fixture.mails.length === 1);
        const mail = fixture.mails[0].text;

        assert.ok(mail.includes("run 18196 (#61) — failure"));
        assert.ok(
          mail.includes(
            "jobs: changes success, pre-commit failure, test skipped",
          ),
        );
        assert.ok(mail.includes('last lines of job "pre-commit":'));
        // The envelope comes off: no ISO timestamps, no ANSI codes.
        assert.ok(!/2026-11-16T05:04/.test(mail));
        // The assertion looks for the ESC byte itself; a control
        // character in a regex is the point here, so the rule is
        // exempted inline.
        // oxlint-disable-next-line no-control-regex
        assert.ok(!/\x1b\[/.test(mail));
        assert.ok(mail.includes("error: prettier found differences"));
        assert.ok(mail.includes("Job 'pre-commit' failed"));
        assert.ok(
          !mail.includes("early-line-must-not-appear"),
          "the mail shows the byte-tail of the log, not the head",
        );
        // The tail read rode the log route, bounded by max_bytes.
        assert.ok(
          state.calls.some(
            (call) =>
              call.path.endsWith("/jobs/108412/logs") &&
              call.query.max_bytes === "2048",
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
test("a non-terminal or unfamiliar run never delivers; a later terminal state does", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    const run = makeRun({ id: 18197, index_in_repo: 62, status: "running" });
    state.runs.set(18197, run);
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
        await settle(60);
        assert.equal(fixture.mails.length, 0);

        run.status = "galloping"; // a status this watcher does not know
        await settle(60);
        assert.equal(fixture.mails.length, 0);

        run.status = "failure";
        state.jobs.set(18197, [
          { id: 108412, name: "pre-commit", status: "failure" },
        ]);
        await waitFor(() => fixture.mails.length === 1);
        assert.ok(fixture.mails[0].text.includes("— failure"));
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});
test("a pr watch follows its head across pushes; every run of the head delivers once", async () => {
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
      18198,
      makeRun({
        id: 18198,
        index_in_repo: 63,
        status: "failure",
        commit_sha: SHA_ONE,
        html_url: "https://example.invalid/acme/widgets/actions/runs/63",
      }),
    );
    state.jobs.set(18198, [
      { id: 108412, name: "pre-commit", status: "failure" },
    ]);
    state.logs.set(
      108412,
      "2026-11-16T05:04:07.1015753Z Job 'pre-commit' failed",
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
        const headListed = () =>
          state.calls.some(
            (call) =>
              call.path.endsWith("/actions/runs") &&
              call.query.head_sha === SHA_ONE,
          );
        await waitFor(headListed);
        await waitFor(() => fixture.mails.length === 2);
        const runIds = fixture.mails
          .map((mail) => /run (1819[78]) /.exec(mail.text)?.[1])
          .sort();
        assert.deepEqual(runIds, ["18197", "18198"]);
        assert.ok(
          fixture.mails.some((mail) =>
            mail.text.includes("Job 'pre-commit' failed"),
          ),
        );
        assert.ok(reply.id);

        // A later push on the same head: new runs of the same watch.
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
        await waitFor(() => fixture.mails.length === 3);
        const row = stampedWatches(fixture, "ses-1").at(0)!;
        // The pending baseline's timeline read carries a floor marker too
        // (DV-787); the assertions read the run markers' own shape.
        const runMarkers = Object.fromEntries(
          Object.entries(row.delivered).filter(
            ([key]) => !key.startsWith("scheduled-since-"),
          ),
        );
        assert.deepEqual(runMarkers, {
          18197: true,
          18198: true,
          18199: true,
        });
        assert.equal(row.id, reply.id);
        // The head rides as the full sha the pull request resolved to;
        // the live server matches nothing for a short one.
        const listedShas = new Set(
          state.calls
            .filter((call) => call.path.endsWith("/actions/runs"))
            .map((call) => call.query.head_sha),
        );
        assert.deepEqual([...listedShas].sort(), [SHA_ONE, SHA_TWO].sort());
        for (const sha of listedShas) {
          assert.match(String(sha), /^[0-9a-f]{40}$/);
        }

        await settle(60);
        assert.equal(fixture.mails.length, 3, "no verdict repeats");
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});

test("a null runs answer with a baseline base marker delivers the extras, not a throw", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    const BASE_ONE = "49583ae5f3f234e83f61027992b56271acbf1ffa";
    state.prHeads.set("43", "1".repeat(40));
    state.prBases.set("43", BASE_ONE);

    // The register rides an outage: its baseline read cannot run, the
    // row is stamped baseline-pending, and the first pass carries the
    // baseline base marker as the pass's extras.
    state.outage = true;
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
        state.outage = false;

        // The runs listing answers a shape the parser refuses: the
        // poll's read is a queue-only answer with no events — and the
        // baseline extras ride it delivered, not spread into a throw.
        state.runsAnswer = { no_workflow_runs_here: true };
        const logged: string[] = [];
        const original = console.error;
        console.error = (...args: unknown[]) => {
          logged.push(args.map(String).join(" "));
        };
        try {
          // The pass has to fit its loopback reads and its stamp write
          // inside the window, so the marker's own arrival is the
          // window: retried until the stamp carries it, never a fixed
          // wait the slow machine flakes on.
          await waitFor(
            () =>
              stampedWatches(fixture, "ses-1").at(0)!.delivered[
                `base-${BASE_ONE}`
              ] === true,
          );
        } finally {
          console.error = original;
        }
        const row = stampedWatches(fixture, "ses-1").at(0)!;
        assert.ok(
          row.delivered[`base-${BASE_ONE}`] === true,
          "the baseline base marker was spent with the extras",
        );
        assert.deepEqual(fixture.mails, []);
        assert.equal(
          logged.filter((line) => line.includes("poll failed")).length,
          0,
          `the pass threw instead of delivering the extras: ${logged.find((line) => line.includes("poll failed"))}`,
        );

        // The watch is alive after the refused listing: a real run
        // delivers its verdict once the answer parses again.
        state.runsAnswer = undefined;
        state.runs.set(
          18197,
          makeRun({
            id: 18197,
            index_in_repo: 62,
            status: "success",
            commit_sha: "1".repeat(40),
          }),
        );
        await waitFor(() => fixture.mails.length === 1);
        assert.ok(fixture.mails[0].text.includes("run 18197"));
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});

test("a pr watch wakes when the base moves under the PR and never on an unchanged base", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    const BASE_ONE = "49583ae5f3f234e83f61027992b56271acbf1ffa";
    const BASE_TWO = "879fe5e67e4dbcdb277b5372abd39c7c5ceae1de";
    const BASE_THREE = "c7e5f4a3b2d1e0f987654321fedcba9876543210";
    state.prHeads.set("43", "1".repeat(40));
    state.prBases.set("43", BASE_ONE);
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

        // The register baseline spends the base whole: no mail, and an
        // unchanged base never wakes — the marker carries the base the
        // watch already saw.
        await settle(60);
        assert.equal(fixture.mails.length, 0);

        // The base moves under the PR: one wake, naming the new base.
        state.prBases.set("43", BASE_TWO);
        await waitFor(() => fixture.mails.length === 1);
        assert.ok(fixture.mails[0].text.includes("watch base move"));
        assert.ok(
          fixture.mails[0].text.includes("the base moved under the PR"),
        );
        assert.ok(fixture.mails[0].text.includes(BASE_TWO));
        assert.ok(!fixture.mails[0].text.includes(BASE_ONE));

        // Delivered once, ever: the same base's further passes wake
        // nothing.
        await settle(60);
        assert.equal(fixture.mails.length, 1);

        // A second move wakes again, once.
        state.prBases.set("43", BASE_THREE);
        await waitFor(() => fixture.mails.length === 2);
        assert.ok(fixture.mails[1].text.includes(BASE_THREE));
        await settle(60);
        assert.equal(fixture.mails.length, 2);
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});

test("a pr watch wakes when its PR falls out of mergeable and again when it returns, one wake per flip", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    state.prHeads.set("43", "1".repeat(40));
    state.prBases.set("43", "2".repeat(40));
    state.prMergeable.set("43", true);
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

        // The register baseline spends the state it answered: no mail.
        await settle(60);
        assert.equal(fixture.mails.length, 0);

        // The PR falls out of mergeable: one wake, naming the flip and
        // the PR's url.
        state.prMergeable.set("43", false);
        await waitFor(() => fixture.mails.length === 1);
        assert.ok(fixture.mails[0].text.includes("watch mergeable"));
        assert.ok(fixture.mails[0].text.includes("no longer mergeable"));
        assert.ok(
          fixture.mails[0].text.includes(
            "url https://forge.example.invalid/acme/widgets/pulls/43",
          ),
        );

        // Delivered once, ever: repeat looks at the same state wake
        // nothing.
        await settle(60);
        assert.equal(fixture.mails.length, 1);

        // The rebase lands — a new head sha, the base unchanged — and
        // the PR is mergeable again: one more wake.
        state.prHeads.set("43", "3".repeat(40));
        state.prMergeable.set("43", true);
        await waitFor(() => fixture.mails.length === 2);
        assert.ok(fixture.mails[1].text.includes("mergeable again"));
        await settle(60);
        assert.equal(fixture.mails.length, 2);
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});

test("a pr watch registered on a PR that is already unmergeable wakes on the return to mergeable, never on the registered state", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    state.prHeads.set("43", "1".repeat(40));
    state.prBases.set("43", "2".repeat(40));
    state.prMergeable.set("43", false);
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

        // The register read answered the conflict itself: the state it
        // saw is the spent baseline, and no wake rides it.
        await settle(60);
        assert.equal(fixture.mails.length, 0);

        // The rebase lands — a new head sha — and the PR is mergeable
        // again: the first flip after the register wakes.
        state.prHeads.set("43", "3".repeat(40));
        state.prMergeable.set("43", true);
        await waitFor(() => fixture.mails.length === 1);
        assert.ok(fixture.mails[0].text.includes("mergeable again"));
        await settle(60);
        assert.equal(fixture.mails.length, 1);
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});

test("a not-yet-computed mergeable field is never a flip or a value; the first trusted word is the silent baseline", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    state.prHeads.set("43", "1".repeat(40));
    state.prBases.set("43", "2".repeat(40));
    state.prMergeable.set("43", null);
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

        // Null answered nothing the watch could record, and no wake
        // rides it.
        await settle(60);
        assert.equal(fixture.mails.length, 0);

        // The first trusted word is the baseline, spent silently — the
        // watch never mails a state it never saw, and the first mail
        // only ever fires on a real flip.
        state.prMergeable.set("43", false);
        await settle(60);
        assert.equal(fixture.mails.length, 0);

        // The rebase lands — a new head sha — and the PR is mergeable
        // again: the flip wake names the transition.
        state.prHeads.set("43", "3".repeat(40));
        state.prMergeable.set("43", true);
        await waitFor(() => fixture.mails.length === 1);
        assert.ok(fixture.mails[0].text.includes("mergeable again"));
        await settle(60);
        assert.equal(fixture.mails.length, 1);
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});

test("a push to a still-mergeable PR mails nothing — the leg wakes on the flip, not the sha", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    state.prHeads.set("43", "1".repeat(40));
    state.prBases.set("43", "2".repeat(40));
    state.prMergeable.set("43", true);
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

        // The register baseline spends the state it answered: no mail.
        await settle(60);
        assert.equal(fixture.mails.length, 0);

        // A push moves the head with the PR still mergeable: no wake —
        // the fresh word equals the row's last seen value, whatever the
        // sha does.
        state.prHeads.set("43", "4".repeat(40));
        await settle(60);
        assert.equal(fixture.mails.length, 0);

        // The flip the push eventually causes wakes once.
        state.prMergeable.set("43", false);
        await waitFor(() => fixture.mails.length === 1);
        assert.ok(fixture.mails[0].text.includes("no longer mergeable"));
        await settle(60);
        assert.equal(fixture.mails.length, 1);
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});

test("a revisited base sha still wakes the return — the last seen value carries the dedupe", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    const HEAD_ONE = "1".repeat(40);
    const BASE_ONE = "2".repeat(40);
    const BASE_TWO = "3".repeat(40);
    state.prHeads.set("43", HEAD_ONE);
    state.prBases.set("43", BASE_ONE);
    state.prMergeable.set("43", true);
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

        // The register read answered mergeable at (H1, B1).
        await settle(60);
        assert.equal(fixture.mails.length, 0);

        // The base force-pushes to B2 and the PR conflicts: the base
        // move's wake rides this pass and ends it, the mergeable wake
        // answers on the next one — two mails.
        state.prBases.set("43", BASE_TWO);
        state.prMergeable.set("43", false);
        await waitFor(() => fixture.mails.length === 2);
        assert.ok(fixture.mails[0].text.includes("watch base move"));
        assert.ok(fixture.mails[1].text.includes("no longer mergeable"));
        await settle(60);
        assert.equal(fixture.mails.length, 2);

        // The base force-pushes back to B1 — a sha the watch already
        // carried at register — and the PR is mergeable again: the
        // return wake fires, never swallowed by the register-time sha.
        // The base leg stays silent on the revisit (its own register
        // marker carries B1); the mergeable wake is the third mail.
        state.prBases.set("43", BASE_ONE);
        state.prMergeable.set("43", true);
        await waitFor(() => fixture.mails.length === 3);
        assert.ok(fixture.mails[2].text.includes("mergeable again"));
        await settle(60);
        assert.equal(fixture.mails.length, 3);
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});

test("a pair whose word moves twice wakes both times — the id names the observation, never the value", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    state.prHeads.set("43", "1".repeat(40));
    state.prBases.set("43", "2".repeat(40));
    state.prMergeable.set("43", true);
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

        // The register read answered mergeable.
        await settle(60);
        assert.equal(fixture.mails.length, 0);

        // The word moves twice at the same head/base pair: conflict,
        // mergeable again, conflict — every flip wakes, and no id the
        // earlier wake delivered absorbs the third.
        state.prMergeable.set("43", false);
        await waitFor(() => fixture.mails.length === 1);
        assert.ok(fixture.mails[0].text.includes("no longer mergeable"));
        state.prMergeable.set("43", true);
        await waitFor(() => fixture.mails.length === 2);
        assert.ok(fixture.mails[1].text.includes("mergeable again"));
        state.prMergeable.set("43", false);
        await waitFor(() => fixture.mails.length === 3);
        assert.ok(fixture.mails[2].text.includes("no longer mergeable"));
        await settle(60);
        assert.equal(fixture.mails.length, 3);
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});

test("a failed stamp write leaves the word stale and the next pass retries the wake", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    state.prHeads.set("43", "1".repeat(40));
    state.prBases.set("43", "2".repeat(40));
    state.prMergeable.set("43", true);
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

        // The register read answered mergeable.
        await settle(60);
        assert.equal(fixture.mails.length, 0);

        // The stamp writes fail until the test releases them: the wake's
        // mark cannot commit, the word stays what the register spent,
        // and no mail rides the failed passes.
        const original = fixture.ctx.session.update;
        let released = false;
        fixture.ctx.session.update = async (input: unknown) => {
          if (!released) throw new Error("stamp write failed");
          return original(input);
        };
        state.prMergeable.set("43", false);
        await settle(60);
        assert.equal(fixture.mails.length, 0);
        assert.equal(
          stampedWatches(fixture, "ses-1").at(0)?.mergeableLast,
          true,
          "the failed write left the row's word stale",
        );

        // The writes work again: the next pass re-emits against the
        // stale word and the wake lands, once.
        released = true;
        await waitFor(() => fixture.mails.length === 1);
        assert.ok(fixture.mails[0].text.includes("no longer mergeable"));
        await settle(60);
        assert.equal(fixture.mails.length, 1);
        assert.equal(
          stampedWatches(fixture, "ses-1").at(0)?.mergeableLast,
          false,
          "the committed retry moved the row's word",
        );
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});

test("a run row's duration arrives as int64 nanoseconds, parses, and wakes", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    // Every started run carries its duration as a number of nanoseconds
    // (1284000000000 is the twenty-one minutes this row renders).
    state.runs.set(
      18197,
      makeRun({ id: 18197, index_in_repo: 62, duration: 1284000000000 }),
    );
    state.jobs.set(18197, [{ id: 108411, name: "changes", status: "success" }]);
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

        await waitFor(() => fixture.mails.length === 1);
        assert.ok(fixture.mails[0].text.includes("run 18197 (#62) — success"));
        assert.ok(fixture.mails[0].text.includes("duration 21m24s"));

        const row = stampedWatches(fixture, "ses-1").at(0)!;
        assert.deepEqual(row.delivered, { 18197: true });
        await settle(60);
        assert.equal(fixture.mails.length, 1);
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});

test("a run row's string duration stays accepted as the second form", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    // A string duration is not the api's own answer, yet a row that
    // carries one still parses — the decorative leaf never drops a
    // verdict.
    state.runs.set(
      18197,
      makeRun({ id: 18197, index_in_repo: 62, duration: "24s" }),
    );
    state.jobs.set(18197, [{ id: 108411, name: "changes", status: "success" }]);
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

        await waitFor(() => fixture.mails.length === 1);
        assert.ok(fixture.mails[0].text.includes("run 18197 (#62) — success"));
        assert.ok(fixture.mails[0].text.includes("duration 24s"));

        const row = stampedWatches(fixture, "ses-1").at(0)!;
        assert.deepEqual(row.delivered, { 18197: true });
        await settle(60);
        assert.equal(fixture.mails.length, 1);
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});
