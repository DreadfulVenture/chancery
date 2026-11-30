// The macOS identity path: the watcher reads pid + start time from ps
// instead of /proc. OC_WAKE_PS points the bin at a fake ps, so these run on
// any host.

import test from "node:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import assert from "node:assert/strict";
import {
  SEAM,
  collect,
  fakeHost,
  killWatcher,
  makeFakePs,
  outcomeLines,
  run,
  settle,
  spawnWatcher,
  tracePaths,
  waitFor,
} from "./oc-wake-suite.ts";

const STARTED = "Mon Nov 30 16:37:10 2026";

function psWatcherEnv(
  ps: string,
  pid: string,
  extra: Record<string, string | undefined>,
): Record<string, string | undefined> {
  return {
    OC_WAKE_WATCHER: "1",
    OC_WAKE_PID: pid,
    OC_WAKE_STARTTIME: STARTED,
    OC_WAKE_MESSAGE: "wake me",
    OC_WAKE_NAME: `oc-wake on-exit ${pid}`,
    OC_WAKE_SESSION: "ses_target",
    OC_WAKE_PS: ps,
    ...SEAM,
    ...extra,
  };
}

test(
  "ps path: the arm captures the ps start time, a live match keeps ticking, and a zombie fires",
  async () => {
    const host = await fakeHost();
    const ps = makeFakePs({ "511": { lstart: STARTED, stat: "S" } });
    const traces = tracePaths();
    let watcherPid: number | undefined;
    try {
      const armed = await run(
        [
          "--on-exit",
          "511",
          "--message",
          "done",
          "--url",
          host.url,
          "--session",
          "ses_target",
          "--quiet",
        ],
        {
          ...SEAM,
          OC_WAKE_PS: ps.script,
          OC_WAKE_STATE_FILE: traces.state,
          OC_WAKE_LOG_FILE: traces.log,
        },
      );
      watcherPid = Number(armed.stdout.trim());
      assert.equal(armed.exit, 0, armed.stderr);
      await settle(300);
      assert.equal(
        host.recorded().length,
        0,
        "the same process, still running, owes no wake",
      );
      assert.deepEqual(outcomeLines(traces.state), []);
      ps.set("511", { lstart: STARTED, stat: "Z" });
      await waitFor(() => host.recorded().length === 1);
      await waitFor(() => outcomeLines(traces.state).length === 1);
      const [line] = outcomeLines(traces.state);
      assert.equal(line.status, "posted");
      assert.match(line.why ?? "", /state Z/);
    } finally {
      if (watcherPid !== undefined) killWatcher(watcherPid);
      await host.close();
    }
  },
  { timeout: 15_000 },
);

test(
  "ps path: a recycled pid (another start time) stops the watcher with no post",
  async () => {
    const host = await fakeHost();
    const ps = makeFakePs({ "512": { lstart: STARTED } });
    const traces = tracePaths();
    const watcher = spawnWatcher(
      psWatcherEnv(ps.script, "512", {
        OC_WAKE_URL: host.url,
        OC_WAKE_STATE_FILE: traces.state,
        OC_WAKE_LOG_FILE: traces.log,
      }),
    );
    try {
      await settle(120);
      ps.set("512", { lstart: "Mon Nov 30 16:40:02 2026", stat: "Z" });
      const result = await collect(watcher);
      assert.equal(result.exit, 3);
      assert.equal(host.recorded().length, 0);
      assert.match(
        result.stderr,
        /recycled slug: pid 512 now carries starttime Mon Nov 30 16:40:02 2026, not the captured Mon Nov 30 16:37:10 2026/,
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
  "ps path: a gone pid fires",
  async () => {
    const host = await fakeHost();
    const ps = makeFakePs({ "513": { lstart: STARTED } });
    const traces = tracePaths();
    const watcher = spawnWatcher(
      psWatcherEnv(ps.script, "513", {
        OC_WAKE_URL: host.url,
        OC_WAKE_STATE_FILE: traces.state,
        OC_WAKE_LOG_FILE: traces.log,
      }),
    );
    try {
      await settle(120);
      ps.set("513", undefined);
      const result = await collect(watcher);
      assert.equal(result.exit, 0, result.stderr);
      assert.equal(host.recorded().length, 1);
      const lines = outcomeLines(traces.state);
      assert.equal(lines.length, 1);
      assert.equal(lines[0].status, "posted");
      assert.match(lines[0].why ?? "", /process vanished/);
    } finally {
      await host.close();
    }
  },
  { timeout: 15_000 },
);

test("ps path: arming a missing pid is a usage error, and a failing ps fails named", async () => {
  const ps = makeFakePs({});
  const missing = await run(
    [
      "--on-exit",
      "514",
      "--message",
      "x",
      "--url",
      "http://127.0.0.1:1",
      "--session",
      "s",
    ],
    {
      OC_WAKE_PS: ps.script,
    },
  );
  assert.equal(missing.exit, 2);
  assert.match(missing.stderr, /no process with pid 514 on this machine/);

  const broken = path.join(
    fs.mkdtempSync(path.join(os.tmpdir(), "oc-wake-ps-")),
    "ps",
  );
  fs.writeFileSync(broken, "#!/bin/sh\necho 'ps: bad option' >&2\nexit 2\n", {
    mode: 0o755,
  });
  const failed = await run(
    [
      "--on-exit",
      "514",
      "--message",
      "x",
      "--url",
      "http://127.0.0.1:1",
      "--session",
      "s",
    ],
    {
      OC_WAKE_PS: broken,
    },
  );
  assert.equal(failed.exit, 1);
  assert.match(failed.stderr, /ps failed reading pid 514/);
});
