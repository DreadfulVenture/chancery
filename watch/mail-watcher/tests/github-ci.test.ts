// The github watcher suite's CI scenarios: a github-pr watch's head
// verdict and the github-branch kind, over the loopback fake's
// check-runs, check-suites, and combined-status routes.

import test from "node:test";
import assert from "node:assert/strict";
import {
  REPO,
  boot,
  envelope,
  fakeContext,
  ghRow,
  ghState,
  githubOptions,
  mkCheckRun,
  mkCheckSuite,
  mkComment,
  mkPull,
  mkReview,
  mkStatus,
  optionsWith,
  register,
  settle,
  startForgeFake,
  startGithub,
  waitFor,
  withEnv,
} from "./github-suite.ts";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);

// One booted watcher over a fresh fake, for the body to drive.
async function withWatcher(
  state: ReturnType<typeof ghState>,
  body: (fixture: ReturnType<typeof fakeContext>) => Promise<void>,
  env: Parameters<typeof withEnv>[0] = {},
) {
  const gh = await startGithub(state);
  const forge = await startForgeFake();
  try {
    const fixture = fakeContext([
      { id: "ses-1", metadata: {} },
      { id: "ses-2", metadata: {} },
    ]);
    fixture.ctx.options = optionsWith(forge.url, githubOptions(gh));
    await withEnv({ WATCHER_POLL_SECONDS: "0.05", ...env }, async () => {
      const cleanup = await boot(fixture);
      try {
        await body(fixture);
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await gh.close();
    await forge.close();
  }
}

// Waits until the fake has answered `count` more reads on the route, so a
// "nothing woke" assertion stands on passes that really ran.
async function passesOver(
  state: ReturnType<typeof ghState>,
  route: string,
  count: number,
) {
  const seen = () => state.calls.filter((call) => call.includes(route)).length;
  const floor = seen();
  await waitFor(() => seen() >= floor + count);
}

test("a github-pr watch wakes once on its head's check runs passing, and the check output never rides the mail", async () => {
  const state = ghState();
  state.pull = mkPull({ head: { sha: SHA_A } });
  state.checkRuns[SHA_A] = [mkCheckRun(1), mkCheckRun(2)];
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
    assert.ok(text.includes("check runs 2, statuses 0"), text);
    assert.ok(!text.includes("failing"), text);
    assert.ok(!text.includes("output"), text);
    assert.equal(
      ghRow(fixture, "ses-1", "github-pr")!.delivered![`ci@${SHA_A}`],
      true,
    );

    // Once spent, the head's CI is never read again.
    const before = state.calls.filter((call) =>
      call.includes("check-runs"),
    ).length;
    await passesOver(state, "/pulls/12", 4);
    assert.equal(fixture.mails.length, 1);
    assert.equal(
      state.calls.filter((call) => call.includes("check-runs")).length,
      before,
    );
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
    assert.ok(text.includes("check runs 0, statuses 2"), text);
    assert.ok(text.includes("failing: ci/test"), text);
    assert.ok(!text.includes("ci/lint"), text);
    assert.ok(text.includes("url https://ci.example.com/ci/test"), text);
    assert.ok(!text.includes("description"), text);
    await passesOver(state, "/pulls/12", 3);
    assert.equal(fixture.mails.length, 1);
  });
});

test("both surfaces: a pending status holds a green check-run set, and a failing check run fails the head", async () => {
  const state = ghState();
  state.branches["feat/x"] = SHA_A;
  state.checkRuns[SHA_A] = [
    mkCheckRun(1),
    mkCheckRun(2, { name: "build", conclusion: "failure" }),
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
    assert.ok(text.includes("check runs 2, statuses 1"), text);
    assert.ok(text.includes("failing: build"), text);
    assert.ok(
      text.includes("url https://github.example.invalid/acme/widgets/runs/2"),
      text,
    );
    assert.deepEqual(ghRow(fixture, "ses-1", "github-branch")!.delivered, {
      [`ci@${SHA_A}`]: true,
    });
    await passesOver(state, "/branches/", 3);
    assert.equal(fixture.mails.length, 1);
  });
});

