// The github watcher suite's check-run scenarios: third-party check runs
// joining a head's CI verdict beside its workflow runs and statuses, over
// the loopback fake's check-run route.

import test from "node:test";
import assert from "node:assert/strict";
import {
  REPO,
  envelope,
  ghRow,
  ghState,
  incompleteLine,
  mkCheckRun,
  mkPull,
  mkReview,
  mkWorkflowRun,
  passesOver,
  register,
  waitFor,
  withWatcher,
} from "./github-suite.ts";

const SHA_A = "a".repeat(40);
const CHECKS = "/check-runs";

async function checksVerdictMail(
  checks: Record<string, unknown>[],
  runs: Record<string, unknown>[] = [],
) {
  const state = ghState();
  state.branches.main = SHA_A;
  state.workflowRuns[SHA_A] = runs;
  state.checkRuns[SHA_A] = checks;
  let text = "";
  await withWatcher(state, async (fixture) => {
    await register(fixture, "ses-1", {
      kind: "github-branch",
      repo: REPO,
      ref: "main",
    });
    await waitFor(() => fixture.mails.length === 1);
    text = envelope(fixture.mails[0].text);
  });
  return text;
}

test("a third-party check run in any unfinished status holds a finished run set, then its failure fails the head by name", async () => {
  const state = ghState();
  state.pull = mkPull({ head: { sha: SHA_A } });
  state.workflowRuns[SHA_A] = [mkWorkflowRun(1)];
  await withWatcher(state, async (fixture) => {
    await register(fixture, "ses-1", {
      kind: "github-pr",
      repo: REPO,
      ref: "12",
    });
    for (const status of [
      "queued",
      "in_progress",
      "waiting",
      "requested",
      "pending",
    ]) {
      state.checkRuns[SHA_A] = [
        mkCheckRun(9, { name: "Review Bot", status, conclusion: null }),
      ];
      await passesOver(state, CHECKS, 2);
      assert.equal(fixture.mails.length, 0, `a ${status} check holds`);
    }

    state.checkRuns[SHA_A] = [
      mkCheckRun(9, { name: "Review Bot", conclusion: "failure" }),
    ];
    await waitFor(() => fixture.mails.length === 1);
    const text = envelope(fixture.mails[0].text);
    assert.ok(text.includes(`CI failure on ${SHA_A}`), text);
    assert.ok(text.includes("workflow runs 1, statuses 0, check runs 1"), text);
    assert.match(text, /failing: Review Bot$/m);
    assert.ok(
      text.includes("url https://github.example.invalid/acme/widgets/runs/9"),
      text,
    );
    assert.ok(!text.includes("summary"), text);
  });
});

test("a head reporting through third-party check runs alone gets its verdict", async () => {
  const text = await checksVerdictMail([mkCheckRun(1), mkCheckRun(2)]);
  assert.ok(text.includes(`CI success on ${SHA_A}`), text);
  assert.ok(text.includes("workflow runs 0, statuses 0, check runs 2"), text);
});

test("Actions jobs in the check-run list are judged once, by their workflow runs", async () => {
  const text = await checksVerdictMail(
    [
      mkCheckRun(1, { name: "build", app: { slug: "github-actions" } }),
      mkCheckRun(2, {
        name: "test",
        app: { slug: "github-actions" },
        conclusion: "failure",
      }),
      mkCheckRun(3, { name: "Review Bot" }),
    ],
    [mkWorkflowRun(1)],
  );
  assert.ok(text.includes(`CI success on ${SHA_A}`), text);
  assert.ok(text.includes("workflow runs 1, statuses 0, check runs 1"), text);
  assert.ok(!text.includes("failing"), text);
});

test("a cancelled check run replaced by a later run of the same app and name drops out; another app's same-named run never excuses it", async () => {
  const replaced = await checksVerdictMail([
    mkCheckRun(1, {
      name: "Review Bot",
      conclusion: "cancelled",
      started_at: "2026-11-30T04:25:10Z",
    }),
    mkCheckRun(2, { name: "Review Bot", started_at: "2026-11-30T04:25:20Z" }),
  ]);
  assert.ok(replaced.includes(`CI success on ${SHA_A}`), replaced);
  assert.ok(replaced.includes("check runs 1"), replaced);

  const otherApp = await checksVerdictMail([
    mkCheckRun(1, {
      name: "scan",
      conclusion: "cancelled",
      started_at: "2026-11-30T04:25:10Z",
    }),
    mkCheckRun(2, {
      name: "scan",
      app: { slug: "security-scanner" },
      started_at: "2026-11-30T04:25:20Z",
    }),
  ]);
  assert.ok(otherApp.includes(`CI failure on ${SHA_A}`), otherApp);
  assert.match(otherApp, /failing: scan$/m);
});

test("a third-party check run concluded action_required, timed_out, or stale fails the head", async () => {
  const text = await checksVerdictMail([
    mkCheckRun(1, { name: "needs-person", conclusion: "action_required" }),
    mkCheckRun(2, { name: "slow", conclusion: "timed_out" }),
    mkCheckRun(3, { name: "abandoned", conclusion: "stale" }),
    mkCheckRun(4, { name: "fine", conclusion: "neutral" }),
    mkCheckRun(5, { name: "unused", conclusion: "skipped" }),
  ]);
  assert.ok(text.includes(`CI failure on ${SHA_A}`), text);
  assert.match(text, /failing: needs-person, slow, abandoned$/m);
});

test("a check-run route that refuses the token fails the CI read named, with no fallback verdict and no rate-limit backoff", async () => {
  const state = ghState();
  state.pull = mkPull({ head: { sha: SHA_A } });
  state.workflowRuns[SHA_A] = [mkWorkflowRun(1)];
  state.checksForbidden = true;
  const logged: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  };
  try {
    await withWatcher(
      state,
      async (fixture) => {
        await register(fixture, "ses-1", {
          kind: "github-pr",
          repo: REPO,
          ref: "12",
        });
        await passesOver(state, CHECKS, 3);
        assert.equal(fixture.mails.length, 0);
        const unread = logged.find((entry) => entry.includes("head.ci.unread"));
        assert.ok(
          unread?.includes("/check-runs → HTTP 403"),
          logged.join("\n"),
        );
        assert.ok(
          !logged.some((entry) => entry.includes("hit the api rate limit")),
          logged.join("\n"),
        );

        // The pull request's other wakes still go.
        state.reviews = [
          mkReview(102, { submitted_at: new Date().toISOString() }),
        ];
        await waitFor(() => fixture.mails.length === 1);
        assert.ok(fixture.mails[0].text.includes("GitHub mail — PR review"));
        assert.equal(
          ghRow(fixture, "ses-1", "github-pr")!.delivered![`ci@${SHA_A}`],
          undefined,
        );

        state.checksForbidden = false;
        await waitFor(() => fixture.mails.length === 2);
        assert.ok(fixture.mails[1].text.includes(`CI success on ${SHA_A}`));
      },
      { MEMORY_SPAN_LOG: "debug" },
    );
  } finally {
    console.error = original;
  }
});

test("a head whose check runs pass the page cap holds its verdict, Actions rows included in the count", async () => {
  const state = ghState();
  state.branches.main = SHA_A;
  state.workflowRuns[SHA_A] = [mkWorkflowRun(1)];
  state.checkRuns[SHA_A] = Array.from({ length: 501 }, (_, i) =>
    mkCheckRun(i + 1, { app: { slug: "github-actions" } }),
  );
  const line = await incompleteLine(state);
  assert.ok(line.includes("surface=check-runs"), line);
  assert.ok(line.includes("total of 501 passes the 500-row page cap"), line);
});
