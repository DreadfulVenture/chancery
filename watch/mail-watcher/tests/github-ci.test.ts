// The github watcher suite's CI scenarios: a github-pr watch's head
// verdict and the github-branch kind, over the loopback fake's
// workflow-run, check-run, and combined-status routes.

import test from "node:test";
import assert from "node:assert/strict";
import {
  REPO,
  envelope,
  ghRow,
  ghState,
  incompleteLine,
  mkComment,
  mkPull,
  mkReview,
  mkStatus,
  mkWorkflowRun,
  passesOver,
  register,
  settle,
  stampedWatches,
  waitFor,
  withWatcher,
} from "./github-suite.ts";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const RUNS = "/actions/runs";
const CHECKS = "/check-runs";

test("a github-pr watch wakes once on its head's workflow runs passing, no run's free text rides the mail, and the head's check runs are read", async () => {
  const state = ghState();
  state.pull = mkPull({ head: { sha: SHA_A } });
  state.workflowRuns[SHA_A] = [mkWorkflowRun(1), mkWorkflowRun(2)];
  await withWatcher(state, async (fixture) => {
    const reply = await register(fixture, "ses-1", {
      kind: "github-pr",
      repo: REPO,
      ref: "12",
    });
    // No register-time baseline for CI: the head's finished verdict
    // reports once.
    await waitFor(() => fixture.mails.length === 1);
    const text = envelope(fixture.mails[0].text);
    assert.ok(text.includes("GitHub mail — CI verdict"), text);
    assert.ok(text.includes(`watch ${reply.id} — github-pr ${REPO}#12`), text);
    assert.ok(text.includes(`${REPO}#12 — CI success on ${SHA_A}`), text);
    assert.ok(text.includes("workflow runs 2, statuses 0"), text);
    assert.ok(!text.includes("failing"), text);
    assert.ok(!text.includes("run title"), text);
    assert.equal(
      ghRow(fixture, "ses-1", "github-pr")!.delivered![`ci@${SHA_A}`],
      true,
    );
    assert.ok(
      state.calls.some(
        (call) => call.includes(RUNS) && call.includes(`head_sha=${SHA_A}`),
      ),
    );

    // Once spent, the head's CI is never read again.
    const before = state.calls.filter((call) => call.includes(RUNS)).length;
    await passesOver(state, "/pulls/12", 4);
    assert.equal(fixture.mails.length, 1);
    assert.equal(
      state.calls.filter((call) => call.includes(RUNS)).length,
      before,
    );
    assert.ok(
      state.calls.some((call) => call.includes(`/commits/${SHA_A}${CHECKS}`)),
    );
    assert.ok(text.includes("check runs 0"), text);
    assert.ok(!state.calls.some((call) => call.includes("/check-suites")));
  });
});

test("a repo reporting through commit statuses alone gets its verdict, failing contexts named", async () => {
  const state = ghState();
  state.pull = mkPull({ head: { sha: SHA_A } });
  state.statuses[SHA_A] = {
    state: "failure",
    statuses: [mkStatus("ci/lint", "success"), mkStatus("ci/test", "failure")],
  };
  await withWatcher(state, async (fixture) => {
    await register(fixture, "ses-1", {
      kind: "github-pr",
      repo: REPO,
      ref: "12",
    });
    await waitFor(() => fixture.mails.length === 1);
    const text = envelope(fixture.mails[0].text);
    assert.ok(text.includes(`CI failure on ${SHA_A}`), text);
    assert.ok(text.includes("workflow runs 0, statuses 2"), text);
    assert.ok(text.includes("failing: ci/test"), text);
    assert.ok(!text.includes("ci/lint"), text);
    assert.ok(text.includes("url https://ci.example.com/ci/test"), text);
    assert.ok(!text.includes("description"), text);
    await passesOver(state, "/pulls/12", 3);
    assert.equal(fixture.mails.length, 1);
  });
});