test("a check run still in progress holds the verdict until it completes, then wakes once", async () => {
  const state = ghState();
  state.pull = mkPull({ head: { sha: SHA_A } });
  state.checkRuns[SHA_A] = [
    mkCheckRun(1),
    mkCheckRun(2, { status: "in_progress", conclusion: null }),
  ];
  await withWatcher(state, async (fixture) => {
    await register(fixture, "ses-1", {
      kind: "github-pr",
      repo: REPO,
      ref: "12",
    });
    await passesOver(state, "check-runs", 3);
    assert.equal(fixture.mails.length, 0);
    assert.equal(
      ghRow(fixture, "ses-1", "github-pr")!.delivered![`ci@${SHA_A}`],
      undefined,
      "a pending head spends nothing",
    );

    state.checkRuns[SHA_A] = [
      mkCheckRun(1),
      mkCheckRun(2, { conclusion: "timed_out" }),
    ];
    await waitFor(() => fixture.mails.length === 1);
    const text = envelope(fixture.mails[0].text);
    assert.ok(text.includes(`CI failure on ${SHA_A}`), text);
    assert.ok(text.includes("failing: job-2"), text);
    await passesOver(state, "/pulls/12", 3);
    assert.equal(fixture.mails.length, 1);
  });
});

test("a head with no check runs and no statuses has no CI yet and wakes nothing", async () => {
  const state = ghState();
  state.branches.main = SHA_A;
  await withWatcher(state, async (fixture) => {
    await register(fixture, "ses-1", {
      kind: "github-branch",
      repo: REPO,
      ref: "main",
    });
    await passesOver(state, "check-runs", 3);
    assert.equal(fixture.mails.length, 0);
  });
});

