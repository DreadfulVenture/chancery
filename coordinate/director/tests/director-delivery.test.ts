// The director suite's the delivery discipline: claims across activations, report_read budgets, mark-read, the prune.
import assert from "node:assert/strict";
import test from "node:test";
import plugin from "../director.ts";
import {
  claimsHeld,
  dispatchWorker,
  fakeContext,
  fakeHost,
  readReports,
  settleOnce,
  storedRows,
  waitFor,
} from "./fakes.ts";

test("a turn's start clears text left over from a turn that never mailed", async () => {
  const fixture = fakeContext();
  const cleanup = await plugin.setup(fixture.ctx);
  try {
    const dispatched = await dispatchWorker(fixture, {
      directory: "/tmp/worktree-a",
      brief: "do the slice work",
    });
    const worker = dispatched.sessionID;
    await fixture.emit("session.execution.started", { sessionID: worker });
    await fixture.emit("session.text.ended", {
      sessionID: worker,
      text: "stale text from a turn whose terminal never arrived",
    });
    await fixture.emit("session.execution.started", { sessionID: worker });
    await fixture.emit("session.text.ended", {
      sessionID: worker,
      text: "this turn's text",
    });
    await fixture.emit("session.execution.succeeded", { sessionID: worker });
    await waitFor(() => fixture.mails.length === 1);
    const pulled = await readReports(fixture, "ses-director");
    assert.ok(pulled.reports[0].body.includes("this turn's text"));
    assert.ok(!pulled.reports[0].body.includes("stale text"));
  } finally {
    await cleanup?.();
  }
});

test("claims are shared across a re-import of the module, as a plugin reload does", async () => {
  // A cache-busted import evaluates the module again, as the host's loader
  // does on reload; the claims ride globalThis, not module state.
  const { default: reimported } = await import(
    `../director.ts?reimport=${Date.now()}`
  );
  assert.notEqual(reimported, plugin);
  const host = fakeHost();
  const oldFixture = fakeContext([], { host });
  const oldCleanup = await plugin.setup(oldFixture.ctx);
  const newCleanup = await reimported.setup(fakeContext([], { host }).ctx);
  try {
    const dispatched = await dispatchWorker(oldFixture, {
      directory: "/tmp/worktree-a",
      brief: "do the slice work",
    });
    await host.emit("session.execution.started", {
      sessionID: dispatched.sessionID,
    });
    await host.emit("session.execution.succeeded", {
      sessionID: dispatched.sessionID,
    });
    await waitFor(() => host.mails.length >= 1);
    await settleOnce();
    await settleOnce();
    assert.equal(host.mails.length, 1);
  } finally {
    await newCleanup?.();
    await oldCleanup?.();
  }
});

test("overlapping activations holding different buffers send one mail per terminal event", async () => {
  const host = fakeHost();
  const old = fakeContext([], { host });
  const oldCleanup = await plugin.setup(old.ctx);
  let newCleanup: (() => Promise<void> | void) | void = undefined;
  try {
    const dispatched = await dispatchWorker(old, {
      directory: "/tmp/worktree-a",
      brief: "do the slice work",
    });
    const worker = dispatched.sessionID;
    await host.emit("session.execution.started", { sessionID: worker });
    await host.emit("session.text.ended", {
      sessionID: worker,
      assistantMessageID: "msg-block-1",
      text: "first block",
    });
    // A location reload starts the new activation mid-turn while the old
    // one is still subscribed: their buffers (and the message ids in them)
    // differ for this turn.
    newCleanup = await plugin.setup(fakeContext([], { host }).ctx);
    await host.emit("session.text.ended", {
      sessionID: worker,
      assistantMessageID: "msg-block-2",
      text: "second block",
    });
    await host.emit("session.execution.succeeded", { sessionID: worker });
    await waitFor(() => host.mails.length >= 1);
    await settleOnce();
    await settleOnce();
    assert.equal(host.mails.length, 1);
  } finally {
    await newCleanup?.();
    await oldCleanup?.();
  }
});

