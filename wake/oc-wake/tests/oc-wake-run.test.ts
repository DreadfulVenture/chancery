// The oc-wake suite's scenarios, split from the oc-wake suite (PRJ-582).

import test from "node:test";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import assert from "node:assert/strict";
import {
  SEAM,
  collect,
  fakeHost,
  killWatcher,
  makeProcRoot,
  outcomeLines,
  registrationFile,
  run,
  settle,
  spawnWatcher,
  tracePaths,
  waitFor,
  watcherEnv,
  writeEntry,
} from "./oc-wake-suite.ts";

test("arm-time validation: the pid and target shapes, an invalid --url, and a vanished target", async () => {
  const host = await fakeHost();
  const proc = makeProcRoot({ "72": { starttime: "1000" } });
  const traces = tracePaths();
  const armEnv = {
    ...SEAM,
    OC_WAKE_PROC_ROOT: proc.root,
    OC_WAKE_LOG_FILE: traces.log,
    OC_WAKE_STATE_FILE: traces.state,
  };
  try {
    const missingTrigger = await run(["--message", "wake", "--url", host.url], {
      OPENCODE_SESSION_ID: "s",
    });
    assert.equal(missingTrigger.exit, 2);
    assert.match(missingTrigger.stderr, /--on-exit <pid> is required/);

    for (const bad of ["0", "abc", "1.5"]) {
      const badPid = await run(
        ["--on-exit", bad, "--message", "wake", "--url", host.url],
        { OPENCODE_SESSION_ID: "s" },
      );
      assert.equal(badPid.exit, 2, bad);
      assert.match(badPid.stderr, /--on-exit must be a process id/);
    }
    // A dash-leading "pid" stops at the flag-eating guard first.
    const negative = await run(
      ["--on-exit", "-5", "--message", "wake", "--url", host.url],
      { OPENCODE_SESSION_ID: "s" },
    );
    assert.equal(negative.exit, 2);
    assert.match(negative.stderr, /--on-exit needs a value, not a flag/);

    const noMessage = await run(
      ["--on-exit", "1", "--message", "  ", "--url", host.url],
      { OPENCODE_SESSION_ID: "s" },
    );
    assert.equal(noMessage.exit, 2);
    assert.match(noMessage.stderr, /--message is required/);

    const noTarget = await run(
      ["--on-exit", "1", "--message", "wake", "--url", host.url],
      {},
    );
    assert.equal(noTarget.exit, 2);
    assert.match(noTarget.stderr, /no target session/);

    const unknown = await run(["--timer", "5"], {});
    assert.equal(unknown.exit, 2);
    assert.match(unknown.stderr, /unknown option: --timer/);

    const gone = await run(
      ["--on-exit", "73", "--message", "wake", "--url", "http://127.0.0.1:1"],
      { ...armEnv, OPENCODE_SESSION_ID: "s" },
    );
    assert.equal(gone.exit, 2);
    assert.match(gone.stderr, /no process with pid 73 on this machine/);

    // --url gets the arm-time guard the registration path gets: a malformed
    // or non-http(s) url fails named before the watcher detaches.
    const malformed = await run(
      ["--on-exit", "72", "--message", "wake", "--url", "not a url"],
      { ...armEnv, OPENCODE_SESSION_ID: "s" },
    );
    assert.equal(malformed.exit, 2);
    assert.match(malformed.stderr, /not a valid URL/);

    const scheme = await run(
      ["--on-exit", "72", "--message", "wake", "--url", "ftp://host/x"],
      { ...armEnv, OPENCODE_SESSION_ID: "s" },
    );
    assert.equal(scheme.exit, 2);
    assert.match(scheme.stderr, /must be http\(s\)/);

    // Without --url, the registration file is read up front; a missing one
    // names the path it looked at, and the watcher is never spawned.
    const noRegistration = await run(
      [
        "--on-exit",
        "72",
        "--message",
        "wake",
        "--service-file",
        "/no/such/opencode/service.json",
      ],
      { ...armEnv, OPENCODE_SESSION_ID: "s" },
    );
    assert.equal(noRegistration.exit, 1);
    assert.match(
      noRegistration.stderr,
      /no opencode service registration at .*\/no\/such\/opencode\/service\.json/,
    );

    // Every validation failure happens before any HTTP work: the fake host
    // saw nothing.
    assert.equal(host.recorded().length, 0);
  } finally {
    await host.close();
  }
});
test(
  "the watcher re-reads the registration at fire time and sends the host's basic credentials",
  async () => {
    const host = await fakeHost();
    const proc = makeProcRoot({ "46": { starttime: "1000" } });
    const traces = tracePaths();
    const file = registrationFile(host.url, "secret-password");
    const watcher = spawnWatcher(
      watcherEnv(proc, "46", {
        OC_WAKE_SERVICE_FILE: file,
        OC_WAKE_STATE_FILE: traces.state,
        OC_WAKE_LOG_FILE: traces.log,
      }),
    );
    try {
      fs.rmSync(path.join(proc.root, "46/stat"), { force: true });
      const result = await collect(watcher);
      assert.equal(result.exit, 0, result.stderr);
      const [only] = host.recorded();
      assert.equal(
        only.authorization,
        `Basic ${Buffer.from("opencode:secret-password").toString("base64")}`,
      );
    } finally {
      await host.close();
    }
  },
  { timeout: 15_000 },
);
test(
  "the OC_WAKE_PASSWORD environment reaches the post without touching argv",
  async () => {
    const host = await fakeHost();
    const proc = makeProcRoot({ "49": { starttime: "1000" } });
    const traces = tracePaths();
    const watcher = spawnWatcher(
      watcherEnv(proc, "49", {
        OC_WAKE_URL: host.url,
        OC_WAKE_PASSWORD: "env-password",
        OC_WAKE_STATE_FILE: traces.state,
        OC_WAKE_LOG_FILE: traces.log,
      }),
    );
    try {
      fs.rmSync(path.join(proc.root, "49/stat"), { force: true });
      const result = await collect(watcher);
      assert.equal(result.exit, 0, result.stderr);
      assert.equal(
        host.recorded()[0].authorization,
        `Basic ${Buffer.from("opencode:env-password").toString("base64")}`,
      );
    } finally {
      await host.close();
    }
  },
  { timeout: 15_000 },
);
test(
  "a host refusal surfaces as an exit-1 failure with the host's own text and a recorded why",
  async () => {
    const respond = {
      status: 403,
      body: {
        _tag: "ForbiddenError",
        message:
          "Scheduled tasks are disabled; set experimental.schedules in config",
      },
    };
    const host = await fakeHost({ respond: () => respond });
    const proc = makeProcRoot({ "48": { starttime: "1000" } });
    const traces = tracePaths();
    const watcher = spawnWatcher(
      watcherEnv(proc, "48", {
        OC_WAKE_URL: host.url,
        OC_WAKE_STATE_FILE: traces.state,
        OC_WAKE_LOG_FILE: traces.log,
      }),
    );
    try {
      fs.rmSync(path.join(proc.root, "48/stat"), { force: true });
      const result = await collect(watcher);
      assert.equal(result.exit, 1);
      assert.match(
        result.stderr,
        /the host refused the wake \(HTTP 403 ForbiddenError\)[\s\S]*Scheduled tasks are disabled/,
      );
      const lines = outcomeLines(traces.state);
      assert.equal(lines.length, 1);
      assert.equal(lines[0].status, "failed");
      assert.match(lines[0].why ?? "", /Scheduled tasks are disabled/);
    } finally {
      await host.close();
    }
  },
  { timeout: 15_000 },
);
test(
  "a body read that dies mid-response still leaves the failed record before the error surfaces",
  async () => {
    // Review id 212's combination: the host accepts the POST, then the
    // connection dies during the body read — the fetch never throws, the
    // text() does. The watcher records the failed receipt and exits 1 with
    // the error named; a lost wake is not a lost trace.
    let arrivals = 0;
    const server = http.createServer((request, response) => {
      arrivals += 1;
      response.writeHead(200, { "content-type": "application/json" });
      response.write('{"data": {"id": "sch_cut');
      // Reset the socket before the body ends: text() rejects.
      setTimeout(() => response.socket?.destroy(), 30);
    });
    const host = await new Promise<{
      url: string;
      arrivals: () => number;
      close: () => Promise<void>;
    }>((resolve) => {
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        assert.ok(address && typeof address === "object");
        resolve({
          url: `http://127.0.0.1:${address.port}`,
          arrivals: () => arrivals,
          close: () =>
            new Promise<void>((done) => {
              server.close(() => done());
            }),
        });
      });
    });
    const proc = makeProcRoot({ "55": { starttime: "1000" } });
    const traces = tracePaths();
    const watcher = spawnWatcher(
      watcherEnv(proc, "55", {
        OC_WAKE_URL: host.url,
        OC_WAKE_STATE_FILE: traces.state,
        OC_WAKE_LOG_FILE: traces.log,
      }),
    );
    try {
      fs.rmSync(path.join(proc.root, "55/stat"), { force: true });
      const result = await collect(watcher);
      assert.equal(result.exit, 1);
      assert.equal(host.arrivals(), 1, "the POST was accepted before the cut");
      assert.match(
        result.stderr,
        /the wake response body read failed after HTTP 200/,
      );
      const lines = outcomeLines(traces.state);
      assert.equal(lines.length, 1);
      assert.equal(lines[0].status, "failed");
      assert.match(lines[0].why ?? "", /body read failed after HTTP 200/);
    } finally {
      await host.close();
    }
  },
  { timeout: 15_000 },
);
test(
  "session targeting: the env default, the positional, and --session outranking both",
  async () => {
    const host = await fakeHost();
    const proc = makeProcRoot({ "50": { starttime: "1" } });
    const traces = tracePaths();
    try {
      const envOnly = await run(
        ["--on-exit", "50", "--message", "wake", "--url", host.url],
        {
          ...SEAM,
          OC_WAKE_PROC_ROOT: proc.root,
          OPENCODE_SESSION_ID: "ses_env",
          OC_WAKE_LOG_FILE: traces.log,
          OC_WAKE_STATE_FILE: traces.state,
        },
      );
      assert.equal(envOnly.exit, 0, envOnly.stderr);
      killWatcher(JSON.parse(envOnly.stdout).watcher);
      assert.equal(JSON.parse(envOnly.stdout).sessionID, "ses_env");

      const positional = await run(
        [
          "ses_other",
          "--on-exit",
          "50",
          "--message",
          "wake",
          "--url",
          host.url,
        ],
        {
          ...SEAM,
          OC_WAKE_PROC_ROOT: proc.root,
          OPENCODE_SESSION_ID: "ses_env",
          OC_WAKE_LOG_FILE: traces.log,
          OC_WAKE_STATE_FILE: traces.state,
        },
      );
      assert.equal(positional.exit, 0, positional.stderr);
      killWatcher(JSON.parse(positional.stdout).watcher);
      assert.equal(JSON.parse(positional.stdout).sessionID, "ses_other");

      const flagged = await run(
        [
          "--session",
          "ses_flagged",
          "--on-exit",
          "50",
          "--message",
          "wake",
          "--url",
          host.url,
        ],
        {
          ...SEAM,
          OC_WAKE_PROC_ROOT: proc.root,
          OPENCODE_SESSION_ID: "ses_env",
          OC_WAKE_LOG_FILE: traces.log,
          OC_WAKE_STATE_FILE: traces.state,
        },
      );
      assert.equal(flagged.exit, 0, flagged.stderr);
      killWatcher(JSON.parse(flagged.stdout).watcher);
      assert.equal(JSON.parse(flagged.stdout).sessionID, "ses_flagged");

      // No armed watcher ever reached the host: every one above was killed
      // while the fake proc tree kept its pid alive and silent.
      await settle(200);
      assert.equal(host.recorded().length, 0);
    } finally {
      await host.close();
    }
  },
  { timeout: 15_000 },
);
test(
  "an inherited OC_WAKE_URL or OC_WAKE_SERVICE_FILE does not reach the watcher",
  async () => {
    // The registration file points the watcher at host A; the environment
    // smuggles host B. Scrubbed inputs mean the CLI's arguments (here: the
    // service file) are the only host the watcher can discover, so the post
    // lands on A and B records nothing.
    const hostA = await fakeHost();
    const hostB = await fakeHost();
    const proc = makeProcRoot({ "60": { starttime: "1000" } });
    const traces = tracePaths();
    const file = registrationFile(hostA.url, "secret-password");
    try {
      const armed = await run(
        [
          "--on-exit",
          "60",
          "--message",
          "wake",
          "--service-file",
          file,
          "--quiet",
        ],
        {
          ...SEAM,
          OC_WAKE_PROC_ROOT: proc.root,
          OC_WAKE_LOG_FILE: traces.log,
          OC_WAKE_STATE_FILE: traces.state,
          OPENCODE_SESSION_ID: "ses_target",
          OC_WAKE_URL: hostB.url,
          OC_WAKE_SERVICE_FILE: "/smuggled/opencode/service.json",
        },
      );
      assert.equal(armed.exit, 0, armed.stderr);
      fs.rmSync(path.join(proc.root, "60/stat"), { force: true });
      await waitFor(() => outcomeLines(traces.state).length === 1);
      const [line] = outcomeLines(traces.state);
      assert.equal(line.status, "posted");
      assert.equal(line.sessionID, "ses_target");
      assert.equal(
        hostA.recorded()[0].authorization,
        `Basic ${Buffer.from("opencode:secret-password").toString("base64")}`,
      );
      await settle(200);
      assert.equal(hostB.recorded().length, 0, "the smuggled host got nothing");
    } finally {
      await hostA.close();
      await hostB.close();
    }
  },
  { timeout: 15_000 },
);
test("the argument reader stops at a following flag instead of eating it", async () => {
  // A value-taking flag followed by another flag is a usage error naming
  // both; the stdin sentinel stays special, and the joined form keeps
  // dash-leading values reachable.
  const eatenMessage = await run(
    ["--on-exit", "1", "--message", "--quiet", "--url", "http://127.0.0.1:1"],
    SEAM,
    "",
  );
  assert.equal(eatenMessage.exit, 2);
  assert.match(eatenMessage.stderr, /--message needs a value, not a flag/);

  const eatenSession = await run(
    [
      "--on-exit",
      "1",
      "--session",
      "--url",
      "http://127.0.0.1:1",
      "--message",
      "wake",
    ],
    SEAM,
  );
  assert.equal(eatenSession.exit, 2);
  assert.match(eatenSession.stderr, /--session needs a value, not a flag/);

  const sentinel = await run(
    ["--on-exit", "1", "--message", "-", "--url", "http://127.0.0.1:1"],
    SEAM,
    "piped wake",
  );
  assert.equal(
    sentinel.exit,
    2,
    "no target session: the pipe was read as the message, the arm failed on the target",
  );
  assert.match(sentinel.stderr, /no target session/);

  const joinedDashValue = await run(
    ["--on-exit=1", "--message=-dash value", "--url", "http://127.0.0.1:1"],
    SEAM,
    "",
  );
  assert.equal(
    joinedDashValue.exit,
    2,
    "the arm failed on the target, not the message",
  );
  assert.match(joinedDashValue.stderr, /no target session/);
});
test(
  "the route joins under the registration url's own path",
  async () => {
    // A mount prefix in the base url survives; the fake host records the
    // request path so the joined shape is observable.
    let requestPath: string | undefined;
    const server = http.createServer((request, response) => {
      requestPath = request.url ?? "";
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ data: { id: "sch_prefixed" } }));
    });
    const base = await new Promise<string>((resolve) => {
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        assert.ok(address && typeof address === "object");
        resolve(`http://127.0.0.1:${address.port}/mount`);
      });
    });
    const proc = makeProcRoot({ "61": { starttime: "1000" } });
    const traces = tracePaths();
    const watcher = spawnWatcher(
      watcherEnv(proc, "61", {
        OC_WAKE_URL: base,
        OC_WAKE_STATE_FILE: traces.state,
        OC_WAKE_LOG_FILE: traces.log,
      }),
    );
    try {
      fs.rmSync(path.join(proc.root, "61/stat"), { force: true });
      const result = await collect(watcher);
      assert.equal(result.exit, 0, result.stderr);
      await waitFor(() => requestPath !== undefined);
      assert.equal(requestPath, "/mount/api/experimental/schedule");
    } finally {
      await new Promise<void>((done) => server.close(() => done()));
    }
  },
  { timeout: 15_000 },
);
test(
  "a service restart between arming and exit is handled with the fresh registration value",
  async () => {
    // The bin's header claims the watcher re-reads the registration at
    // fire time, so a service restart in between is handled. The test
    // stages exactly that: the registration names host A at arm, the
    // file is rewritten to host B before the watched process exits, and
    // the post must land on B — the fresh value — with A never
    // contacted.
    const hostA = await fakeHost();
    const hostB = await fakeHost();
    const proc = makeProcRoot({ "413": { starttime: "999000" } });
    const traces = tracePaths();
    const registration = registrationFile(hostA.url, "pw-one");
    let watcherPid: number | undefined;
    try {
      const armed = await run(
        [
          "--on-exit",
          "413",
          "--message",
          "restart me",
          "--service-file",
          registration,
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
      assert.equal(armed.exit, 0, armed.stderr);
      watcherPid = Number(JSON.parse(armed.stdout).watcher);
      // The restart: the registration file now names the new host.
      fs.writeFileSync(
        registration,
        JSON.stringify({
          id: "svc_test",
          version: "2.2.5",
          url: hostB.url,
          pid: 1,
          password: "pw-two",
        }),
      );
      writeEntry(proc.root, "413", { starttime: "999000", state: "Z" });
      await waitFor(() => hostB.recorded().length === 1);
      assert.equal(
        hostA.recorded().length,
        0,
        "the stale host is never contacted",
      );
      const [only] = hostB.recorded();
      assert.equal(only.path, "/api/experimental/schedule");
      // The fresh registration's password rode the post.
      assert.equal(
        only.authorization,
        `Basic ${Buffer.from("opencode:pw-two").toString("base64")}`,
      );
      // The post's response and the outcome record's append are two
      // moments; the record waits for itself.
      await waitFor(() => outcomeLines(traces.state).length === 1);
      const lines = outcomeLines(traces.state);
      assert.equal(lines.length, 1);
      assert.equal(lines[0].status, "posted");
    } finally {
      if (watcherPid !== undefined) killWatcher(watcherPid);
      await hostA.close();
      await hostB.close();
    }
  },
  { timeout: 15_000 },
);
test(
  "a registration without a password, with no OC_WAKE_PASSWORD, fails named at arm time",
  async () => {
    // The credential is part of the deployment the registration
    // describes; a post without it can only fail at the watcher's
    // fire-time, where the trace alone observes. The arm says so now.
    const host = await fakeHost();
    const proc = makeProcRoot({ "414": { starttime: "999000" } });
    const passwordless = registrationFile(host.url);
    try {
      const armed = await run(
        [
          "--on-exit",
          "414",
          "--message",
          "nobody is listening",
          "--service-file",
          passwordless,
          "--session",
          "ses_target",
        ],
        {
          ...SEAM,
          OC_WAKE_PROC_ROOT: proc.root,
        },
      );
      assert.equal(armed.exit, 1);
      assert.match(armed.stderr, /credential is unset or empty/);
      assert.equal(host.recorded().length, 0);
    } finally {
      await host.close();
    }
  },
  { timeout: 15_000 },
);
