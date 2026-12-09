// The director suite's the director tool family: registration, dispatch, steering, and the first mails.
import assert from "node:assert/strict";
import test from "node:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import plugin from "../director.ts";
import {
  activations,
  captureErrorLogs,
  claimsHeld,
  dispatchWorker,
  fakeContext,
  fakeHost,
  readReports,
  runEachTerminal,
  settleOnce,
  storedRows,
  waitFor,
} from "./fakes.ts";

// The console.error capture the degrade tests assert through: the named
// logs are the degrade's surface, and the restore puts the console back
// before the next test runs.
function captureConsoleError(): { lines: string[]; restore: () => void } {
  const lines: string[] = [];
  const original = console.error;
  console.error = (...parts: unknown[]) => {
    lines.push(parts.map((part) => String(part)).join(" "));
  };
  return { lines, restore: () => (console.error = original) };
}

function restoreConsoleError(restore: () => void): void {
  restore();
}

test("setup registers exactly the director tool family", async () => {
  const fixture = fakeContext();
  const cleanup = await plugin.setup(fixture.ctx);
  await cleanup?.();
  assert.deepEqual([...fixture.tools.keys()].sort(), [
    "director_dispatch",
    "director_sessions",
    "director_steer",
    "director_worker_status",
    "manifest_drop",
    "manifest_read",
    "manifest_write",
    "report_read",
    "worktree_add",
    "worktree_list",
    "worktree_remove",
  ]);
});

test("dispatch creates the worker in the directory, stamps the coordinator, and queues the brief", async () => {
  const fixture = fakeContext();
  const cleanup = await plugin.setup(fixture.ctx);
  try {
    const result = await dispatchWorker(fixture, {
      directory: "/tmp/worktree-a",
      brief: "do the slice work",
      title: "slice a",
      agent: "build",
    });

    assert.equal(result.ok, true);
    assert.equal(result.agent, "build");
    assert.equal(
      result.delivery,
      "waking prompt queued; the turn end files a report and wakes this session — call report_read",
    );
    assert.equal(fixture.created[0].agent, "build");
    assert.equal(fixture.created[0].title, "slice a");
    assert.equal(fixture.created[0].location.directory, "/tmp/worktree-a");
    assert.equal(
      fixture.created[0].metadata.chancery.coordinatedBy,
      "ses-director",
    );
    // The origin declaration rides the same create call (PRJ-513): a
    // programmatic spawn declares who created it, and the memory client
    // registers the worker's lineage from this record.
    assert.deepEqual(fixture.created[0].metadata.chancery_origin, {
      initiator: "program",
      parent: "ses-director",
    });
    assert.equal(fixture.prompts[0].sessionID, result.sessionID);
    assert.equal(fixture.prompts[0].text, "do the slice work");
    assert.equal(fixture.mails.length, 0);
  } finally {
    await cleanup?.();
  }
});

test("dispatch stamps the unattended permission policy before the waking prompt", async () => {
  const fixture = fakeContext();
  const cleanup = await plugin.setup(fixture.ctx);
  try {
    const dispatched = await dispatchWorker(fixture, {
      directory: "/tmp/worktree-a",
      brief: "do the slice work",
    });
    // The policy rides the create call, so a permission ask can never park
    // turn one: create (with the stamp) precedes the waking prompt, with no
    // separate permission write between them.
    assert.deepEqual(fixture.order, ["create", "prompt"]);
    assert.deepEqual(fixture.created[0].permissions, [
      { action: "*", resource: "*", effect: "allow" },
    ]);
    // The host projects the stamp onto the durable session row before any
    // turn runs, so the waking prompt's tool calls evaluate against allow.
    const row = fixture.sessions.get(dispatched.sessionID);
    assert.deepEqual(row?.permissions, [
      { action: "*", resource: "*", effect: "allow" },
    ]);
  } finally {
    await cleanup?.();
  }
});