test("a failed wake keeps the report stored and claim-safe; the next notice coalesces it", async () => {
  const originalError = console.error;
  console.error = () => {};
  const host = fakeHost();
  const failing = fakeContext([], { host });
  failing.ctx.session.synthetic = async () => {
    throw new Error("inbox unavailable");
  };
  const failingCleanup = await plugin.setup(failing.ctx);
  let worker = "";
  let terminal = "";
  try {
    const dispatched = await dispatchWorker(failing, {
      directory: "/tmp/worktree-a",
      brief: "do the slice work",
    });
    worker = dispatched.sessionID;
    await host.emit("session.execution.started", { sessionID: worker });
    await host.emit("session.text.ended", { sessionID: worker, text: "done" });
    terminal = await host.emit("session.execution.succeeded", {
      sessionID: worker,
    });
    await settleOnce();
    await settleOnce();
    // The notice never went out, but the report is stored and its claim
    // is held: a sibling activation re-noticing the same terminal event
    // would overwrite the row with its own buffer's text.
    assert.equal(host.mails.length, 0);
    assert.equal(storedRows(host).length, 1);
    assert.ok(claimsHeld().has(`${worker}:${terminal}`));
  } finally {
    await failingCleanup?.();
    console.error = originalError;
  }

  // The next terminal event's notice counts the stranded report too —
  // that coalesced wake is the recovery path.
  const healthy = fakeContext([], { host });
  const healthyCleanup = await plugin.setup(healthy.ctx);
  try {
    await host.emit("session.execution.started", { sessionID: worker });
    await host.emit("session.text.ended", {
      sessionID: worker,
      text: "next turn",
    });
    await host.emit("session.execution.succeeded", { sessionID: worker });
    await waitFor(() => host.mails.length === 1);
    assert.ok(host.mails[0].text.includes("2 reports unread"));
    const pulled = await readReports(healthy, "ses-director");
    assert.equal(pulled.returned, 2);
    assert.ok(pulled.reports[0].body.includes("done"));
    assert.ok(pulled.reports[1].body.includes("next turn"));
  } finally {
    await healthyCleanup?.();
  }
});

test("a failed store is no claim: nothing is stored, nobody is woken, and a sibling activation can try", async () => {
  const originalError = console.error;
  console.error = () => {};
  const host = fakeHost();
  const broken = fakeContext([], { host });
  broken.ctx.storage.set = async () => {
    throw new Error("kv unavailable");
  };
  const brokenCleanup = await plugin.setup(broken.ctx);
  let worker = "";
  let terminal = "";
  try {
    const dispatched = await dispatchWorker(broken, {
      directory: "/tmp/worktree-a",
      brief: "do the slice work",
    });
    worker = dispatched.sessionID;
    await host.emit("session.execution.started", { sessionID: worker });
    await host.emit("session.text.ended", { sessionID: worker, text: "done" });
    terminal = await host.emit("session.execution.succeeded", {
      sessionID: worker,
    });
    await settleOnce();
    await settleOnce();
    assert.equal(host.mails.length, 0);
    assert.equal(storedRows(host).length, 0);
    // No row was stored, so the claim is given back.
    assert.equal(claimsHeld().has(`${worker}:${terminal}`), false);
  } finally {
    await brokenCleanup?.();
    console.error = originalError;
  }

  // A healthy activation over the same stream delivers the whole flow.
  const healthy = fakeContext([], { host });
  const healthyCleanup = await plugin.setup(healthy.ctx);
  try {
    await host.emit("session.execution.started", { sessionID: worker });
    await host.emit("session.text.ended", { sessionID: worker, text: "done" });
    await host.emit(
      "session.execution.succeeded",
      { sessionID: worker },
      terminal,
    );
    await waitFor(() => host.mails.length === 1);
    assert.equal(storedRows(host).length, 1);
    const pulled = await readReports(healthy, "ses-director");
    assert.equal(pulled.returned, 1);
    assert.ok(pulled.reports[0].body.includes("done"));
  } finally {
    await healthyCleanup?.();
  }
});