test("both surfaces: a pending status holds a finished run set, and a failing workflow run fails the head", async () => {
  const state = ghState();
  state.branches["feat/x"] = SHA_A;
  state.workflowRuns[SHA_A] = [
    mkWorkflowRun(1),
    mkWorkflowRun(2, { name: "build", conclusion: "failure" }),
  ];
  state.statuses[SHA_A] = {
    state: "pending",
    statuses: [mkStatus("deploy/preview", "pending")],
  };
  await withWatcher(state, async (fixture) => {
    const reply = await register(fixture, "ses-1", {
      kind: "github-branch",
      repo: REPO,
      ref: "feat/x",
    });
    assert.equal(reply.ok, true);
    await passesOver(state, "/status", 3);
    assert.equal(fixture.mails.length, 0, "a pending status holds the verdict");

    state.statuses[SHA_A] = {
      state: "success",
      statuses: [mkStatus("deploy/preview", "success")],
    };
    await waitFor(() => fixture.mails.length === 1);
    const text = envelope(fixture.mails[0].text);
    assert.ok(
      text.includes(`watch ${reply.id} — github-branch ${REPO} branch feat/x`),
      text,
    );
    assert.ok(
      text.includes(`${REPO} branch feat/x — CI failure on ${SHA_A}`),
      text,
    );
    assert.ok(text.includes("workflow runs 2, statuses 1"), text);
    assert.ok(text.includes("failing: build"), text);
    assert.ok(
      text.includes(
        "url https://github.example.invalid/acme/widgets/actions/runs/2",
      ),
      text,
    );
    assert.deepEqual(ghRow(fixture, "ses-1", "github-branch")!.delivered, {
      [`ci@${SHA_A}`]: true,
    });
    await passesOver(state, "/branches/", 3);
    assert.equal(fixture.mails.length, 1);
  });
});

test("a workflow run in any unfinished status holds the verdict until it completes, then wakes once", async () => {
  const state = ghState();
  state.pull = mkPull({ head: { sha: SHA_A } });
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
      state.workflowRuns[SHA_A] = [
        mkWorkflowRun(1),
        mkWorkflowRun(2, { status, conclusion: null }),
      ];
      await passesOver(state, RUNS, 2);
      assert.equal(fixture.mails.length, 0, `a ${status} run holds`);
    }
    assert.equal(
      ghRow(fixture, "ses-1", "github-pr")!.delivered![`ci@${SHA_A}`],
      undefined,
      "a pending head spends nothing",
    );

    state.workflowRuns[SHA_A] = [
      mkWorkflowRun(1),
      mkWorkflowRun(2, { conclusion: "timed_out" }),
    ];
    await waitFor(() => fixture.mails.length === 1);
    const text = envelope(fixture.mails[0].text);
    assert.ok(text.includes(`CI failure on ${SHA_A}`), text);
    assert.ok(text.includes("failing: workflow-2"), text);
    await passesOver(state, "/pulls/12", 3);
    assert.equal(fixture.mails.length, 1);
  });
});

test("a head with no workflow runs and no statuses has no CI yet and wakes nothing", async () => {
  const state = ghState();
  state.branches.main = SHA_A;
  await withWatcher(state, async (fixture) => {
    await register(fixture, "ses-1", {
      kind: "github-branch",
      repo: REPO,
      ref: "main",
    });
    await passesOver(state, RUNS, 3);
    assert.equal(fixture.mails.length, 0);
  });
});

test("a pushed new head re-arms the verdict: the branch's new sha wakes once more, the old one never again", async () => {
  const state = ghState();
  state.branches["feat/x"] = SHA_A;
  state.workflowRuns[SHA_A] = [mkWorkflowRun(1)];
  await withWatcher(state, async (fixture) => {
    await register(fixture, "ses-1", {
      kind: "github-branch",
      repo: REPO,
      ref: "feat/x",
    });
    await waitFor(() => fixture.mails.length === 1);
    assert.ok(fixture.mails[0].text.includes(`CI success on ${SHA_A}`));

    // The push: a new head whose run has not finished holds.
    state.branches["feat/x"] = SHA_B;
    state.workflowRuns[SHA_B] = [
      mkWorkflowRun(3, { status: "queued", conclusion: null }),
    ];
    await passesOver(state, `head_sha=${SHA_B}`, 3);
    assert.equal(fixture.mails.length, 1);

    state.workflowRuns[SHA_B] = [mkWorkflowRun(3, { conclusion: "failure" })];
    await waitFor(() => fixture.mails.length === 2);
    assert.ok(fixture.mails[1].text.includes(`CI failure on ${SHA_B}`));
    assert.deepEqual(ghRow(fixture, "ses-1", "github-branch")!.delivered, {
      [`ci@${SHA_A}`]: true,
      [`ci@${SHA_B}`]: true,
    });
    await passesOver(state, "/branches/", 3);
    assert.equal(fixture.mails.length, 2);
  });
});

