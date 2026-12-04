// The oc-wake suite's scenarios, split from the oc-wake suite (PRJ-582).

import test from "node:test";
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import {
  SEAM,
  collect,
  fakeHost,
  killWatcher,
  makeProcRoot,
  outcomeLines,
  run,
  settle,
  spawnWatcher,
  tracePaths,
  waitFor,
  watcherEnv,
  writeEntry,
} from "./oc-wake-suite.ts";

test(
  "--on-exit arms a detached watcher that posts the envelope once at exit",
  async () => {
    const host = await fakeHost();
    // A fake proc entry, not a real child: the arm-vs-exit race a real
    // 300ms process runs (the CLI's node boot on a loaded machine can
    // lose to the process's exit and fail the arm) has no place here —
    // the entry exists until the test flips it to a zombie, and the
    // watcher's own loop does the rest.
    const proc = makeProcRoot({ "411": { starttime: "999000" } });
    const traces = tracePaths();
    let watcherPid: number | undefined;
    try {
      const armed = await run(
        [
          "--on-exit",
          "411",
          "--message",
          "check finished",
          "--url",
          host.url,
          "--session",
          "ses_target",
        ],
        {
          ...SEAM,
          OC_WAKE_PROC_ROOT: proc.root,
          OC_WAKE_STATE_FILE: traces.state,
          OC_WAKE_LOG_FILE: traces.log,
        },
      );
      // The pid is captured before anything can throw, so a failing
      // assertion still leaves the finally a watcher to cancel.
      const printed = JSON.parse(armed.stdout);
      watcherPid = printed.watcher;
      assert.equal(armed.exit, 0, armed.stderr);
      assert.equal(printed.ok, true);
      assert.equal(printed.watching, 411);
      assert.ok(printed.watcher > 0);
      assert.equal(printed.sessionID, "ses_target");
      assert.match(printed.note, /kill the watcher pid to cancel/);
      writeEntry(proc.root, "411", { starttime: "999000", state: "Z" });
      await waitFor(() => host.recorded().length === 1);
      const [only] = host.recorded();
      assert.equal(only.method, "POST");
      assert.equal(only.path, "/api/experimental/schedule");
      assert.deepEqual(only.body, {
        sessionID: "ses_target",
        name: "oc-wake on-exit 411",
        when: { in: "1 second" },
        prompt: "Scheduled wake (oc-wake): check finished",
      });
      // One schedule out of one exit: later tick windows do not produce more.
      await settle(250);
      assert.equal(host.recorded().length, 1);
      // The posted outcome is on record, and the happy path left the
      // watchdog's stderr file empty (only anomalies write there).
      const lines = outcomeLines(traces.state);
      assert.equal(lines.length, 1);
      assert.equal(lines[0].status, "posted");
      assert.equal(lines[0].sessionID, "ses_target");
      assert.equal(lines[0].scheduleId, "sch_test0");
      assert.match(lines[0].why ?? "", /exit detected/);
      assert.ok(
        !fs.existsSync(traces.log) ||
          fs.readFileSync(traces.log, "utf8") === "",
        "happy stderr is silent",
      );
    } finally {
      if (watcherPid !== undefined) killWatcher(watcherPid);
      await host.close();
    }
  },
  { timeout: 15_000 },
);
test(
  "a pipe-carried message rides the envelope; --quiet prints only the watcher pid",
  async () => {
    const host = await fakeHost();
    // The vanished-entry exit semantics this time: the fake entry exists
    // at arm, and the watched process's disappearance is the test
    // deleting it — no real child, no race.
    const proc = makeProcRoot({ "412": { starttime: "999000" } });
    const traces = tracePaths();
    let watcherPid: number | undefined;
    try {
      const armed = await run(
        ["--on-exit", "412", "--message", "-", "--url", host.url, "--quiet"],
        {
          ...SEAM,
          OC_WAKE_PROC_ROOT: proc.root,
          OPENCODE_SESSION_ID: "ses_own",
          OC_WAKE_STATE_FILE: traces.state,
          OC_WAKE_LOG_FILE: traces.log,
        },
        "done running the long task\n",
      );
      // Same capture-before-assert order as the detached-watcher test: a
      // failed match must not leave the armed watcher unkilled.
      watcherPid = Number(armed.stdout.trim());
      assert.equal(armed.exit, 0, armed.stderr);
      assert.match(
        armed.stdout,
        /^\d+\n$/,
        "--quiet prints only the watcher pid",
      );
      fs.rmSync(path.join(proc.root, "412"), { recursive: true, force: true });
      await waitFor(() => host.recorded().length === 1);
      const [only] = host.recorded();
      assert.deepEqual(only.body, {
        sessionID: "ses_own",
        name: "oc-wake on-exit 412",
        when: { in: "1 second" },
        prompt: "Scheduled wake (oc-wake): done running the long task",
      });
    } finally {
      if (watcherPid !== undefined) killWatcher(watcherPid);
      await host.close();
    }
  },
  { timeout: 15_000 },
);
test(
  "a watched process that keeps running posts nothing and records nothing",
  async () => {
    const host = await fakeHost();
    const proc = makeProcRoot({ "71": { starttime: "999000" } });
    const traces = tracePaths();
    const watcher = spawnWatcher(
      watcherEnv(proc, "71", {
        OC_WAKE_URL: host.url,
        OC_WAKE_STATE_FILE: traces.state,
        OC_WAKE_LOG_FILE: traces.log,
      }),
    );
    try {
      await settle(350);
      assert.equal(
        host.recorded().length,
        0,
        "a live process must not produce a wake",
      );
      assert.deepEqual(
        outcomeLines(traces.state),
        [],
        "no decision, no outcome record",
      );
    } finally {
      watcher.kill("SIGKILL");
      await settle(50);
      await host.close();
    }
  },
  { timeout: 15_000 },
);
test(
  "a recycled pid (the slot returns with another starttime) stops the watcher with a trace and no post",
  async () => {
    const host = await fakeHost();
    const proc = makeProcRoot({ "42": { starttime: "1000" } });
    const traces = tracePaths();
    const watcher = spawnWatcher(
      watcherEnv(proc, "42", {
        OC_WAKE_URL: host.url,
        OC_WAKE_STATE_FILE: traces.state,
        OC_WAKE_LOG_FILE: traces.log,
      }),
    );
    try {
      // Between the watcher's reads the slot carries a stranger, so no vanish
      // is observed — the recycle swallowed the pid inside one tick window.
      await settle(120);
      writeEntry(proc.root, "42", {
        starttime: "2000",
        comm: "thief",
        state: "R",
      });
      const result = await collect(watcher);
      assert.equal(result.exit, 3);
      assert.equal(host.recorded().length, 0);
      // A lost wake leaves a trace: the anomalous path named, the outcome
      // recorded.
      assert.match(
        result.stderr,
        /recycled slug: pid 42 now carries starttime 2000, not the captured 1000/,
      );
      const lines = outcomeLines(traces.state);
      assert.equal(lines.length, 1);
      assert.equal(lines[0].status, "recycled-slug");
      assert.equal(lines[0].pid, "42");
      assert.equal(lines[0].sessionID, "ses_target");
      assert.match(lines[0].why ?? "", /2000/);
    } finally {
      await host.close();
    }
  },
  { timeout: 15_000 },
);
test(
  "a recycled stranger that exits unreaped (state Z, foreign starttime) posts nothing",
  async () => {
    // Review id 200's combination: the watched pid is reaped and recycled
    // into a stranger's unreaped process, so the entry reads zombie with a
    // foreign starttime. Identity is checked before state, so this is a
    // recycled slug — the watcher leaves silently with a trace, and no wake
    // is posted for a process the caller never named.
    const host = await fakeHost();
    const proc = makeProcRoot({ "54": { starttime: "1000" } });
    const traces = tracePaths();
    const watcher = spawnWatcher(
      watcherEnv(proc, "54", {
        OC_WAKE_URL: host.url,
        OC_WAKE_STATE_FILE: traces.state,
        OC_WAKE_LOG_FILE: traces.log,
      }),
    );
    try {
      await settle(120);
      writeEntry(proc.root, "54", {
        starttime: "2000",
        comm: "thief",
        state: "Z",
      });
      const result = await collect(watcher);
      assert.equal(result.exit, 3);
      await settle(250);
      assert.equal(host.recorded().length, 0);
      assert.match(
        result.stderr,
        /recycled slug: pid 54 now carries starttime 2000/,
      );
      const lines = outcomeLines(traces.state);
      assert.equal(lines.length, 1);
      assert.equal(lines[0].status, "recycled-slug");
    } finally {
      await host.close();
    }
  },
  { timeout: 15_000 },
);
test(
  "an identity row that never completes fails the watcher named, with no verdict and no post",
  async () => {
    // DV-673: an incomplete row used to decide — a stat file caught
    // mid-write parsed to starttime undefined, and the watcher took it for
    // a foreign starttime. The row gate and the retry budget make an
    // unreadable identity a named failure instead: no recycled-slug exit,
    // no vanished-process wake, a failed outcome record as the receipt.
    const host = await fakeHost();
    const proc = makeProcRoot({});
    const traces = tracePaths();
    fs.mkdirSync(path.join(proc.root, "54"), { recursive: true });
    fs.writeFileSync(
      path.join(proc.root, "54", "stat"),
      "54 (thief) Z 1 1 1 0",
    );
    const watcher = spawnWatcher({
      OC_WAKE_WATCHER: "1",
      OC_WAKE_PID: "54",
      OC_WAKE_STARTTIME: "1000",
      OC_WAKE_MESSAGE: "wake me",
      OC_WAKE_NAME: "oc-wake on-exit 54",
      OC_WAKE_SESSION: "ses_target",
      OC_WAKE_PROC_ROOT: proc.root,
      ...SEAM,
      OC_WAKE_URL: host.url,
      OC_WAKE_STATE_FILE: traces.state,
      OC_WAKE_LOG_FILE: traces.log,
    });
    try {
      const result = await collect(watcher);
      assert.equal(result.exit, 1);
      assert.match(result.stderr, /stayed incomplete across 5 attempts/);
      await settle(100);
      assert.equal(host.recorded().length, 0);
      const lines = outcomeLines(traces.state);
      assert.equal(lines.length, 1);
      assert.equal(lines[0].status, "failed");
      assert.match(lines[0].why ?? "", /stayed incomplete/);
    } finally {
      await host.close();
    }
  },
  { timeout: 15_000 },
);
test(
  "a vanished pid fires — the orphan of a backgrounded command included",
  async () => {
    const host = await fakeHost();
    const proc = makeProcRoot({ "43": { starttime: "1000" } });
    const traces = tracePaths();
    const watcher = spawnWatcher(
      watcherEnv(proc, "43", {
        OC_WAKE_URL: host.url,
        OC_WAKE_STATE_FILE: traces.state,
        OC_WAKE_LOG_FILE: traces.log,
      }),
    );
    try {
      await settle(120);
      fs.rmSync(path.join(proc.root, "43/stat"), { force: true });
      const result = await collect(watcher);
      assert.equal(result.exit, 0, result.stderr);
      await waitFor(() => host.recorded().length === 1);
      const lines = outcomeLines(traces.state);
      assert.equal(lines.length, 1);
      assert.equal(lines[0].status, "posted");
      assert.match(lines[0].why ?? "", /process vanished/);
      await settle(250);
      assert.equal(host.recorded().length, 1, "one vanish, one wake");
    } finally {
      await host.close();
    }
  },
  { timeout: 15_000 },
);
test(
  "a zombie fires: state Z means exited, reaped or not",
  async () => {
    const host = await fakeHost();
    const proc = makeProcRoot({ "44": { starttime: "1000" } });
    const traces = tracePaths();
    const watcher = spawnWatcher(
      watcherEnv(proc, "44", {
        OC_WAKE_URL: host.url,
        OC_WAKE_STATE_FILE: traces.state,
        OC_WAKE_LOG_FILE: traces.log,
      }),
    );
    try {
      await settle(120);
      writeEntry(proc.root, "44", {
        starttime: "1000",
        comm: "long-check",
        state: "Z",
      });
      const result = await collect(watcher);
      assert.equal(result.exit, 0, result.stderr);
      await waitFor(() => host.recorded().length === 1);
      const lines = outcomeLines(traces.state);
      assert.equal(lines.length, 1);
      assert.equal(lines[0].status, "posted");
      assert.match(lines[0].why ?? "", /state Z/);
    } finally {
      await host.close();
    }
  },
  { timeout: 15_000 },
);
test(
  "a vanished pid whose slot returns as a stranger still fired once",
  async () => {
    const host = await fakeHost();
    const proc = makeProcRoot({ "45": { starttime: "1000" } });
    const traces = tracePaths();
    const watcher = spawnWatcher(
      watcherEnv(proc, "45", {
        OC_WAKE_URL: host.url,
        OC_WAKE_STATE_FILE: traces.state,
        OC_WAKE_LOG_FILE: traces.log,
      }),
    );
    try {
      await settle(120);
      fs.rmSync(path.join(proc.root, "45/stat"), { force: true });
      // The watcher fires on the vanish; whatever reuses the slot afterwards
      // is no part of the identity any more (pid + starttime is).
      const result = await collect(watcher);
      assert.equal(result.exit, 0, result.stderr);
      writeEntry(proc.root, "45", {
        starttime: "9000",
        comm: "thief",
        state: "R",
      });
      await settle(250);
      assert.equal(host.recorded().length, 1);
      assert.equal(outcomeLines(traces.state).length, 1);
    } finally {
      await host.close();
    }
  },
  { timeout: 15_000 },
);
test("the removed --after forms error as usage with the replacement note", async () => {
  for (const after of ["20m", "2h", "90s", "7d"]) {
    const result = await run(
      ["--after", after, "--message", "wake", "--url", "http://127.0.0.1:1"],
      SEAM,
    );
    assert.equal(result.exit, 2, after);
    assert.match(result.stderr, /--after was removed/);
  }
});
test("--password is rejected from argv in favour of the OC_WAKE_PASSWORD environment", async () => {
  const valueForm = await run(
    [
      "--on-exit",
      "1",
      "--password",
      "leaked-by-ps",
      "--message",
      "wake",
      "--url",
      "http://127.0.0.1:1",
    ],
    { OPENCODE_SESSION_ID: "s" },
  );
  assert.equal(valueForm.exit, 2);
  assert.match(valueForm.stderr, /--password was taken off the command line/);
  assert.match(valueForm.stderr, /OC_WAKE_PASSWORD/);

  const joinedForm = await run(
    [
      "--on-exit=1",
      "--password=leaked-by-ps",
      "--message",
      "wake",
      "--url",
      "http://127.0.0.1:1",
    ],
    { OPENCODE_SESSION_ID: "s" },
  );
  assert.equal(joinedForm.exit, 2);
  assert.match(joinedForm.stderr, /--password was taken off the command line/);
});
test("a NUL byte in the message is a usage error", async () => {
  const traces = tracePaths();
  const result = await run(
    ["--on-exit", "1", "--message", "-", "--url", "http://127.0.0.1:1"],
    { ...SEAM, OPENCODE_SESSION_ID: "s", OC_WAKE_LOG_FILE: traces.log },
    "part one\0part two",
  );
  assert.equal(result.exit, 2);
  assert.match(result.stderr, /NUL byte/);
});