test("report_read pages by limit and character budget, oldest first", async () => {
  const fixture = fakeContext();
  const cleanup = await plugin.setup(fixture.ctx);
  try {
    const workers: string[] = [];
    for (const text of ["report one", "report two", "report three"]) {
      const dispatched = await dispatchWorker(fixture, {
        directory: "/tmp/worktree-a",
        brief: "do the slice work",
      });
      workers.push(dispatched.sessionID);
      await fixture.emit("session.execution.started", {
        sessionID: dispatched.sessionID,
      });
      await fixture.emit("session.text.ended", {
        sessionID: dispatched.sessionID,
        text,
      });
      await fixture.emit("session.execution.succeeded", {
        sessionID: dispatched.sessionID,
      });
      await waitFor(() => fixture.mails.length === workers.length);
    }

    // The limit caps the page; the rest stay unread and counted.
    const first = await readReports(fixture, "ses-director", { limit: 2 });
    assert.equal(first.returned, 2);
    assert.equal(first.unreadRemaining, 1);
    assert.ok(first.reports[0].body.includes("report one"));
    assert.ok(first.reports[1].body.includes("report two"));
    assert.equal(first.note, "more reports are unread; call report_read again");

    // The character budget stops after what fits; the first unread report
    // is always taken, so a page below one body still makes progress.
    const second = await readReports(fixture, "ses-director", {
      maxChars: 400,
    });
    assert.equal(second.returned, 1);
    assert.equal(second.unreadRemaining, 0);
    assert.ok(second.reports[0].body.includes("report three"));

    // Defaults when no budgets are passed: five reports at most.
    for (let i = 0; i < 6; i += 1) {
      const dispatched = await dispatchWorker(fixture, {
        directory: "/tmp/worktree-a",
        brief: `slice ${i}`,
      });
      await fixture.emit("session.execution.succeeded", {
        sessionID: dispatched.sessionID,
      });
      await waitFor(() => fixture.mails.length === workers.length + i + 1);
    }
    const defaulted = await readReports(fixture, "ses-director");
    assert.equal(defaulted.returned, 5);
    assert.equal(defaulted.unreadRemaining, 1);
  } finally {
    await cleanup?.();
  }
});

test("stored reports survive a reload: a fresh activation over the same kv pulls what an earlier one filed", async () => {
  const host = fakeHost();
  const before = fakeContext([], { host });
  const beforeCleanup = await plugin.setup(before.ctx);
  let worker = "";
  try {
    const dispatched = await dispatchWorker(before, {
      directory: "/tmp/worktree-a",
      brief: "do the slice work",
    });
    worker = dispatched.sessionID;
    await host.emit("session.text.ended", {
      sessionID: worker,
      text: "filed before the reload",
    });
    await host.emit("session.execution.succeeded", { sessionID: worker });
    await waitFor(() => host.mails.length === 1);
    // The row sits unread in the kv table.
    assert.equal(storedRows(host).length, 1);
    assert.equal(storedRows(host)[0].row.read, false);
  } finally {
    await beforeCleanup?.();
  }

  // A plugin reload (or a host restart) makes a new activation over the
  // same kv table; the reports are its inbox, not its process state.
  const after = fakeContext([], { host });
  const afterCleanup = await plugin.setup(after.ctx);
  try {
    const pulled = await readReports(after, "ses-director");
    assert.equal(pulled.returned, 1);
    assert.ok(pulled.reports[0].body.includes("filed before the reload"));
    assert.equal(pulled.reports[0].worker, worker);
  } finally {
    await afterCleanup?.();
  }
});

test("worker_status counts unread reports, from the worker and in total", async () => {
  const fixture = fakeContext();
  const cleanup = await plugin.setup(fixture.ctx);
  try {
    const first = await dispatchWorker(fixture, {
      directory: "/tmp/worktree-a",
      brief: "do the slice work",
    });
    const second = await dispatchWorker(fixture, {
      directory: "/tmp/worktree-a",
      brief: "do the other slice",
    });
    for (const worker of [first.sessionID, second.sessionID]) {
      await fixture.emit("session.execution.succeeded", { sessionID: worker });
      await waitFor(() => fixture.mails.length >= 1);
    }
    await settleOnce();
    const status = fixture.tools.get("director_worker_status")!;
    const row = JSON.parse(
      (
        await status.execute(
          { sessionID: first.sessionID },
          { sessionID: "ses-director" },
        )
      ).content,
    );
    assert.equal(row.unreadReportsFromWorker, 1);
    assert.equal(row.unreadReportsTotal, 2);

    // Pulled mail drains the counts.
    await readReports(fixture, "ses-director");
    const drained = JSON.parse(
      (
        await status.execute(
          { sessionID: first.sessionID },
          { sessionID: "ses-director" },
        )
      ).content,
    );
    assert.equal(drained.unreadReportsFromWorker, 0);
    assert.equal(drained.unreadReportsTotal, 0);
  } finally {
    await cleanup?.();
  }
});