test("a github-pr watch re-arms on a moved head the same way", async () => {
  const state = ghState();
  state.pull = mkPull({ head: { sha: SHA_A } });
  state.workflowRuns[SHA_A] = [mkWorkflowRun(1)];
  await withWatcher(state, async (fixture) => {
    await register(fixture, "ses-1", {
      kind: "github-pr",
      repo: REPO,
      ref: "12",
    });
    await waitFor(() => fixture.mails.length === 1);
    // A push moves the head; GitHub bumps the record too, which wakes as
    // the record's change before the new head's verdict lands.
    state.workflowRuns[SHA_B] = [mkWorkflowRun(2)];
    state.pull = {
      ...state.pull,
      head: { sha: SHA_B },
      updated_at: new Date().toISOString(),
    };
    await waitFor(() =>
      fixture.mails.some((mail) =>
        mail.text.includes(`CI success on ${SHA_B}`),
      ),
    );
    const delivered = ghRow(fixture, "ses-1", "github-pr")!.delivered!;
    assert.equal(delivered[`ci@${SHA_A}`], true);
    assert.equal(delivered[`ci@${SHA_B}`], true);
    const verdicts = () =>
      fixture.mails.filter((mail) => mail.text.includes("CI verdict")).length;
    assert.equal(verdicts(), 2);
    await passesOver(state, "/pulls/12", 3);
    assert.equal(verdicts(), 2);
  });
});

test("a failing CI read costs only the CI wake: a fresh review and comment in the same pass still deliver, and the head's marker stays unspent", async () => {
  const state = ghState();
  state.pull = mkPull({ head: { sha: SHA_A } });
  state.workflowRuns[SHA_A] = [mkWorkflowRun(1)];
  state.ciDown = true;
  await withWatcher(state, async (fixture) => {
    await register(fixture, "ses-1", {
      kind: "github-pr",
      repo: REPO,
      ref: "12",
    });
    await passesOver(state, RUNS, 2);
    assert.equal(fixture.mails.length, 0);

    const arrivedAt = new Date().toISOString();
    state.reviews = [mkReview(102, { submitted_at: arrivedAt })];
    state.comments = [mkComment(502, { created_at: arrivedAt })];
    await waitFor(() => fixture.mails.length === 2);
    const texts = fixture.mails.map((mail) => envelope(mail.text));
    assert.ok(
      texts.some((text) => text.includes("GitHub mail — PR review")),
      texts.join("\n"),
    );
    assert.ok(
      texts.some((text) => text.includes("GitHub mail — PR comment")),
      texts.join("\n"),
    );
    assert.ok(!texts.some((text) => text.includes("CI verdict")));
    await passesOver(state, RUNS, 2);
    const delivered = ghRow(fixture, "ses-1", "github-pr")!.delivered!;
    assert.equal(delivered.r102, true);
    assert.equal(delivered.c502, true);
    assert.equal(delivered[`ci@${SHA_A}`], undefined);

    // The unspent marker is still live: once the read recovers, the
    // head's verdict wakes.
    state.ciDown = false;
    await waitFor(() => fixture.mails.length === 3);
    assert.ok(fixture.mails[2].text.includes(`CI success on ${SHA_A}`));
  });
});

test("a failing CI read fails a github-branch pass loudly, even when another watch read the same head first, and the next pass retries", async () => {
  const state = ghState();
  state.pull = mkPull({ head: { sha: SHA_A } });
  state.branches["feat/x"] = SHA_A;
  state.workflowRuns[SHA_A] = [mkWorkflowRun(1)];
  state.ciDown = true;
  const logged: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  };
  try {
    await withWatcher(state, async (fixture) => {
      // The pr watch registers first, so its pass reads the shared
      // workflow-runs key first and swallows its own failure.
      await register(fixture, "ses-1", {
        kind: "github-pr",
        repo: REPO,
        ref: "12",
      });
      const reply = await register(fixture, "ses-2", {
        kind: "github-branch",
        repo: REPO,
        ref: "feat/x",
      });
      const failed = `watch ${reply.id} poll failed`;
      await waitFor(
        () => logged.filter((line) => line.includes(failed)).length >= 2,
      );
      const line = logged.find((entry) => entry.includes(failed))!;
      assert.ok(line.includes("/actions/runs → HTTP 500"), line);
      assert.equal(fixture.mails.length, 0);
      const row = ghRow(fixture, "ses-2", "github-branch")!;
      assert.equal(row.delivered?.[`ci@${SHA_A}`], undefined);

      state.ciDown = false;
      await waitFor(() => fixture.mails.length === 2);
      assert.ok(
        fixture.mails.every((mail) =>
          mail.text.includes(`CI success on ${SHA_A}`),
        ),
      );
      assert.equal(
        ghRow(fixture, "ses-2", "github-branch")!.delivered![`ci@${SHA_A}`],
        true,
      );
    });
  } finally {
    console.error = original;
  }
});