test("a pushed new head re-arms the verdict: the branch's new sha wakes once more, the old one never again", async () => {
  const state = ghState();
  state.branches["feat/x"] = SHA_A;
  state.checkRuns[SHA_A] = [mkCheckRun(1)];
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
    state.checkRuns[SHA_B] = [
      mkCheckRun(3, { status: "queued", conclusion: null }),
    ];
    await passesOver(state, `/commits/${SHA_B}/check-runs`, 3);
    assert.equal(fixture.mails.length, 1);

    state.checkRuns[SHA_B] = [mkCheckRun(3, { conclusion: "failure" })];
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
  state.checkRuns[SHA_A] = [mkCheckRun(1)];
  await withWatcher(state, async (fixture) => {
    await register(fixture, "ses-1", {
      kind: "github-pr",
      repo: REPO,
      ref: "12",
    });
    await waitFor(() => fixture.mails.length === 1);
    // A push moves the head; GitHub bumps the record too, which wakes as
    // the record's change before the new head's verdict lands.
    state.checkRuns[SHA_B] = [mkCheckRun(2)];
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
  state.checkRuns[SHA_A] = [mkCheckRun(1)];
  state.ciDown = true;
  await withWatcher(state, async (fixture) => {
    await register(fixture, "ses-1", {
      kind: "github-pr",
      repo: REPO,
      ref: "12",
    });
    await passesOver(state, "check-runs", 2);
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
    await passesOver(state, "check-runs", 2);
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
  state.checkRuns[SHA_A] = [mkCheckRun(1)];
  state.ciDown = true;
  const logged: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  };
  try {
    await withWatcher(state, async (fixture) => {
      // The pr watch registers first, so its pass reads the shared
      // check-runs key first and swallows its own failure.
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
      assert.ok(line.includes("/check-runs → HTTP 500"), line);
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

test("an errored commit status fails the head, and a third party's check name reaches the mail bounded to one line", async () => {
  const state = ghState();
  state.branches.main = SHA_A;
  const name = `evil\nname\u0007 ${"x".repeat(300)}`;
  state.checkRuns[SHA_A] = [mkCheckRun(1, { name, conclusion: "failure" })];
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

test("the check-run read walks past its first page, and a short read holds the verdict", async () => {
  const state = ghState();
  state.branches.main = SHA_A;
  state.checkRuns[SHA_A] = Array.from({ length: 150 }, (_, i) =>
    mkCheckRun(i + 1),
  );
  await withWatcher(state, async (fixture) => {
    await register(fixture, "ses-1", {
      kind: "github-branch",
      repo: REPO,
      ref: "main",
    });
    await waitFor(() => fixture.mails.length === 1);
    assert.ok(fixture.mails[0].text.includes("check runs 150, statuses 0"));
    assert.ok(
      state.calls.some(
        (call) => call.includes("check-runs") && call.includes("page=2"),
      ),
    );
  });

  // A row the boundary cannot name leaves the read short of the api's
  // total: the head cannot be proven finished, so nothing wakes.
  const short = ghState();
  short.branches.main = SHA_A;
  short.checkRuns[SHA_A] = [mkCheckRun(1), { id: "not-a-number" }];
  await withWatcher(short, async (fixture) => {
    await register(fixture, "ses-1", {
      kind: "github-branch",
      repo: REPO,
      ref: "main",
    });
    await passesOver(short, "check-runs", 3);
    assert.equal(fixture.mails.length, 0);
  });
});

test("a run a concurrency group cancelled and replaced never fails the head", async () => {
  // Two workflow runs on one head, each in its own suite, both carrying a
  // job named "label": the first cancelled four seconds after it started.
  const cancelled = mkCheckRun(142397294342, {
    name: "label",
    conclusion: "cancelled",
    started_at: "2026-11-30T04:25:34Z",
    app: { slug: "github-actions" },
  });
  const replacement = mkCheckRun(142397309847, {
    name: "label",
    started_at: "2026-11-30T04:25:38Z",
    app: { slug: "github-actions" },
  });
  const state = ghState();
  state.branches.main = SHA_A;
  state.checkRuns[SHA_A] = [cancelled, replacement, mkCheckRun(3)];
  await withWatcher(state, async (fixture) => {
    await register(fixture, "ses-1", {
      kind: "github-branch",
      repo: REPO,
      ref: "main",
    });
    await waitFor(() => fixture.mails.length === 1);
    const text = envelope(fixture.mails[0].text);
    assert.ok(text.includes(`CI success on ${SHA_A}`), text);
    assert.ok(text.includes("check runs 2, statuses 0"), text);
  });
});

// An Actions check run named "test" started at the given second;
// Actions names a check run after its job, so two workflows' "test"
// jobs share the name.
const actionsTest = (id: number, second: number, over = {}) =>
  mkCheckRun(id, {
    name: "test",
    started_at: `2026-11-30T04:25:${String(second).padStart(2, "0")}Z`,
    app: { slug: "github-actions" },
    ...over,
  });

async function verdictMail(runs: Record<string, unknown>[]) {
  const state = ghState();
  state.branches.main = SHA_A;
  state.checkRuns[SHA_A] = runs;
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

test("an older same-named failure fails the head beside a newer success when nothing was cancelled", async () => {
  const text = await verdictMail([
    actionsTest(1, 10, { conclusion: "failure" }),
    actionsTest(2, 20),
  ]);
  assert.ok(text.includes(`CI failure on ${SHA_A}`), text);
  assert.ok(text.includes("failing: test"), text);
  assert.ok(text.includes("check runs 2, statuses 0"), text);
});

test("an older same-named run still in progress holds the verdict beside a newer success", async () => {
  const state = ghState();
  state.branches.main = SHA_A;
  state.checkRuns[SHA_A] = [
    actionsTest(1, 10, { status: "in_progress", conclusion: null }),
    actionsTest(2, 20),
  ];
  await withWatcher(state, async (fixture) => {
    await register(fixture, "ses-1", {
      kind: "github-branch",
      repo: REPO,
      ref: "main",
    });
    await passesOver(state, "check-runs", 3);
    assert.equal(fixture.mails.length, 0, "an unfinished run holds the head");

    state.checkRuns[SHA_A] = [actionsTest(1, 10), actionsTest(2, 20)];
    await waitFor(() => fixture.mails.length === 1);
    const text = envelope(fixture.mails[0].text);
    assert.ok(text.includes(`CI success on ${SHA_A}`), text);
  });
});

test("a cancelled run replaced by a later same-named failure fails the head, naming the failure once", async () => {
  const text = await verdictMail([
    actionsTest(1, 10, { conclusion: "cancelled" }),
    actionsTest(2, 20, { conclusion: "failure" }),
  ]);
  assert.ok(text.includes(`CI failure on ${SHA_A}`), text);
  assert.match(text, /failing: test$/m);
  assert.ok(text.includes("check runs 1, statuses 0"), text);
});

test("a cancelled run that is the latest of its name fails the head beside an earlier success", async () => {
  const text = await verdictMail([
    actionsTest(1, 10),
    actionsTest(2, 20, { conclusion: "cancelled" }),
  ]);
  assert.ok(text.includes(`CI failure on ${SHA_A}`), text);
  assert.ok(text.includes("failing: test"), text);
  assert.ok(text.includes("check runs 2, statuses 0"), text);
});

test("a cancelled run with no app slug fails the head even beside a later same-named slugless success", async () => {
  const text = await verdictMail([
    mkCheckRun(1, {
      name: "test",
      conclusion: "cancelled",
      started_at: "2026-11-30T04:25:10Z",
    }),
    mkCheckRun(2, { name: "test", started_at: "2026-11-30T04:25:20Z" }),
  ]);
  assert.ok(text.includes(`CI failure on ${SHA_A}`), text);
  assert.ok(text.includes("failing: test"), text);
  assert.ok(text.includes("check runs 2, statuses 0"), text);
});

test("eleven failing check runs name the first ten and count the eleventh as one more", async () => {
  const text = await verdictMail(
    Array.from({ length: 11 }, (_, i) =>
      mkCheckRun(i + 1, { conclusion: "failure" }),
    ),
  );
  const ten = Array.from({ length: 10 }, (_, i) => `job-${i + 1}`).join(", ");
  assert.ok(text.includes(`failing: ${ten} (and 1 more)`), text);
  assert.ok(!text.includes("job-11"), text);
  assert.ok(text.includes("check runs 11, statuses 0"), text);
});

test("a check name loses its invisible format characters and caps by code point, never splitting a surrogate pair", async () => {
  const state = ghState();
  state.branches.main = SHA_A;
  state.checkRuns[SHA_A] = [
    mkCheckRun(1, { name: "a\u202Eb\u200Bc", conclusion: "failure" }),
    mkCheckRun(2, { name: `${"x".repeat(199)}😀😀`, conclusion: "failure" }),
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

test("a head whose check runs pass the page cap holds its verdict, and the debug line says the cap was hit", async () => {
  const state = ghState();
  state.branches.main = SHA_A;
  state.checkRuns[SHA_A] = Array.from({ length: 501 }, (_, i) =>
    mkCheckRun(i + 1),
  );
  const line = await incompleteLine(state);
  assert.ok(line.includes("surface=check-runs"), line);
  assert.ok(line.includes("total of 501 passes the 500-row page cap"), line);
});

test("the incomplete debug line tells a walk that returned fewer rows than the api's total from a row the parser could not read", async () => {
  const shrunk = ghState();
  shrunk.branches.main = SHA_A;
  shrunk.checkRuns[SHA_A] = [mkCheckRun(1), mkCheckRun(2)];
  shrunk.ciTotalAhead = 1;
  const walk = await incompleteLine(shrunk);
  assert.ok(walk.includes("surface=check-runs"), walk);
  assert.ok(
    walk.includes("the page walk returned 2 rows of the api's total of 3"),
    walk,
  );

  const unreadable = ghState();
  unreadable.branches.main = SHA_A;
  unreadable.checkRuns[SHA_A] = [mkCheckRun(1), { id: "not-a-number" }];
  const parse = await incompleteLine(unreadable);
  assert.ok(parse.includes("a row the parser could not read"), parse);
  assert.ok(!parse.includes("page walk"), parse);
});

// Registers a branch watch on the state's head with debug notes on, and
// returns the first head.ci.incomplete line once no mail has woken.
async function incompleteLine(
  state: ReturnType<typeof ghState>,
): Promise<string> {
  const logged: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  };
  try {
    let line = "";
    await withWatcher(
      state,
      async (fixture) => {
        await register(fixture, "ses-1", {
          kind: "github-branch",
          repo: REPO,
          ref: "main",
        });
        await waitFor(() =>
          logged.some((entry) => entry.includes("head.ci.incomplete")),
        );
        line = logged.find((entry) => entry.includes("head.ci.incomplete"))!;
        assert.equal(fixture.mails.length, 0);
      },
      { MEMORY_SPAN_LOG: "debug" },
    );
    return line;
  } finally {
    console.error = original;
  }
}

const thirdParty = (id: number, slug: string, over = {}) =>
  mkCheckSuite(id, { app: { id: 9000 + id, slug }, ...over });

test("an Actions suite awaiting approval holds the verdict despite completed third-party runs, until its runs land", async () => {
  const state = ghState();
  state.pull = mkPull({ head: { sha: SHA_A } });
  state.checkRuns[SHA_A] = [
    mkCheckRun(1, { name: "Socket Security" }),
    mkCheckRun(2, { name: "semgrep" }),
  ];
  state.checkSuites[SHA_A] = [
    thirdParty(1, "socket-security"),
    thirdParty(2, "semgrep-code"),
    mkCheckSuite(3, {
      conclusion: "action_required",
      latest_check_runs_count: 0,
    }),
  ];
  await withWatcher(state, async (fixture) => {
    await register(fixture, "ses-1", {
      kind: "github-pr",
      repo: REPO,
      ref: "12",
    });
    await passesOver(state, "check-suites", 3);
    assert.equal(fixture.mails.length, 0);
    assert.equal(
      ghRow(fixture, "ses-1", "github-pr")!.delivered![`ci@${SHA_A}`],
      undefined,
    );

    // A maintainer approves: the suite re-queues, then its run finishes.
    state.checkSuites[SHA_A][2] = mkCheckSuite(3, {
      status: "queued",
      conclusion: null,
      latest_check_runs_count: 0,
    });
    await passesOver(state, "check-suites", 3);
    assert.equal(fixture.mails.length, 0, "a queued Actions suite holds");

    state.checkRuns[SHA_A].push(
      mkCheckRun(3, { name: "test", conclusion: "failure" }),
    );
    state.checkSuites[SHA_A][2] = mkCheckSuite(3, { conclusion: "failure" });
    await waitFor(() => fixture.mails.length === 1);
    const text = envelope(fixture.mails[0].text);
    assert.ok(text.includes(`CI failure on ${SHA_A}`), text);
    assert.ok(text.includes("failing: test"), text);
  });
});

test("another app's suite left queued with zero runs never holds the verdict", async () => {
  const state = ghState();
  state.branches["feat/x"] = SHA_A;
  state.checkRuns[SHA_A] = [mkCheckRun(1)];
  state.checkSuites[SHA_A] = [
    mkCheckSuite(1),
    thirdParty(2, "some-review-bot", {
      status: "queued",
      conclusion: null,
      latest_check_runs_count: 0,
    }),
    // Cancelled by a concurrency group before any job started.
    mkCheckSuite(3, { conclusion: "cancelled", latest_check_runs_count: 0 }),
  ];
  await withWatcher(state, async (fixture) => {
    await register(fixture, "ses-1", {
      kind: "github-branch",
      repo: REPO,
      ref: "feat/x",
    });
    await waitFor(() => fixture.mails.length === 1);
    assert.ok(fixture.mails[0].text.includes(`CI success on ${SHA_A}`));
  });
});

test("the check-suite read walks past its first page, and a short read holds the verdict", async () => {
  const state = ghState();
  state.branches.main = SHA_A;
  state.checkRuns[SHA_A] = [mkCheckRun(1)];
  state.checkSuites[SHA_A] = [
    ...Array.from({ length: 120 }, (_, i) => mkCheckSuite(i + 1)),
    mkCheckSuite(121, {
      conclusion: "action_required",
      latest_check_runs_count: 0,
    }),
  ];
  await withWatcher(state, async (fixture) => {
    await register(fixture, "ses-1", {
      kind: "github-branch",
      repo: REPO,
      ref: "main",
    });
    await passesOver(state, "check-suites", 3);
    assert.ok(
      state.calls.some(
        (call) => call.includes("check-suites") && call.includes("page=2"),
      ),
    );
    assert.equal(fixture.mails.length, 0, "the page-2 suite holds");
  });

  const short = ghState();
  short.branches.main = SHA_A;
  short.checkRuns[SHA_A] = [mkCheckRun(1)];
  short.checkSuites[SHA_A] = [mkCheckSuite(1), { id: "not-a-number" }];
  await withWatcher(short, async (fixture) => {
    await register(fixture, "ses-1", {
      kind: "github-branch",
      repo: REPO,
      ref: "main",
    });
    await passesOver(short, "check-suites", 3);
    assert.equal(fixture.mails.length, 0);
  });
});

test("a github-branch watch validates its ref, claims per branch, and survives its branch's deletion", async () => {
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

    // The branch does not exist (yet, or any more): the watch registers,
    // keeps its row, and wakes nothing.
    const first = await register(fixture, "ses-1", {
      kind: "github-branch",
      repo: REPO,
      ref: "gone",
    });
    assert.equal(first.existing, false);
    await passesOver(state, "/branches/gone", 3);
    assert.equal(fixture.mails.length, 0);
    assert.ok(ghRow(fixture, "ses-1", "github-branch"), "the row stays");

    const second = await register(fixture, "ses-2", {
      kind: "github-branch",
      repo: REPO,
      ref: "gone",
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