test("a concurrent drain between store and count never reads as zero reports in the notice", async () => {
  const fixture = fakeContext();
  const cleanup = await plugin.setup(fixture.ctx);
  try {
    const dispatched = await dispatchWorker(fixture, {
      directory: "/tmp/worktree-a",
      brief: "do the slice work",
    });
    // The store's prune scan is the first scan of the flow; every scan
    // after it sees an empty store, as a report_read running between the
    // store and the count would.
    let scanCalls = 0;
    const originalScan = fixture.ctx.storage.scan;
    fixture.ctx.storage.scan = async (options: {
      prefix: string;
      after?: string;
      limit?: number;
    }) => {
      scanCalls += 1;
      if (scanCalls >= 2) return { entries: [] };
      return originalScan(options);
    };
    await fixture.emit("session.text.ended", {
      sessionID: dispatched.sessionID,
      text: "the slice landed",
    });
    await fixture.emit("session.execution.succeeded", {
      sessionID: dispatched.sessionID,
    });
    await waitFor(() => fixture.mails.length === 1);
    // The row is stored, so the notice never says zero.
    assert.equal(storedRows(fixture).length, 1);
    assert.ok(fixture.mails[0].text.includes("1 report unread"));
    assert.ok(!fixture.mails[0].text.includes("0 reports unread"));
  } finally {
    await cleanup?.();
  }
});

test("a failed mark-read delivers the bodies and strands nothing", async () => {
  const logs: string[] = [];
  const originalError = console.error;
  const fixture = fakeContext();
  const cleanup = await plugin.setup(fixture.ctx);
  const workers: string[] = [];
  try {
    console.error = (...args: unknown[]) =>
      logs.push(args.map(String).join(" "));
    for (const text of ["report one", "report two"]) {
      const dispatched = await dispatchWorker(fixture, {
        directory: "/tmp/worktree-a",
        brief: "do the slice work",
      });
      workers.push(dispatched.sessionID);
      await fixture.emit("session.execution.started", {
        sessionID: dispatched.sessionID,
      });
      await fixture.emit("session.text.ended", {
        sessionID: dispatched.sessionID,
        text,
      });
      await fixture.emit("session.execution.succeeded", {
        sessionID: dispatched.sessionID,
      });
      await waitFor(() => fixture.mails.length === workers.length);
    }

    // Every mark-read write fails: the page must still come back, and
    // the rows must still read as unread.
    const originalSet = fixture.ctx.storage.set;
    fixture.ctx.storage.set = async (key: string, value: unknown) => {
      if ((value as { read?: boolean })?.read === true)
        throw new Error("kv write refused");
      return originalSet(key, value);
    };
    const failed = await readReports(fixture, "ses-director");
    assert.equal(failed.returned, 2);
    assert.equal(failed.unmarked, 2);
    assert.equal(failed.unreadRemaining, 2);
    assert.ok(failed.reports[0].body.includes("report one"));
    assert.ok(failed.reports[1].body.includes("report two"));
    assert.ok(logs.some((line) => line.includes("mark-read failed")));
    for (const row of storedRows(fixture)) assert.equal(row.row.read, false);

    // With marking healthy again, the same rows come back — they were
    // never stranded as read-but-undelivered.
    fixture.ctx.storage.set = originalSet;
    const retry = await readReports(fixture, "ses-director");
    assert.equal(retry.returned, 2);
    assert.equal(retry.unreadRemaining, 0);
    assert.ok(retry.reports[0].body.includes("report one"));
  } finally {
    console.error = originalError;
    await cleanup?.();
  }
});

test("the report scan's page cap surfaces as a truncation signal in report_read", async () => {
  const fixture = fakeContext();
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
    // A scan that always claims a cursor keeps the walk at its page cap:
    // one real page, then empty pages that never run out of cursor.
    let scanCalls = 0;
    const originalScan = fixture.ctx.storage.scan;
    fixture.ctx.storage.scan = async (options: {
      prefix: string;
      after?: string;
      limit?: number;
    }) => {
      scanCalls += 1;
      if (scanCalls === 1) {
        const page = await originalScan(options);
        return { entries: page.entries, next: "cursor-never-ends" };
      }
      return { entries: [], next: "cursor-never-ends" };
    };
    const page = await readReports(fixture, "ses-director");
    assert.equal(page.truncated, true);
    assert.match(page.note, /page cap/);
    assert.equal(page.returned, 1);
    assert.equal(page.unreadRemaining, 0);
  } finally {
    await cleanup?.();
  }
});