test("an errored commit status fails the head, and a workflow's name reaches the mail bounded to one line", async () => {
  const state = ghState();
  state.branches.main = SHA_A;
  const name = `evil\nname\u0007 ${"x".repeat(300)}`;
  state.workflowRuns[SHA_A] = [
    mkWorkflowRun(1, { name, conclusion: "failure" }),
  ];
  state.statuses[SHA_A] = {
    state: "error",
    statuses: [mkStatus("ci/deploy", "error")],
  };
  await withWatcher(state, async (fixture) => {
    await register(fixture, "ses-1", {
      kind: "github-branch",
      repo: REPO,
      ref: "main",
    });
    await waitFor(() => fixture.mails.length === 1);
    const text = envelope(fixture.mails[0].text);
    const bounded = `evil name  ${"x".repeat(300)}`.slice(0, 200);
    assert.ok(text.includes(`CI failure on ${SHA_A}`), text);
    assert.ok(text.includes(`failing: ${bounded}, ci/deploy`), text);
    assert.ok(!text.includes(`${bounded}x`), text);
    assert.ok(!text.includes("evil\n") && !text.includes("\u0007"), text);
  });
});

test("the workflow-run read walks past its first page, and a short read holds the verdict", async () => {
  const state = ghState();
  state.branches.main = SHA_A;
  state.workflowRuns[SHA_A] = Array.from({ length: 150 }, (_, i) =>
    mkWorkflowRun(i + 1),
  );
  await withWatcher(state, async (fixture) => {
    await register(fixture, "ses-1", {
      kind: "github-branch",
      repo: REPO,
      ref: "main",
    });
    await waitFor(() => fixture.mails.length === 1);
    assert.ok(fixture.mails[0].text.includes("workflow runs 150, statuses 0"));
    assert.ok(
      state.calls.some(
        (call) => call.includes(RUNS) && call.includes("page=2"),
      ),
    );
  });

  // A row the boundary cannot name leaves the read short of the api's
  // total: the head cannot be proven finished, so nothing wakes.
  const short = ghState();
  short.branches.main = SHA_A;
  short.workflowRuns[SHA_A] = [mkWorkflowRun(1), { id: "not-a-number" }];
  await withWatcher(short, async (fixture) => {
    await register(fixture, "ses-1", {
      kind: "github-branch",
      repo: REPO,
      ref: "main",
    });
    await passesOver(short, RUNS, 3);
    assert.equal(fixture.mails.length, 0);
  });
});

// One run of the given workflow and event, created at the given second.
const runOf = (
  id: number,
  workflow: number,
  second: number,
  over: Record<string, unknown> = {},
) =>
  mkWorkflowRun(id, {
    name: "CI",
    workflow_id: workflow,
    created_at: `2026-11-30T04:25:${String(second).padStart(2, "0")}Z`,
    ...over,
  });