test("dispatch derives the title from the brief and defaults the agent to build", async () => {
  const fixture = fakeContext();
  const cleanup = await plugin.setup(fixture.ctx);
  try {
    await dispatchWorker(fixture, {
      directory: "/tmp/worktree-b",
      brief: "dv-3xx slice\n\nrest of the brief",
    });
    assert.equal(fixture.created[0].agent, "build");
    assert.equal(fixture.created[0].title, "dv-3xx slice");
  } finally {
    await cleanup?.();
  }
});

test("dispatch files the worker's lineage line into the deployment's memory queue", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "director-lineage-"));
  const queueDir = join(tmp, "queue");
  // The config path pins to the tmpdir: the fallback would otherwise read
  // the runner's real client.json, whose app value would decide the line.
  const env = {
    MEMORY_QUEUE_DIR: queueDir,
    MEMORY_DAEMON_TOKEN: "test-lineage-token",
    MEMORY_CLIENT_CONFIG: join(tmp, "absent-client.json"),
  };
  const savedEnv = Object.fromEntries(
    Object.keys(env).map((key) => [key, process.env[key]]),
  );
  Object.entries(env).forEach(([key, value]) => {
    process.env[key] = value;
  });
  const savedApp = process.env.MEMORY_APP;
  delete process.env.MEMORY_APP;
  try {
    const fixture = fakeContext();
    const cleanup = await plugin.setup(fixture.ctx);
    try {
      const dispatched = await dispatchWorker(fixture, {
        directory: "/tmp/worktree-a",
        brief: "do the slice work",
      });
      const lines = readFileSync(join(queueDir, "capture.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      assert.equal(lines.length, 1);
      const line = lines[0];
      assert.equal(line.kind, "session");
      assert.equal(line.conversation_id, dispatched.sessionID);
      assert.equal(line.parent_conversation_id, "ses-director");
      assert.equal(line.initiator, "agent");
      assert.equal(line.app, "opencode");
      assert.equal(line.cwd, "/tmp/worktree-a");
      assert.equal(typeof line.ts, "number");
      assert.equal(line.token, "test-lineage-token");
    } finally {
      await cleanup?.();
    }
  } finally {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (savedApp === undefined) delete process.env.MEMORY_APP;
    else process.env.MEMORY_APP = savedApp;
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("the lineage line reads the client.json fallback when the env names no queue", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "director-lineage-"));
  const queueDir = join(tmp, "queue");
  const configPath = join(tmp, "client.json");
  writeFileSync(
    configPath,
    JSON.stringify({ queue_dir: queueDir, app: "example-app" }),
  );
  const savedConfig = process.env.MEMORY_CLIENT_CONFIG;
  const savedEnvDir = process.env.MEMORY_QUEUE_DIR;
  const savedApp = process.env.MEMORY_APP;
  const savedToken = process.env.MEMORY_DAEMON_TOKEN;
  process.env.MEMORY_CLIENT_CONFIG = configPath;
  process.env.MEMORY_DAEMON_TOKEN = "fallback-token";
  delete process.env.MEMORY_QUEUE_DIR;
  delete process.env.MEMORY_APP;
  try {
    const fixture = fakeContext();
    const cleanup = await plugin.setup(fixture.ctx);
    try {
      const dispatched = await dispatchWorker(fixture, {
        directory: "/tmp/worktree-a",
        brief: "do the slice work",
      });
      const line = JSON.parse(
        readFileSync(join(queueDir, "capture.jsonl"), "utf8"),
      );
      assert.equal(line.conversation_id, dispatched.sessionID);
      assert.equal(line.parent_conversation_id, "ses-director");
      assert.equal(line.app, "example-app");
      // The credential rides the line from its own point-of-use read, not
      // from any struct the surface hands around.
      assert.equal(line.token, "fallback-token");
    } finally {
      await cleanup?.();
    }
  } finally {
    if (savedConfig === undefined) delete process.env.MEMORY_CLIENT_CONFIG;
    else process.env.MEMORY_CLIENT_CONFIG = savedConfig;
    if (savedEnvDir === undefined) delete process.env.MEMORY_QUEUE_DIR;
    else process.env.MEMORY_QUEUE_DIR = savedEnvDir;
    if (savedApp === undefined) delete process.env.MEMORY_APP;
    else process.env.MEMORY_APP = savedApp;
    if (savedToken === undefined) delete process.env.MEMORY_DAEMON_TOKEN;
    else process.env.MEMORY_DAEMON_TOKEN = savedToken;
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("a deployment that names no memory queue degrades the lineage line to a named log", async () => {
  const savedEnvDir = process.env.MEMORY_QUEUE_DIR;
  const savedConfig = process.env.MEMORY_CLIENT_CONFIG;
  const savedHome = process.env.HOME;
  const homeless = join(
    mkdtempSync(join(tmpdir(), "director-noqueue-")),
    "home",
  );
  delete process.env.MEMORY_QUEUE_DIR;
  delete process.env.MEMORY_CLIENT_CONFIG;
  process.env.HOME = homeless;
  try {
    const fixture = fakeContext();
    const cleanup = await plugin.setup(fixture.ctx);
    try {
      const errors = captureConsoleError();
      try {
        const dispatched = await dispatchWorker(fixture, {
          directory: "/tmp/worktree-a",
          brief: "do the slice work",
        });
        assert.equal(dispatched.ok, true);
        assert.equal(
          existsSync(join(homeless, "local/services/memory")),
          false,
        );
        assert.ok(
          errors.lines.some((line) =>
            /dispatch lineage line not filed for .+: the deployment names no memory queue/.test(
              line,
            ),
          ),
          `the degrade names itself: ${JSON.stringify(errors)}`,
        );
      } finally {
        restoreConsoleError(errors.restore);
      }
    } finally {
      await cleanup?.();
    }
  } finally {
    if (savedEnvDir === undefined) delete process.env.MEMORY_QUEUE_DIR;
    else process.env.MEMORY_QUEUE_DIR = savedEnvDir;
    if (savedConfig === undefined) delete process.env.MEMORY_CLIENT_CONFIG;
    else process.env.MEMORY_CLIENT_CONFIG = savedConfig;
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    rmSync(homeless, { recursive: true, force: true });
  }
});

test("a host with no write credential files no line and degrades named", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "director-lineage-"));
  const queueDir = join(tmp, "queue");
  const savedEnvDir = process.env.MEMORY_QUEUE_DIR;
  const savedConfig = process.env.MEMORY_CLIENT_CONFIG;
  const savedToken = process.env.MEMORY_DAEMON_TOKEN;
  const savedApp = process.env.MEMORY_APP;
  process.env.MEMORY_QUEUE_DIR = queueDir;
  process.env.MEMORY_CLIENT_CONFIG = join(tmp, "absent-client.json");
  delete process.env.MEMORY_DAEMON_TOKEN;
  delete process.env.MEMORY_APP;
  try {
    const fixture = fakeContext();
    const cleanup = await plugin.setup(fixture.ctx);
    try {
      const errors = captureConsoleError();
      try {
        const dispatched = await dispatchWorker(fixture, {
          directory: "/tmp/worktree-a",
          brief: "do the slice work",
        });
        assert.equal(dispatched.ok, true);
        assert.equal(existsSync(join(queueDir, "capture.jsonl")), false);
        assert.ok(
          errors.lines.some((line) =>
            /dispatch lineage line not filed for .+: this host's environment carries no MEMORY_DAEMON_TOKEN/.test(
              line,
            ),
          ),
          `the degrade names itself: ${JSON.stringify(errors)}`,
        );
      } finally {
        restoreConsoleError(errors.restore);
      }
    } finally {
      await cleanup?.();
    }
  } finally {
    if (savedEnvDir === undefined) delete process.env.MEMORY_QUEUE_DIR;
    else process.env.MEMORY_QUEUE_DIR = savedEnvDir;
    if (savedConfig === undefined) delete process.env.MEMORY_CLIENT_CONFIG;
    else process.env.MEMORY_CLIENT_CONFIG = savedConfig;
    if (savedToken === undefined) delete process.env.MEMORY_DAEMON_TOKEN;
    else process.env.MEMORY_DAEMON_TOKEN = savedToken;
    if (savedApp === undefined) delete process.env.MEMORY_APP;
    else process.env.MEMORY_APP = savedApp;
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("a client.json that parses to null degrades to env-only with a named log", async () => {
  // The literal null is valid JSON: the guard routes it to env-only the
  // way the client's own config reader does, and the named log says the
  // file was ignored — instead of the TypeError the unguarded read threw
  // after the worker session stood.
  const tmp = mkdtempSync(join(tmpdir(), "director-lineage-"));
  const queueDir = join(tmp, "queue");
  const configPath = join(tmp, "client.json");
  writeFileSync(configPath, "null");
  const savedEnv = {
    MEMORY_QUEUE_DIR: process.env.MEMORY_QUEUE_DIR,
    MEMORY_DAEMON_TOKEN: process.env.MEMORY_DAEMON_TOKEN,
    MEMORY_CLIENT_CONFIG: process.env.MEMORY_CLIENT_CONFIG,
    MEMORY_APP: process.env.MEMORY_APP,
  };
  process.env.MEMORY_QUEUE_DIR = queueDir;
  process.env.MEMORY_DAEMON_TOKEN = "null-config-token";
  process.env.MEMORY_CLIENT_CONFIG = configPath;
  delete process.env.MEMORY_APP;
  try {
    const fixture = fakeContext();
    const cleanup = await plugin.setup(fixture.ctx);
    try {
      const errors = captureConsoleError();
      try {
        const dispatched = await dispatchWorker(fixture, {
          directory: "/tmp/worktree-a",
          brief: "do the slice work",
        });
        assert.equal(dispatched.ok, true);
        const line = JSON.parse(
          readFileSync(join(queueDir, "capture.jsonl"), "utf8"),
        );
        assert.equal(line.kind, "session");
        assert.equal(line.app, "opencode");
        assert.ok(
          errors.lines.some((entry) =>
            new RegExp(
              "client.json at " +
                configPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") +
                " parses to null, not an object",
            ).test(entry),
          ),
          `the unusable config names itself: ${JSON.stringify(errors.lines)}`,
        );
      } finally {
        restoreConsoleError(errors.restore);
      }
    } finally {
      await cleanup?.();
    }
  } finally {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("a turn end stores the report and wakes the director; report_read returns the body once, only to its director", async () => {
  const fixture = fakeContext();
  const cleanup = await plugin.setup(fixture.ctx);
  try {
    const dispatched = await dispatchWorker(fixture, {
      directory: "/tmp/worktree-a",
      brief: "do the slice work",
    });
    const worker = dispatched.sessionID;

    await fixture.emit("session.text.ended", {
      sessionID: worker,
      text: "The slice landed.\n\nSTATUS: done",
    });
    await fixture.emit("session.text.ended", {
      sessionID: worker,
      text: "One open question: none. BLOCKED: no",
    });
    await fixture.emit("session.execution.succeeded", { sessionID: worker });

    await waitFor(() => fixture.mails.length === 1);
    const notice = fixture.mails[0];
    assert.equal(notice.sessionID, "ses-director");
    // The "◈ Notice" row's description and metadata.source; the notice
    // rides plain text, not the <system-reminder> wrapper the deployed
    // provider reads as an empty note and replaces with ".".
    assert.equal(
      notice.description,
      "Director module: worker report ready to read",
    );
    assert.deepEqual(notice.metadata, { source: "director" });
    assert.ok(!notice.text.startsWith("<system-reminder>"));
    // Fixed text: the worker session and the count, never worker text.
    assert.ok(notice.text.includes(`session ${worker}`));
    assert.ok(notice.text.includes("1 report unread"));
    assert.ok(notice.text.includes("report_read"));
    assert.ok(!notice.text.includes("The slice landed"));
    assert.ok(!notice.text.includes("STATUS: done"));
    assert.ok(!notice.text.includes("BLOCKED: no"));
    // Exactly one stored row behind it, addressed to the stamp.
    assert.equal(storedRows(fixture).length, 1);
    assert.equal(storedRows(fixture)[0].row.to, "ses-director");
    assert.equal(storedRows(fixture)[0].row.worker, worker);
    assert.equal(storedRows(fixture)[0].row.read, false);

    // The pull: the worker's own surfaces ride verbatim, as a tool result.
    const first = await readReports(fixture, "ses-director");
    assert.equal(first.returned, 1);
    assert.equal(first.unreadRemaining, 0);
    const report = first.reports[0];
    assert.equal(report.worker, worker);
    assert.equal(report.kind, "report");
    assert.ok(report.body.includes("The slice landed."));
    assert.ok(report.body.includes("STATUS: done"));
    assert.ok(report.body.includes("BLOCKED: no"));

    // Reading marks it read: a second pull returns nothing, and no other
    // director can pull this one's mail.
    const second = await readReports(fixture, "ses-director");
    assert.equal(second.returned, 0);
    const other = await readReports(fixture, "ses-other-director");
    assert.equal(other.returned, 0);
    assert.equal(storedRows(fixture)[0].row.read, true);

    // A duplicate terminal for the same turn re-stores and re-wakes
    // nothing.
    await fixture.emit("session.execution.succeeded", { sessionID: worker });
    await settleOnce();
    assert.equal(fixture.mails.length, 1);
    assert.equal(storedRows(fixture).length, 1);

    // A new turn stores again and wakes again — and having read the first
    // report, the notice counts only what is unread now.
    await fixture.emit("session.execution.started", { sessionID: worker });
    await fixture.emit("session.text.ended", {
      sessionID: worker,
      text: "second turn",
    });
    await fixture.emit("session.execution.succeeded", { sessionID: worker });
    await waitFor(() => fixture.mails.length === 2);
    assert.ok(fixture.mails[1].text.includes("1 report unread"));
    const third = await readReports(fixture, "ses-director");
    assert.equal(third.reports[0].body.includes("second turn"), true);
    assert.ok(!third.reports[0].body.includes("The slice landed"));
  } finally {
    await cleanup?.();
  }
});

test("a turn report delivered twice under the same key enqueues exactly one message", async () => {
  const fixture = fakeContext();
  const cleanup = await plugin.setup(fixture.ctx);
  try {
    const dispatched = await dispatchWorker(fixture, {
      directory: "/tmp/worktree-a",
      brief: "do the slice work",
    });
    const worker = dispatched.sessionID;

    await fixture.emit("session.text.ended", {
      sessionID: worker,
      text: "the slice landed",
    });
    const terminal = await fixture.emit("session.execution.succeeded", {
      sessionID: worker,
    });
    await waitFor(() => fixture.mails.length === 1);
    // The claim is held before the same event arrives again, so the skip
    // is not a race the test wins by luck.
    assert.ok(claimsHeld().has(`${worker}:${terminal}`));

    // The same terminal event seen again, with a turn marker and text
    // ahead of it, delivers nothing the coordinator does not already hold.
    await fixture.emit("session.execution.started", { sessionID: worker });
    await fixture.emit("session.text.ended", {
      sessionID: worker,
      text: "the slice landed",
    });
    await fixture.emit(
      "session.execution.succeeded",
      { sessionID: worker },
      terminal,
    );
    await settleOnce();
    assert.equal(fixture.mails.length, 1);
  } finally {
    await cleanup?.();
  }
});

test("a different turn end is not swallowed: another worker's, and the same worker's next turn", async () => {
  const fixture = fakeContext();
  const cleanup = await plugin.setup(fixture.ctx);
  try {
    const dispatched = await dispatchWorker(fixture, {
      directory: "/tmp/worktree-a",
      brief: "do the slice work",
    });
    const worker = dispatched.sessionID;

    await fixture.emit("session.text.ended", {
      sessionID: worker,
      text: "first report",
    });
    const terminal = await fixture.emit("session.execution.succeeded", {
      sessionID: worker,
    });
    await waitFor(() => fixture.mails.length === 1);
    assert.ok(claimsHeld().has(`${worker}:${terminal}`));

    // The key is the worker session plus the terminal event's id: a second
    // worker's turn end delivers its own report.
    const next = await dispatchWorker(fixture, {
      directory: "/tmp/worktree-a",
      brief: "do the slice work again",
    });
    await fixture.emit("session.text.ended", {
      sessionID: next.sessionID,
      text: "a different worker's report",
    });
    await fixture.emit("session.execution.succeeded", {
      sessionID: next.sessionID,
    });
    await waitFor(() => fixture.mails.length === 2);

    // And the first worker's next turn is not swallowed by its earlier
    // report either.
    await fixture.emit("session.execution.started", { sessionID: worker });
    await fixture.emit("session.text.ended", {
      sessionID: worker,
      text: "second report",
    });
    await fixture.emit("session.execution.succeeded", { sessionID: worker });
    await waitFor(() => fixture.mails.length === 3);
    // Three unread reports, coalesced into the last notice's count.
    assert.ok(fixture.mails[2].text.includes("3 reports unread"));
    assert.ok(!fixture.mails[2].text.includes("second report"));
    // The pull returns them oldest first, each body intact.
    const pulled = await readReports(fixture, "ses-director");
    assert.equal(pulled.returned, 3);
    assert.ok(pulled.reports[0].body.includes("first report"));
    assert.ok(pulled.reports[1].body.includes("a different worker's report"));
    assert.ok(pulled.reports[2].body.includes("second report"));
  } finally {
    await cleanup?.();
  }
});

test("a claimed terminal event stays claimed for a fresh activation in the same process", async () => {
  // One host, two activations: the shape of an old and a new activation
  // overlapping a location reload.
  const host = fakeHost();
  const first = fakeContext([], { host });
  const firstCleanup = await plugin.setup(first.ctx);
  let worker = "";
  let terminal = "";
  try {
    const dispatched = await dispatchWorker(first, {
      directory: "/tmp/worktree-a",
      brief: "do the slice work",
    });
    worker = dispatched.sessionID;
    await first.emit("session.text.ended", {
      sessionID: worker,
      text: "the slice landed",
    });
    terminal = await first.emit("session.execution.succeeded", {
      sessionID: worker,
    });
    await waitFor(() => first.mails.length === 1);
  } finally {
    await firstCleanup?.();
  }

  // A fresh activation that reaches the same terminal event later: the
  // key was claimed, so it neither stores nor wakes.
  const reloaded = fakeContext([], { host });
  const reloadedCleanup = await plugin.setup(reloaded.ctx);
  try {
    await reloaded.emit(
      "session.execution.succeeded",
      { sessionID: worker },
      terminal,
    );
    await settleOnce();
    assert.equal(host.mails.length, 1);
    assert.equal(storedRows(host).length, 1);
  } finally {
    await reloadedCleanup?.();
  }
});

test("a settled turn's terminal replayed to a fresh activation enqueues nothing", async () => {
  // One host, two activations across a restart: the fresh claim set
  // cannot see the first delivery, the stored report row can.
  const host = fakeHost();
  const before = fakeContext([], { host });
  const beforeCleanup = await plugin.setup(before.ctx);
  let worker = "";
  let terminal = "";
  try {
    const dispatched = await dispatchWorker(before, {
      directory: "/tmp/worktree-a",
      brief: "do the slice work",
    });
    worker = dispatched.sessionID;
    await before.emit("session.text.ended", {
      sessionID: worker,
      text: "the slice landed",
    });
    terminal = await before.emit("session.execution.succeeded", {
      sessionID: worker,
    });
    await waitFor(() => host.mails.length === 1);
  } finally {
    await beforeCleanup?.();
  }

  // The report is read between the activations, so the replay must not
  // only stay silent but leave the read row untouched.
  const reader = fakeContext([], { host });
  const readerCleanup = await plugin.setup(reader.ctx);
  try {
    await readReports(reader, "ses-director");
  } finally {
    await readerCleanup?.();
  }
  const rowsBefore = storedRows(host);

  // The restart lost the process's claim set: what the durable row knows,
  // the claims no longer do.
  claimsHeld().delete(`${worker}:${terminal}`);

  const after = fakeContext([], { host });
  const afterCleanup = await plugin.setup(after.ctx);
  try {
    // The same turn replayed — started, the text block, the same terminal
    // event id. A claim set that survived the restart would have dropped
    // this; the fresh one cannot, and the durable row does.
    await host.emit("session.execution.started", { sessionID: worker });
    await host.emit("session.text.ended", {
      sessionID: worker,
      text: "the slice landed",
    });
    await host.emit(
      "session.execution.succeeded",
      { sessionID: worker },
      terminal,
    );
    await settleOnce();
    await settleOnce();
    assert.equal(host.mails.length, 1);
    assert.deepEqual(storedRows(host), rowsBefore);
    assert.ok(claimsHeld().has(`${worker}:${terminal}`));

    // A genuinely new turn still delivers: the dedupe is per terminal
    // event, never a blanket silence on the worker.
    await host.emit("session.execution.started", { sessionID: worker });
    await host.emit("session.text.ended", {
      sessionID: worker,
      text: "second turn",
    });
    await host.emit("session.execution.succeeded", { sessionID: worker });
    await waitFor(() => host.mails.length === 2);
    const pulled = await readReports(after, "ses-director");
    assert.equal(pulled.returned, 1);
    assert.ok(pulled.reports[0].body.includes("second turn"));
  } finally {
    await afterCleanup?.();
  }
});

test("a delivered-row read that fails does not hold the report: the delivery proceeds", async () => {
  // The durable dedupe reads the row before delivering; a read that
  // cannot answer must not turn into a lost report. The failure is said,
  // the turn delivers, and the store below commits the row it can.
  const host = fakeHost();
  const fixture = fakeContext([], { host });
  const realGet = fixture.ctx.storage.get.bind(fixture.ctx.storage);
  fixture.ctx.storage.get = async (key: string) => {
    if (key.startsWith("report/")) throw new Error("kv read failed");
    return realGet(key);
  };
  await captureErrorLogs(async () => {
    const cleanup = await plugin.setup(fixture.ctx);
    try {
      const dispatched = await dispatchWorker(fixture, {
        directory: "/tmp/worktree-a",
        brief: "do the slice work",
      });
      await fixture.emit("session.text.ended", {
        sessionID: dispatched.sessionID,
        text: "the slice landed",
      });
      await fixture.emit("session.execution.succeeded", {
        sessionID: dispatched.sessionID,
      });
      await waitFor(() => fixture.mails.length === 1);
      assert.equal(storedRows(host).length, 1);
      const pulled = await readReports(fixture, "ses-director");
      assert.ok(pulled.reports[0].body.includes("the slice landed"));
    } finally {
      await cleanup?.();
    }
  });
});

test("delivery claims are pruned after a day", async () => {
  const day = 24 * 60 * 60 * 1000;
  const realNow = Date.now;
  const fixture = fakeContext();
  const cleanup = await plugin.setup(fixture.ctx);
  try {
    const dispatched = await dispatchWorker(fixture, {
      directory: "/tmp/worktree-a",
      brief: "do the slice work",
    });
    const worker = dispatched.sessionID;
    const first = await fixture.emit("session.execution.succeeded", {
      sessionID: worker,
    });
    await waitFor(() => fixture.mails.length === 1);
    assert.ok(claimsHeld().has(`${worker}:${first}`));

    // A day later, the next claim folds the old one away.
    const later = realNow() + day + 1;
    Date.now = () => later;
    await fixture.emit("session.execution.started", { sessionID: worker });
    const second = await fixture.emit("session.execution.succeeded", {
      sessionID: worker,
    });
    await waitFor(() => fixture.mails.length === 2);
    assert.equal(claimsHeld().has(`${worker}:${first}`), false);
    assert.equal(claimsHeld().has(`${worker}:${second}`), true);
  } finally {
    Date.now = realNow;
    await cleanup?.();
  }
});

// One worker turn per terminal kind; the interrupted turn carries no

test("three activations on one event stream deliver each terminal event exactly once", async () => {
  const host = fakeHost();
  const { fixtures, cleanup } = await activations(host, [
    "/loc/director",
    "/tmp/worktree-a",
    "/loc/other",
  ]);
  try {
    // The director's activation dispatches into another location, and the
    // created event reaches every activation, as it would on a host that
    // does not route events by location.
    const dispatched = await dispatchWorker(fixtures[0], {
      directory: "/tmp/worktree-a",
      brief: "do the slice work",
    });
    const worker = dispatched.sessionID;
    await host.emit("session.created", {
      sessionID: worker,
      title: "do the slice work",
      metadata: host.sessions.get(worker)!.metadata,
      location: { directory: "/tmp/worktree-a" },
    });
    await runEachTerminal(host, worker);
  } finally {
    await cleanup();
  }
});

test("activations sharing one location claim each terminal event once", async () => {
  const host = fakeHost();
  // Three activations for the worker's own location: the shape a plugin
  // reload that leaves an old activation running would produce.
  const { fixtures, cleanup } = await activations(host, [
    "/tmp/worktree-a",
    "/tmp/worktree-a",
    "/tmp/worktree-a",
  ]);
  try {
    const dispatched = await dispatchWorker(fixtures[0], {
      directory: "/tmp/worktree-a",
      brief: "do the slice work",
    });
    const worker = dispatched.sessionID;
    await host.emit("session.created", {
      sessionID: worker,
      title: "do the slice work",
      metadata: host.sessions.get(worker)!.metadata,
      location: { directory: "/tmp/worktree-a" },
    });
    await runEachTerminal(host, worker);
  } finally {
    await cleanup();
  }
});

test("the worker's own location delivers after the dispatching director's activation is gone", async () => {
  const host = fakeHost();
  const director = fakeContext([], { host, directory: "/loc/director" });
  const directorCleanup = await plugin.setup(director.ctx);
  const dispatched = await dispatchWorker(director, {
    directory: "/tmp/worktree-a",
    brief: "do the slice work",
  });
  // The director's location is evicted (or its plugins reload) before the
  // worker's turn ends; the worker's location activation starts after it.
  await directorCleanup?.();
  const workerFixture = fakeContext([], {
    host,
    directory: "/tmp/worktree-a",
  });
  const workerCleanup = await plugin.setup(workerFixture.ctx);
  try {
    await host.emit("session.text.ended", {
      sessionID: dispatched.sessionID,
      assistantMessageID: "msg-evicted",
      text: "landed while the director's location slept",
    });
    await host.emit("session.execution.succeeded", {
      sessionID: dispatched.sessionID,
    });
    await waitFor(() => host.mails.length === 1);
    assert.equal(host.mails[0].sessionID, "ses-director");
    // The late activation still pulls the full buffered text back.
    const pulled = await readReports(workerFixture, "ses-director");
    assert.ok(
      pulled.reports[0].body.includes(
        "landed while the director's location slept",
      ),
    );
  } finally {
    await workerCleanup?.();
  }
});