test("the read-row prune drops stale read rows (readAt or created), never unread mail, and caps a director's rows", async () => {
  const day = 24 * 60 * 60 * 1000;
  const now = Date.now();
  const fixture = fakeContext();
  const cleanup = await plugin.setup(fixture.ctx);
  try {
    // Seeded rows for ses-director: two stale read rows (one with readAt,
    // one falling back to created), a fresh read row, and two unread rows
    // of different ages.
    const seed = (id: string, extra: Record<string, unknown>) =>
      fixture.ctx.storage.set(`report/ses-director/ses-seeded/${id}`, {
        to: "ses-director",
        worker: "ses-seeded",
        kind: "report",
        title: "seeded",
        directory: "/tmp/worktree-a",
        agent: "build",
        reason: null,
        partial: false,
        text: `seeded ${id}`,
        created: now - 8 * day,
        read: false,
        ...extra,
      });
    await seed("evt-a", { read: true, readAt: now - 8 * day });
    await seed("evt-b", { read: true });
    await seed("evt-c", {
      read: true,
      readAt: now - 1 * day,
      created: now - 1 * day,
    });
    // evt-d is the oldest row in the store: the cap's eviction test.
    await seed("evt-d", {});
    await seed("evt-e", { created: now - 6 * day });
    // Ninety-seven more unread rows round the store past the cap.
    for (let i = 0; i < 97; i += 1) {
      await seed(`evt-bulk-${i}`, { created: now - 5 * day + i });
    }

    // A store for the same director runs the prune.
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

    const keys = storedRows(fixture).map((row) => row.key);
    const has = (id: string) =>
      keys.includes(`report/ses-director/ses-seeded/${id}`);
    // Stale read rows go — via readAt and via the created fallback.
    assert.equal(has("evt-a"), false);
    assert.equal(has("evt-b"), false);
    // Fresh read rows stay.
    assert.equal(has("evt-c"), true);
    // The cap evicts exactly the oldest row, unread included.
    assert.equal(has("evt-d"), false);
    assert.equal(has("evt-e"), true);
    assert.equal(keys.length, 100);
    for (let i = 0; i < 97; i += 1) assert.equal(has(`evt-bulk-${i}`), true);
    // The row that triggered the prune is kept — it is the newest.
    assert.ok(
      keys.some((key) =>
        key.startsWith(`report/ses-director/${dispatched.sessionID}/`),
      ),
      "the newest row survives the cap",
    );
  } finally {
    await cleanup?.();
  }
});

// PRJ-342: the read-only discovery tool. The fake's list rows are the
// Session.Info shape the host serves to both session.list and session.get,
// so what the tool reads here is what a live host hands it.

// DV-806: the gate follows the wake target. The host (v2.4.1) admits a
// synthetic into an archived session without a guard, so the notice
// reads the director's archive state first — an archived director
// receives the stored report and no wake, and a re-opened lane wakes on
// the next turn end.
test("an archived director keeps the report and gets no wake", async () => {
  const fixture = fakeContext();
  const cleanup = await plugin.setup(fixture.ctx);
  try {
    const dispatched = await dispatchWorker(fixture, {
      directory: "/tmp/worktree-a",
      brief: "do the slice work",
    });
    const worker = dispatched.sessionID;
    // The director row goes archived before the turn ends.
    fixture.sessions.set("ses-director", {
      id: "ses-director",
      title: "fired lane",
      time: { created: 1, updated: 2, archived: 1750000000000 },
    });
    await fixture.emit("session.execution.started", { sessionID: worker });
    await fixture.emit("session.text.ended", {
      sessionID: worker,
      text: "STATUS: done\nthe slice landed",
    });
    await fixture.emit("session.execution.succeeded", { sessionID: worker });
    await waitFor(() => storedRows(fixture).length === 1);
    assert.equal(fixture.mails.length, 0);

    // The lane reopens: the next turn end wakes it — the stored report
    // stays, the new notice names the unread total.
    fixture.sessions.set("ses-director", {
      id: "ses-director",
      title: "reopened lane",
      time: { created: 1, updated: 3 },
    });
    await fixture.emit("session.execution.started", { sessionID: worker });
    await fixture.emit("session.text.ended", {
      sessionID: worker,
      text: "STATUS: done\nthe follow-up landed",
    });
    await fixture.emit("session.execution.succeeded", { sessionID: worker });
    await waitFor(() => fixture.mails.length === 1);
    assert.ok(fixture.mails[0].text.includes("2 reports unread"));
  } finally {
    await cleanup?.();
  }
});