async function verdictMail(runs: Record<string, unknown>[]) {
  const state = ghState();
  state.branches.main = SHA_A;
  state.workflowRuns[SHA_A] = runs;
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

test("a run a concurrency group cancelled and replaced never fails the head", async () => {
  // The shape of microsoft/TypeScript head 35ccfd3 (public, read
  // 2026-12-01 via GET /repos/microsoft/TypeScript/actions/runs?head_sha=
  // 35ccfd3e6d4544cae34786c8b9324230ac06f2dd): run 45896630667 of
  // workflow 73 ("CI", pull_request) cancelled, created 21:13:29, and run
  // 45896771650 of the same workflow and event succeeded, created
  // 21:14:40; workflow 1472853 ("CodeQL") ran twice and passed twice.
  const text = await verdictMail([
    mkWorkflowRun(45896771650, {
      name: "CI",
      workflow_id: 73,
      created_at: "2026-11-26T21:14:40Z",
    }),
    mkWorkflowRun(45896771591, {
      name: "CodeQL",
      workflow_id: 1472853,
      created_at: "2026-11-26T21:14:40Z",
    }),
    mkWorkflowRun(45896630667, {
      name: "CI",
      workflow_id: 73,
      conclusion: "cancelled",
      created_at: "2026-11-26T21:13:29Z",
    }),
    mkWorkflowRun(45896630822, {
      name: "CodeQL",
      workflow_id: 1472853,
      created_at: "2026-11-26T21:13:29Z",
    }),
  ]);
  assert.ok(text.includes(`CI success on ${SHA_A}`), text);
  assert.ok(text.includes("workflow runs 3, statuses 0"), text);
});

test("an older failure fails the head beside a newer success of the same workflow when nothing was cancelled", async () => {
  const text = await verdictMail([
    runOf(1, 7, 10, { conclusion: "failure" }),
    runOf(2, 7, 20),
  ]);
  assert.ok(text.includes(`CI failure on ${SHA_A}`), text);
  assert.ok(text.includes("failing: CI"), text);
  assert.ok(text.includes("workflow runs 2, statuses 0"), text);
});

test("an older run of a workflow still in progress holds the verdict beside a newer success", async () => {
  const state = ghState();
  state.branches.main = SHA_A;
  state.workflowRuns[SHA_A] = [
    runOf(1, 7, 10, { status: "in_progress", conclusion: null }),
    runOf(2, 7, 20),
  ];
  await withWatcher(state, async (fixture) => {
    await register(fixture, "ses-1", {
      kind: "github-branch",
      repo: REPO,
      ref: "main",
    });
    await passesOver(state, RUNS, 3);
    assert.equal(fixture.mails.length, 0, "an unfinished run holds the head");

    state.workflowRuns[SHA_A] = [runOf(1, 7, 10), runOf(2, 7, 20)];
    await waitFor(() => fixture.mails.length === 1);
    const text = envelope(fixture.mails[0].text);
    assert.ok(text.includes(`CI success on ${SHA_A}`), text);
  });
});

test("a cancelled run replaced by a later failure of the same workflow fails the head, naming the failure once", async () => {
  const text = await verdictMail([
    runOf(1, 7, 10, { conclusion: "cancelled" }),
    runOf(2, 7, 20, { conclusion: "failure" }),
  ]);
  assert.ok(text.includes(`CI failure on ${SHA_A}`), text);
  assert.match(text, /failing: CI$/m);
  assert.ok(text.includes("workflow runs 1, statuses 0"), text);
});

test("a cancelled run that is the latest of its workflow fails the head beside an earlier success", async () => {
  const text = await verdictMail([
    runOf(1, 7, 10),
    runOf(2, 7, 20, { conclusion: "cancelled" }),
  ]);
  assert.ok(text.includes(`CI failure on ${SHA_A}`), text);
  assert.ok(text.includes("failing: CI"), text);
  assert.ok(text.includes("workflow runs 2, statuses 0"), text);
});

test("one workflow's later success never hides another workflow's cancel, even under the same name", async () => {
  const text = await verdictMail([
    runOf(1, 7, 10, { conclusion: "cancelled" }),
    runOf(2, 8, 20),
  ]);
  assert.ok(text.includes(`CI failure on ${SHA_A}`), text);
  assert.ok(text.includes("failing: CI"), text);
  assert.ok(text.includes("workflow runs 2, statuses 0"), text);
});

test("a pull_request run never excuses a cancelled push run of the same workflow", async () => {
  const text = await verdictMail([
    runOf(1, 7, 10, { event: "push", conclusion: "cancelled" }),
    runOf(2, 7, 20, { event: "pull_request" }),
  ]);
  assert.ok(text.includes(`CI failure on ${SHA_A}`), text);
  assert.ok(text.includes("workflow runs 2, statuses 0"), text);
});

test("a cancelled run with no workflow id fails the head even beside a later same-named run with none", async () => {
  const text = await verdictMail([
    runOf(1, 7, 10, { workflow_id: null, conclusion: "cancelled" }),
    runOf(2, 7, 20, { workflow_id: null }),
  ]);
  assert.ok(text.includes(`CI failure on ${SHA_A}`), text);
  assert.ok(text.includes("failing: CI"), text);
  assert.ok(text.includes("workflow runs 2, statuses 0"), text);
});

test("one workflow failing on two events is named once", async () => {
  const text = await verdictMail([
    runOf(1, 7, 10, { event: "push", conclusion: "failure" }),
    runOf(2, 7, 10, { event: "pull_request", conclusion: "failure" }),
  ]);
  assert.match(text, /failing: CI$/m);
  assert.ok(text.includes("workflow runs 2, statuses 0"), text);
});

test("eleven failing workflows name the first ten and count the eleventh as one more", async () => {
  const text = await verdictMail(
    Array.from({ length: 11 }, (_, i) =>
      mkWorkflowRun(i + 1, { conclusion: "failure" }),
    ),
  );
  const ten = Array.from({ length: 10 }, (_, i) => `workflow-${i + 1}`).join(
    ", ",
  );
  assert.ok(text.includes(`failing: ${ten} (and 1 more)`), text);
  assert.ok(!text.includes("workflow-11"), text);
  assert.ok(text.includes("workflow runs 11, statuses 0"), text);
});

test("a workflow name loses its invisible format characters and caps by code point, never splitting a surrogate pair", async () => {
  const state = ghState();
  state.branches.main = SHA_A;
  state.workflowRuns[SHA_A] = [
    mkWorkflowRun(1, { name: "a\u202Eb\u200Bc", conclusion: "failure" }),
    mkWorkflowRun(2, {
      name: `${"x".repeat(199)}😀😀`,
      conclusion: "failure",
    }),
  ];
  await withWatcher(state, async (fixture) => {
    await register(fixture, "ses-1", {
      kind: "github-branch",
      repo: REPO,
      ref: "main",
    });
    await waitFor(() => fixture.mails.length === 1);
    const text = envelope(fixture.mails[0].text);
    assert.ok(text.includes(`failing: a b c, ${"x".repeat(199)}😀`), text);
    assert.ok(!text.includes("😀😀"), text);
    assert.ok(!/[\u202E\u200B]/.test(text), text);
  });
});

test("the status read walks past its first page to a failing context, and a short read holds the verdict", async () => {
  const state = ghState();
  state.branches.main = SHA_A;
  state.statuses[SHA_A] = {
    state: "failure",
    statuses: [
      ...Array.from({ length: 120 }, (_, i) =>
        mkStatus(`ci/ok-${i}`, "success"),
      ),
      mkStatus("ci/late", "failure"),
    ],
  };
  await withWatcher(state, async (fixture) => {
    await register(fixture, "ses-1", {
      kind: "github-branch",
      repo: REPO,
      ref: "main",
    });
    await waitFor(() => fixture.mails.length === 1);
    const text = envelope(fixture.mails[0].text);
    assert.ok(text.includes(`CI failure on ${SHA_A}`), text);
    assert.ok(text.includes("failing: ci/late"), text);
    assert.ok(
      state.calls.some(
        (call) => call.includes("/status") && call.includes("page=2"),
      ),
    );
  });

  const short = ghState();
  short.branches.main = SHA_A;
  short.statuses[SHA_A] = {
    state: "success",
    statuses: [mkStatus("ci/ok", "success"), { context: "no state" }],
  };
  await withWatcher(short, async (fixture) => {
    await register(fixture, "ses-1", {
      kind: "github-branch",
      repo: REPO,
      ref: "main",
    });
    await passesOver(short, "/status", 3);
    assert.equal(fixture.mails.length, 0);
  });
});

test("a head whose workflow runs pass the page cap holds its verdict, and the debug line says the cap was hit", async () => {
  const state = ghState();
  state.branches.main = SHA_A;
  state.workflowRuns[SHA_A] = Array.from({ length: 501 }, (_, i) =>
    mkWorkflowRun(i + 1),
  );
  const line = await incompleteLine(state);
  assert.ok(line.includes("surface=workflow-runs"), line);
  assert.ok(line.includes("total of 501 passes the 500-row page cap"), line);
});

test("the incomplete debug line tells a walk that returned fewer rows than the api's total from a row the parser could not read", async () => {
  const shrunk = ghState();
  shrunk.branches.main = SHA_A;
  shrunk.workflowRuns[SHA_A] = [mkWorkflowRun(1), mkWorkflowRun(2)];
  shrunk.ciTotalAhead = 1;
  const walk = await incompleteLine(shrunk);
  assert.ok(walk.includes("surface=workflow-runs"), walk);
  assert.ok(
    walk.includes("the page walk returned 2 rows of the api's total of 3"),
    walk,
  );

  const unreadable = ghState();
  unreadable.branches.main = SHA_A;
  unreadable.workflowRuns[SHA_A] = [mkWorkflowRun(1), { id: "not-a-number" }];
  const parse = await incompleteLine(unreadable);
  assert.ok(parse.includes("a row the parser could not read"), parse);
  assert.ok(!parse.includes("page walk"), parse);
});

test("a fork pull request's run awaiting approval holds the verdict beside finished runs, until approval re-runs it", async () => {
  // Public evidence, read 2026-12-01. A run awaiting a maintainer's
  // approval: microsoft/TypeScript run 46615388197 ("CI", workflow 73,
  // pull_request from a fork) reads status completed, conclusion
  // action_required, and GET .../actions/runs/46615388197/jobs answers
  // total_count 0. Approval re-runs the same id: nodejs/node run
  // 46622334501 has attempt 1 (GET .../actions/runs/46622334501/attempts/1)
  // completed as action_required, created 10:01:06, and attempt 2 under
  // the same id and created_at started 11:59:09 and succeeded.
  const state = ghState();
  state.pull = mkPull({ head: { sha: SHA_A } });
  state.workflowRuns[SHA_A] = [
    mkWorkflowRun(1, { name: "labeler", event: "pull_request_target" }),
    mkWorkflowRun(46615388197, {
      name: "CI",
      workflow_id: 73,
      conclusion: "action_required",
    }),
  ];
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
        await passesOver(state, RUNS, 3);
        assert.equal(fixture.mails.length, 0);
        assert.ok(
          logged.some((entry) => entry.includes("head.ci.awaiting-approval")),
          logged.join("\n"),
        );
        assert.equal(
          ghRow(fixture, "ses-1", "github-pr")!.delivered![`ci@${SHA_A}`],
          undefined,
        );

        // A maintainer approves: the same run re-queues as attempt 2.
        state.workflowRuns[SHA_A][1] = mkWorkflowRun(46615388197, {
          name: "CI",
          workflow_id: 73,
          run_attempt: 2,
          status: "queued",
          conclusion: null,
        });
        await passesOver(state, RUNS, 3);
        assert.equal(fixture.mails.length, 0, "the approved run holds");

        state.workflowRuns[SHA_A][1] = mkWorkflowRun(46615388197, {
          name: "CI",
          workflow_id: 73,
          run_attempt: 2,
          conclusion: "failure",
        });
        await waitFor(() => fixture.mails.length === 1);
        const text = envelope(fixture.mails[0].text);
        assert.ok(text.includes(`CI failure on ${SHA_A}`), text);
        assert.match(text, /failing: CI$/m);
      },
      { MEMORY_SPAN_LOG: "debug" },
    );
  } finally {
    console.error = original;
  }
});

