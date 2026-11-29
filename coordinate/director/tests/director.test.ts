// The director suite's the director tool family: registration, the permission re-assert, dispatch, steering, and the first mails.
import assert from "node:assert/strict";
import test from "node:test";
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

// The config floor the real deployment ships: the write-half actions and
// question, each a wildcard-resource deny (the flake's opencodeConfig
// permission map).
const CONFIG_FLOOR: Array<{
  action: string;
  resource: string;
  effect: string;
}> = [
  { action: "director_dispatch", resource: "*", effect: "deny" },
  { action: "director_steer", resource: "*", effect: "deny" },
  { action: "manifest_write", resource: "*", effect: "deny" },
  { action: "manifest_drop", resource: "*", effect: "deny" },
  { action: "worktree_add", resource: "*", effect: "deny" },
  { action: "worktree_remove", resource: "*", effect: "deny" },
  { action: "question", resource: "*", effect: "deny" },
];

test("the permission re-assert lands the director's allows after the config floor's denies on every rebuild", async () => {
  const fixture = fakeContext();
  const cleanup = await plugin.setup(fixture.ctx);
  try {
    // The config agent plugin registers after every external plugin, so
    // its appends replay after the module's boot transform
    // (packages/core/src/plugin/internal.ts puts it in the post-internal
    // list). The floor's denies are therefore the last word before the
    // re-assert, exactly the shipped defect.
    fixture.agentTransforms.push((editor) =>
      editor.update("director", (agent) =>
        agent.permissions.push(...structuredClone(CONFIG_FLOOR)),
      ),
    );
    await fixture.replayAgents();
    assert.equal(
      fixture.lastRule("director", "director_dispatch")?.effect,
      "deny",
    );
    // The first prompt of the server's life fires the hook; the late
    // transform registers inside it, replaying after the config transform.
    await fixture.fireHook("prompt", {
      sessionID: "ses-first",
      messageID: "msg-1",
    });
    await fixture.replayAgents();
    for (const action of [
      "director_dispatch",
      "director_steer",
      "manifest_write",
      "manifest_drop",
      "worktree_add",
      "worktree_remove",
    ]) {
      assert.equal(
        fixture.lastRule("director", action)?.effect,
        "allow",
        action,
      );
    }
    // The floor's other denies stay last where the definition doesn't
    // have an entry.
    assert.equal(fixture.lastRule("director", "question")?.effect, "deny");
    // And a rebuild without the hook's session changes nothing: the late
    // transform is registered, not a one-time edit.
    await fixture.replayAgents();
    assert.equal(
      fixture.lastRule("director", "director_dispatch")?.effect,
      "allow",
    );
  } finally {
    await cleanup?.();
  }
});

test("the re-assert registers one late transform, on the first prompt only, and its hook disposes with teardown", async () => {
  const fixture = fakeContext();
  const cleanup = await plugin.setup(fixture.ctx);
  const before = fixture.agentTransforms.length;
  await fixture.fireHook("prompt", { sessionID: "ses-a", messageID: "msg-1" });
  const afterFirst = fixture.agentTransforms.length;
  assert.equal(afterFirst, before + 1);
  await fixture.fireHook("prompt", { sessionID: "ses-b", messageID: "msg-2" });
  await fixture.fireHook("prompt", { sessionID: "ses-c", messageID: "msg-3" });
  assert.equal(fixture.agentTransforms.length, afterFirst);
  await cleanup?.();
  assert.deepEqual(
    fixture.hookDisposals,
    ["prompt", "context"],
    "the re-assert prompt hook and the delegation reminder's context hook both dispose with teardown",
  );
});

test("a prompt firing while a first re-assert is still in flight registers exactly one late transform", async () => {
  const fixture = fakeContext();
  const cleanup = await plugin.setup(fixture.ctx);
  try {
    // The agent transform yields before completing, so the second hook
    // fire genuinely interleaves with the first's awaited transform
    // instead of queueing behind a completed registration.
    const realTransform = fixture.ctx.agent.transform;
    fixture.ctx.agent.transform = async (fn: unknown) => {
      await settleOnce();
      return realTransform(fn);
    };
    const before = fixture.agentTransforms.length;
    // Both hook fires are in flight before either is awaited: the second
    // starts while the first's transform is still running.
    const first = fixture.fireHook("prompt", {
      sessionID: "ses-a",
      messageID: "msg-1",
    });
    const second = fixture.fireHook("prompt", {
      sessionID: "ses-b",
      messageID: "msg-2",
    });
    await Promise.all([first, second]);
    // The flag flips synchronously before the awaited transform, so the
    // concurrent fire sees it set and registers nothing. The pre-fix
    // ordering — flag set after the transform — lets both fires pass the
    // check and register two late transforms, failing this assertion.
    assert.equal(fixture.agentTransforms.length, before + 1);
  } finally {
    await cleanup?.();
  }
});

test("a failed re-assert retries on the next prompt: one late transform lands after the failure", async () => {
  await captureErrorLogs(async (logs) => {
    const fixture = fakeContext();
    const cleanup = await plugin.setup(fixture.ctx);
    try {
      // The agent domain throws on the hook's first fire and works after.
      const realTransform = fixture.ctx.agent.transform;
      let calls = 0;
      fixture.ctx.agent.transform = async (fn: unknown) => {
        calls += 1;
        if (calls === 1) throw new Error("transform refused");
        return realTransform(fn);
      };
      const before = fixture.agentTransforms.length;
      await fixture.fireHook("prompt", {
        sessionID: "ses-a",
        messageID: "msg-1",
      });
      assert.equal(fixture.agentTransforms.length, before);
      assert.equal(
        logs.filter((line) => line.includes("permission re-assert failed"))
          .length,
        1,
      );
      // The next prompt retries: the transform registers, exactly once,
      // and later prompts push nothing further.
      await fixture.fireHook("prompt", {
        sessionID: "ses-a",
        messageID: "msg-2",
      });
      assert.equal(fixture.agentTransforms.length, before + 1);
      await fixture.fireHook("prompt", {
        sessionID: "ses-a",
        messageID: "msg-3",
      });
      assert.equal(fixture.agentTransforms.length, before + 1);
    } finally {
      await cleanup?.();
    }
  });
});

test("a host without a prompt hook logs the error and skips the re-assert: no late transform, and the strip stands", async () => {
  await captureErrorLogs(async (logs) => {
    const fixture = fakeContext();
    delete (fixture.ctx.session as Record<string, unknown>).hook;
    const cleanup = await plugin.setup(fixture.ctx);
    try {
      fixture.agentTransforms.push((editor) =>
        editor.update("director", (agent) =>
          agent.permissions.push(...structuredClone(CONFIG_FLOOR)),
        ),
      );
      await fixture.replayAgents();
      await fixture.fireHook("prompt", {
        sessionID: "ses-first",
        messageID: "msg-1",
      });
      await fixture.replayAgents();
      assert.equal(fixture.hooks.length, 0);
      assert.equal(
        fixture.lastRule("director", "director_dispatch")?.effect,
        "deny",
      );
      assert.ok(
        logs.some((line) =>
          line.includes("[director] permission re-assert unavailable"),
        ),
      );
    } finally {
      await cleanup?.();
    }
  });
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
      brief: "prj-3xx slice\n\nrest of the brief",
    });
    assert.equal(fixture.created[0].agent, "build");
    assert.equal(fixture.created[0].title, "prj-3xx slice");
  } finally {
    await cleanup?.();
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