test("a github-branch watch validates its ref and claims per branch; a pull request numbered like the branch is a different watch", async () => {
  const state = ghState();
  await withWatcher(state, async (fixture) => {
    await assert.rejects(
      register(fixture, "ses-1", {
        kind: "github-branch",
        repo: REPO,
        ref: " ",
      }),
      /ref must be a branch name/,
    );

    // The branch exists, with no CI surfaces yet: the watch registers,
    // keeps its row, and wakes nothing.
    state.branches["feat/dead-end"] = SHA_A;
    const first = await register(fixture, "ses-1", {
      kind: "github-branch",
      repo: REPO,
      ref: "feat/dead-end",
    });
    assert.equal(first.existing, false);
    await passesOver(state, "/branches/feat/dead-end", 3);
    assert.equal(fixture.mails.length, 0);
    assert.ok(ghRow(fixture, "ses-1", "github-branch"), "the row stays");

    const second = await register(fixture, "ses-2", {
      kind: "github-branch",
      repo: REPO,
      ref: "feat/dead-end",
    });
    assert.equal(second.id, first.id);
    assert.equal(second.claimedBy, "ses-1");

    // A pull request numbered like the branch is a different watch.
    state.pull = mkPull();
    state.branches["12"] = SHA_A;
    const branch12 = await register(fixture, "ses-1", {
      kind: "github-branch",
      repo: REPO,
      ref: "12",
    });
    const pr12 = await register(fixture, "ses-2", {
      kind: "github-pr",
      repo: REPO,
      ref: "12",
    });
    assert.equal(pr12.existing, false);
    assert.notEqual(pr12.id, branch12.id);
    await settle(2);
  });
});

test("a github-branch watch's register refuses a branch the remote does not have: no row stamped", async () => {
  const state = ghState();
  await withWatcher(state, async (fixture) => {
    // The register-time probe reads the branch once: the api's 404 is
    // the absence answer, the register refuses named, and nothing
    // stamps — a watch whose branch never existed can never serve a
    // head, and the poll's dissolve strikes stay the
    // existed-then-vanished class's exit.
    await assert.rejects(
      register(fixture, "ses-1", {
        kind: "github-branch",
        repo: REPO,
        ref: "nik/never-pushed",
      }),
      /the branch is absent on the remote/,
    );
    assert.equal(stampedWatches(fixture, "ses-1").length, 0);
  });
});

test("a github branch register whose probe read cannot run stamps the row pending, and the first pass clears it", async () => {
  const state = ghState();
  state.branches["feat/x"] = SHA_A;
  state.workflowRuns[SHA_A] = [mkWorkflowRun(1)];
  state.outage = true;
  await withWatcher(state, async (fixture) => {
    await register(fixture, "ses-1", {
      kind: "github-branch",
      repo: REPO,
      ref: "feat/x",
    });
    const row = ghRow(fixture, "ses-1", "github-branch")!;
    assert.equal(row.baseline, "pending");
    assert.equal(typeof row.baselineAt, "number");

    // The api answers again: the first pass resolves the head, spends
    // the empty backlog, and wakes the verdict — the pending flag gone.
    state.outage = false;
    await waitFor(() => fixture.mails.length === 1);
    assert.ok(fixture.mails[0].text.includes(`CI success on ${SHA_A}`));
    assert.equal(ghRow(fixture, "ses-1", "github-branch")!.baseline, undefined);
  });
});

test("a merged-and-deleted branch dissolves the watch at the second absent pass: silent, no mail, no forget owed", async () => {
  const state = ghState();
  state.branches["feat/x"] = SHA_A;
  state.workflowRuns[SHA_A] = [mkWorkflowRun(1)];
  await withWatcher(state, async (fixture) => {
    await register(fixture, "ses-1", {
      kind: "github-branch",
      repo: REPO,
      ref: "feat/x",
    });
    await waitFor(() => fixture.mails.length === 1);

    // The branch is deleted on the remote: the branch read answers the
    // api's 404 — the client's null, the only absence evidence. The
    // first absent pass holds (one absence is a flake's evidence, not a
    // death); the second ends the watch silently, the reviewer watch's
    // dissolve shape — no mail, the row leaves the stamp, no forget
    // owed, and no read follows the dissolve.
    delete state.branches["feat/x"];
    await passesOver(state, "/branches/feat", 1);
    assert.ok(ghRow(fixture, "ses-1", "github-branch"), "one absence holds");
    await waitFor(() => stampedWatches(fixture, "ses-1").length === 0);
    assert.equal(fixture.mails.length, 1, "the dissolve sends no mail");
    // The dissolved watch reads nothing further: the branch reads stop
    // at the dissolve, the quota the dead watch spent stays spent.
    const branchReads = () =>
      state.calls.filter((call) => call.includes("/branches/feat")).length;
    const readsAtDissolve = branchReads();
    await settle(40);
    assert.equal(branchReads(), readsAtDissolve);
    assert.equal(fixture.mails.length, 1, "nothing follows the dissolve");
  });
});

test("a transient branch-read failure holds the retry path: the watch survives and wakes when the api answers again", async () => {
  const state = ghState();
  state.branches["feat/x"] = SHA_A;
  state.workflowRuns[SHA_A] = [mkWorkflowRun(1)];
  await withWatcher(state, async (fixture) => {
    await register(fixture, "ses-1", {
      kind: "github-branch",
      repo: REPO,
      ref: "feat/x",
    });
    await waitFor(() => fixture.mails.length === 1);

    // The api fails every read (an outage, not a 404): the branch read
    // throws, the strike count never moves, and the watch keeps its row
    // through as many failing passes as the settle runs.
    state.outage = true;
    await passesOver(state, "/branches/feat", 2);
    assert.ok(
      ghRow(fixture, "ses-1", "github-branch"),
      "a failed read dissolves nothing",
    );
    assert.equal(fixture.mails.length, 1);

    // The api answers again: a pushed new head's verdict wakes — the
    // watch survived.
    state.outage = false;
    state.branches["feat/x"] = SHA_B;
    state.workflowRuns[SHA_B] = [mkWorkflowRun(2)];
    await waitFor(() => fixture.mails.length === 2);
    assert.ok(fixture.mails[1].text.includes(`CI success on ${SHA_B}`));
  });
});

test("a healthy read between absences resets the strike count: the watch wakes when the branch returns, and the next death still needs two absences", async () => {
  const state = ghState();
  state.branches["feat/x"] = SHA_A;
  state.workflowRuns[SHA_A] = [mkWorkflowRun(1)];
  await withWatcher(state, async (fixture) => {
    await register(fixture, "ses-1", {
      kind: "github-branch",
      repo: REPO,
      ref: "feat/x",
    });
    await waitFor(() => fixture.mails.length === 1);

    // The branch is deleted: one absence holds — the strike count is 1,
    // the row stays.
    delete state.branches["feat/x"];
    await passesOver(state, "/branches/feat", 1);
    assert.ok(ghRow(fixture, "ses-1", "github-branch"), "one absence holds");

    // The branch returns with a fresh head: the found resolution resets
    // the count, and the new head's verdict wakes.
    state.branches["feat/x"] = SHA_B;
    state.workflowRuns[SHA_B] = [mkWorkflowRun(2)];
    await waitFor(() => fixture.mails.length === 2);

    // Deleted again: the count restarted — one absence holds — and the
    // second consecutive absence dissolves.
    delete state.branches["feat/x"];
    await passesOver(state, "/branches/feat", 1);
    assert.ok(ghRow(fixture, "ses-1", "github-branch"), "the count restarted");
    await waitFor(() => stampedWatches(fixture, "ses-1").length === 0);
    assert.equal(fixture.mails.length, 2, "the dissolve sends no mail");
  });
});
