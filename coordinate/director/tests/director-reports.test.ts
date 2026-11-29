// The director suite's the report bodies: caps, STATUS and BLOCKED keeps, step verdicts, partial flags, interrupts.
import assert from "node:assert/strict";
import test from "node:test";
import plugin from "../director.ts";
import {
  claimsHeld,
  dispatchWorker,
  fakeContext,
  fakeHost,
  pullText,
  readReports,
  settleOnce,
  storedRows,
  waitFor,
} from "./fakes.ts";

test("a long report is cut to its head with STATUS, BLOCKED and a pointer kept", async () => {
  const filler = Array.from({ length: 200 }, (_, i) => `detail line ${i}`).join(
    "\n",
  );
  const text = [
    "Summary of the slice.",
    filler,
    "",
    "BLOCKED: which branch should this land on?",
    "Recommend main.",
    "",
    `STATUS: blocked ${"x".repeat(400)}`,
  ].join("\n");
  const { body, worker } = await pullText(text);
  assert.ok(body.includes("Summary of the slice."));
  assert.ok(!body.includes("detail line 199"));
  assert.ok(
    body.includes(
      "BLOCKED: which branch should this land on?\nRecommend main.",
    ),
  );
  assert.ok(body.includes(`STATUS: blocked ${"x".repeat(284)}`));
  assert.ok(!body.includes(`STATUS: blocked ${"x".repeat(285)}`));
  assert.ok(body.includes(`opencode session export ${worker}`));
  assert.ok(body.includes("/tmp/worktree-a"));
  assert.ok(body.length < 3200, `body is ${body.length} characters`);
});

test("a short report is delivered whole, with no pointer", async () => {
  const text = "Did the thing.\n\nSTATUS: done — branch fix/x at abc123";
  const { body } = await pullText(text);
  assert.ok(body.includes(text));
  assert.ok(!body.includes("opencode session export"));
});

test("a failed turn's report cuts its partial text the same way", async () => {
  const text = `STATUS: working\n${"partial ".repeat(400)}`;
  const { body, worker } = await pullText(text, "session.execution.failed");
  assert.ok(body.includes("turn-not-completed"));
  // STATUS sits inside the head, so it is not repeated ahead of it.
  assert.equal(body.split("STATUS: working").length, 2);
  assert.ok(body.includes(`opencode session export ${worker}`));
  assert.ok(body.length < 2600, `body is ${body.length} characters`);
});

test("the cut keeps the last BLOCKED and an indented STATUS, splits no surrogate pair, and counts exactly", async () => {
  // 1,199 ASCII characters, then an emoji whose two halves straddle the
  // 1,200-character mark.
  const lead = "a".repeat(1199);
  const text = [
    `${lead}😀 tail`,
    "",
    "BLOCKED: an earlier question, since answered",
    "",
    "BLOCKED: the open question",
    "Recommend yes.",
    "",
    "  STATUS: blocked on the open question",
  ].join("\n");
  const { body, worker } = await pullText(text);
  assert.ok(body.includes("BLOCKED: the open question\nRecommend yes."));
  assert.ok(!body.includes("an earlier question"));
  assert.ok(body.includes("  STATUS: blocked on the open question"));
  // The head stops before the emoji's high surrogate, not between halves.
  assert.ok(body.includes(`${lead}\n`));
  assert.ok(!/[\ud800-\udbff](?![\udc00-\udfff])/.test(body));
  // The count excludes the BLOCKED paragraph and STATUS line shown above
  // the head.
  const shownSeparately =
    "BLOCKED: the open question\nRecommend yes.".length +
    "  STATUS: blocked on the open question".length;
  assert.ok(
    body.includes(
      `[… ${text.length - 1199 - shownSeparately} more UTF-16 code units not shown.`,
    ),
  );
  assert.ok(!body.includes("(run in"));
  assert.ok(
    body.includes(
      `Full text: opencode session export ${worker}. The work itself is in /tmp/worktree-a.`,
    ),
  );
});

test("an early STATUS inside the head does not stand in for the final one past the cut", async () => {
  const text = [
    "STATUS: done with part 1",
    "x".repeat(1500),
    "STATUS: done",
  ].join("\n");
  const { body } = await pullText(text);
  // The final STATUS is shown ahead of the head, and counted as shown.
  assert.ok(body.includes("STATUS: done\n\nSTATUS: done with part 1"));
  const head = 1200;
  assert.ok(
    body.includes(
      `[… ${text.length - head - "STATUS: done".length} more UTF-16 code units not shown.`,
    ),
  );
});

test("a STATUS line inside the BLOCKED paragraph is shown once", async () => {
  const text = [
    "y".repeat(1500),
    "",
    "BLOCKED: need a ruling on the branch",
    "STATUS: blocked",
  ].join("\n");
  const { body } = await pullText(text);
  assert.equal(body.split("STATUS: blocked").length, 2);
  assert.ok(
    body.includes("BLOCKED: need a ruling on the branch\nSTATUS: blocked"),
  );
});

test("a BLOCKED paragraph that starts in the head and runs past it is not shown twice", async () => {
  // 1,500 characters, no blank lines: the paragraph's 800-unit cut ends
  // inside the 1,200-unit head, so it is already shown there.
  const text = `BLOCKED: ${"q".repeat(1491)}`;
  assert.equal(text.length, 1500);
  const { body } = await pullText(text);
  assert.equal(body.split("BLOCKED:").length, 2);
  assert.ok(body.includes("[… 300 more UTF-16 code units not shown."));
});

test("a report stored by an activation that joined mid-turn is labeled partial", async () => {
  const fixture = fakeContext();
  const cleanup = await plugin.setup(fixture.ctx);
  try {
    const dispatched = await dispatchWorker(fixture, {
      directory: "/tmp/worktree-a",
      brief: "do the slice work",
    });
    const worker = dispatched.sessionID;
    // Adopted on a text block: the turn's start was never seen here.
    await fixture.emit("session.text.ended", {
      sessionID: worker,
      text: "the tail of a turn",
    });
    await fixture.emit("session.execution.succeeded", { sessionID: worker });
    await waitFor(() => fixture.mails.length === 1);
    // The notice stays fixed; the PARTIAL label lives in the pulled body.
    assert.ok(!fixture.mails[0].text.includes("PARTIAL"));
    const first = await readReports(fixture, "ses-director");
    assert.ok(first.reports[0].partial);
    assert.ok(first.reports[0].body.includes("PARTIAL: this report began"));
    assert.ok(
      first.reports[0].body.includes(`opencode session export ${worker}`),
    );

    // The next turn is seen from its start, so it is whole.
    await fixture.emit("session.execution.started", { sessionID: worker });
    await fixture.emit("session.text.ended", {
      sessionID: worker,
      text: "a whole turn",
    });
    await fixture.emit("session.execution.succeeded", { sessionID: worker });
    await waitFor(() => fixture.mails.length === 2);
    const second = await readReports(fixture, "ses-director");
    assert.ok(!second.reports[0].body.includes("PARTIAL"));
  } finally {
    await cleanup?.();
  }
});

// One step's start and end, the shape the pump's step handlers read.
const stepEvents = async (
  fixture: ReturnType<typeof fakeContext>,
  sessionID: string,
  step: { finish: string; output: number },
) => {
  await fixture.emit("session.step.started", {
    sessionID,
    model: { providerID: "llm-proxy", id: "auto/glm-test" },
  });
  await fixture.emit("session.step.ended", {
    sessionID,
    finish: step.finish,
    tokens: {
      input: 461,
      output: step.output,
      reasoning: 0,
      cache: { read: 50, write: 0 },
    },
  });
};

test("a degenerate final step files the turn as truncated, not succeeded", async () => {
  const fixture = fakeContext();
  const cleanup = await plugin.setup(fixture.ctx);
  try {
    const dispatched = await dispatchWorker(fixture, {
      directory: "/tmp/worktree-a",
      brief: "do the slice work",
    });
    const worker = dispatched.sessionID;
    await fixture.emit("session.execution.started", { sessionID: worker });
    // Step 1: a mid-turn progress text, then a tool call — the turn is
    // visibly mid-flow.
    await fixture.emit("session.step.started", {
      sessionID: worker,
      model: { providerID: "llm-proxy", id: "auto/glm-test" },
    });
    await fixture.emit("session.text.ended", {
      sessionID: worker,
      text: "Now the facades — the delegation line at each site:",
    });
    await fixture.emit("session.step.ended", {
      sessionID: worker,
      finish: "tool-calls",
      tokens: {
        input: 461,
        output: 3883,
        reasoning: 0,
        cache: { read: 50, write: 0 },
      },
    });
    // Step 2: the final step ends with finish=stop and produces no text —
    // the degenerate completion PRJ-499 traced. The earlier step's text
    // does not satisfy this step's sighting.
    await stepEvents(fixture, worker, { finish: "stop", output: 3 });
    await fixture.emit("session.execution.succeeded", { sessionID: worker });
    await waitFor(() => fixture.mails.length === 1);

    const pulled = await readReports(fixture, "ses-director");
    assert.equal(pulled.reports[0].kind, "truncated");
    assert.ok(
      pulled.reports[0].reason.includes("finish=stop"),
      `reason carries the provider finish: ${pulled.reports[0].reason}`,
    );
    assert.ok(pulled.reports[0].reason.includes("3 output tokens"));
    assert.ok(
      pulled.reports[0].body.includes("Treat the turn's outputs as unverified"),
    );
    // The buffered text still rides: the body ends where the turn did.
    assert.ok(
      pulled.reports[0].body.includes(
        "Now the facades — the delegation line at each site:",
      ),
    );
    // The truncation header carries the verdict, so the no-STATUS note
    // (a report-only annotation) stays out of the way.
    assert.ok(!pulled.reports[0].body.includes("completion signal"));
  } finally {
    await cleanup?.();
  }
});

test("a final step that produced text files the turn as succeeded", async () => {
  const fixture = fakeContext();
  const cleanup = await plugin.setup(fixture.ctx);
  try {
    const dispatched = await dispatchWorker(fixture, {
      directory: "/tmp/worktree-a",
      brief: "do the slice work",
    });
    const worker = dispatched.sessionID;
    await fixture.emit("session.execution.started", { sessionID: worker });
    // Step 1: a mid-turn progress text, then a tool call — the turn is
    // visibly mid-flow.
    await fixture.emit("session.step.started", {
      sessionID: worker,
      model: { providerID: "llm-proxy", id: "auto/glm-test" },
    });
    await fixture.emit("session.text.ended", {
      sessionID: worker,
      text: "Now the facades — the delegation line at each site:",
    });
    await fixture.emit("session.step.ended", {
      sessionID: worker,
      finish: "tool-calls",
      tokens: {
        input: 461,
        output: 3883,
        reasoning: 0,
        cache: { read: 50, write: 0 },
      },
    });
    // Step 2: the model writes its closing text, and the step ends with
    // finish=stop having produced text — a normal completion.
    await fixture.emit("session.step.started", {
      sessionID: worker,
      model: { providerID: "llm-proxy", id: "auto/glm-test" },
    });
    await fixture.emit("session.text.ended", {
      sessionID: worker,
      text: "The slice landed.\n\nSTATUS: done",
    });
    await fixture.emit("session.step.ended", {
      sessionID: worker,
      finish: "stop",
      tokens: {
        input: 461,
        output: 734,
        reasoning: 0,
        cache: { read: 50, write: 0 },
      },
    });
    await fixture.emit("session.execution.succeeded", { sessionID: worker });
    await waitFor(() => fixture.mails.length === 1);

    const pulled = await readReports(fixture, "ses-director");
    assert.equal(pulled.reports[0].kind, "report");
    assert.ok(pulled.reports[0].body.includes("Worker turn report"));
    assert.ok(!pulled.reports[0].body.includes("TRUNCATED"));
    assert.ok(!pulled.reports[0].body.includes("completion signal"));
  } finally {
    await cleanup?.();
  }
});

test("a turn with no recorded step evidence files as report", async () => {
  const fixture = fakeContext();
  const cleanup = await plugin.setup(fixture.ctx);
  try {
    const dispatched = await dispatchWorker(fixture, {
      directory: "/tmp/worktree-a",
      brief: "do the slice work",
    });
    const worker = dispatched.sessionID;
    // No step events at all: an empty turn. No evidence, no verdict.
    await fixture.emit("session.execution.started", { sessionID: worker });
    await fixture.emit("session.execution.succeeded", { sessionID: worker });
    await waitFor(() => fixture.mails.length === 1);
    const first = await readReports(fixture, "ses-director");
    assert.equal(first.reports[0].kind, "report");
    assert.ok(
      first.reports[0].body.includes(
        "(no final text from this turn reached the report)",
      ),
    );
    assert.ok(!first.reports[0].body.includes("completion signal"));

    // A step end whose start was never seen (a mid-turn join) records
    // nothing either.
    await fixture.emit("session.execution.started", { sessionID: worker });
    await fixture.emit("session.text.ended", {
      sessionID: worker,
      text: "the tail of a turn",
    });
    await fixture.emit("session.step.ended", {
      sessionID: worker,
      finish: "stop",
      tokens: {
        input: 461,
        output: 3,
        reasoning: 0,
        cache: { read: 50, write: 0 },
      },
    });
    await fixture.emit("session.execution.succeeded", { sessionID: worker });
    await waitFor(() => fixture.mails.length === 2);
    const second = await readReports(fixture, "ses-director");
    assert.equal(second.reports[0].kind, "report");
  } finally {
    await cleanup?.();
  }
});

test("a long STATUS-less report renders its tail with the start-hidden pointer", async () => {
  const filler = Array.from({ length: 100 }, (_, i) => `detail line ${i}`).join(
    "\n",
  );
  const text = `${filler}\n\nWorking forward through the revert — contracts first:`;
  const { body, worker } = await pullText(text);
  // The ending is shown, the beginning is not — the tail is the
  // completion evidence a head cut would hide.
  assert.ok(
    body.includes("Working forward through the revert — contracts first:"),
  );
  assert.ok(!body.includes("detail line 0"));
  assert.ok(body.includes("more UTF-16 code units at the start not shown."));
  assert.ok(body.includes(`opencode session export ${worker}`));
  // The turn's text carries no STATUS, so the report-only note rides too.
  assert.ok(body.includes("completion signal is missing"));
});

test("a tail cut splits no surrogate pair and counts exactly", async () => {
  // The 1,200-character tail starts on an emoji's low surrogate, so the
  // cut moves back to keep the pair whole: the pointer hides 5 units.
  const text = `${"x".repeat(5)}😀${"z".repeat(1199)}`;
  const { body } = await pullText(text);
  assert.ok(body.includes("😀"));
  assert.ok(!body.includes("xxxxx"));
  assert.ok(!/[\ud800-\udbff](?![\udc00-\udfff])/.test(body));
  assert.ok(
    body.includes("[… 5 more UTF-16 code units at the start not shown."),
  );
});

test("the no-STATUS note rides only a succeeded turn whose text carries no STATUS line", async () => {
  const without = await pullText("Did the thing mid-flow, and then —");
  assert.ok(without.body.includes("completion signal is missing"));
  assert.equal(without.page.reports[0].kind, "report");

  const withStatus = await pullText("Did the thing.\n\nSTATUS: done");
  assert.ok(!withStatus.body.includes("completion signal is missing"));
});

test("a subagent child carrying its parent's stamp and location sends no mail", async () => {
  const fixture = fakeContext();
  const cleanup = await plugin.setup(fixture.ctx);
  try {
    const dispatched = await dispatchWorker(fixture, {
      directory: "/tmp/worktree-a",
      brief: "do the slice work",
    });
    const parent = fixture.sessions.get(dispatched.sessionID)!;
    fixture.sessions.set("ses-subagent", {
      ...structuredClone(parent),
      id: "ses-subagent",
      parentID: dispatched.sessionID,
    });
    await fixture.emit("session.execution.started", {
      sessionID: "ses-subagent",
    });
    await fixture.emit("session.text.ended", {
      sessionID: "ses-subagent",
      text: "subagent findings",
    });
    await fixture.emit("session.execution.succeeded", {
      sessionID: "ses-subagent",
    });
    await settleOnce();
    await settleOnce();
    assert.equal(fixture.mails.length, 0);
    assert.equal(storedRows(fixture).length, 0);

    // The parent's own turn still reports.
    await fixture.emit("session.execution.started", {
      sessionID: dispatched.sessionID,
    });
    await fixture.emit("session.execution.succeeded", {
      sessionID: dispatched.sessionID,
    });
    await waitFor(() => fixture.mails.length === 1);
  } finally {
    await cleanup?.();
  }
});

test("a shutdown interrupt files an interrupted report and wakes the director, and the resumed turn reports too", async () => {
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
    await host.emit("session.execution.started", { sessionID: worker });
    await host.emit("session.text.ended", {
      sessionID: worker,
      text: "halfway",
    });
    const interrupted = await host.emit("session.execution.interrupted", {
      sessionID: worker,
      reason: "shutdown",
    });
    await waitFor(() => host.mails.length === 1);
    // The wake stays fixed; the distinct interrupted wording lives in the
    // pulled report, not in the notice.
    const notice = host.mails[0].text;
    assert.ok(notice.includes(`session ${worker}`));
    assert.ok(notice.includes("report_read"));
    assert.ok(!notice.includes("halfway"));
    assert.ok(!notice.includes("NOT COMPLETED"));
    // Keyed on the terminal event id like every other report.
    assert.ok(claimsHeld().has(`${worker}:${interrupted}`));
    assert.equal(storedRows(host).length, 1);
    const pulled = await readReports(before, "ses-director");
    const report = pulled.reports[0];
    assert.equal(report.kind, "interrupted");
    assert.ok(
      report.body.includes(
        "interrupted with no recorded reason, as a host shutdown is",
      ),
    );
    assert.ok(!report.body.includes("NOT COMPLETED"));
    assert.ok(report.body.includes("may resume it after a restart"));
    assert.ok(report.body.includes("may never report"));
    assert.ok(report.body.includes("director_worker_status"));
    assert.ok(report.body.includes(`opencode session export ${worker}`));
    assert.ok(report.body.includes("halfway"));
  } finally {
    await beforeCleanup?.();
  }

  // After the restart the host resumes the claimed turn.
  const after = fakeContext([], { host });
  const afterCleanup = await plugin.setup(after.ctx);
  try {
    await host.emit("session.execution.started", { sessionID: worker });
    await host.emit("session.text.ended", { sessionID: worker, text: "done" });
    await host.emit("session.execution.succeeded", { sessionID: worker });
    await waitFor(() => host.mails.length === 2);
    await settleOnce();
    assert.equal(host.mails.length, 2);
    const resumed = await readReports(after, "ses-director");
    assert.equal(resumed.reports[0].kind, "report");
    assert.ok(resumed.reports[0].body.includes("done"));

    // A deliberate interrupt is a turn end too, filed as a failure that
    // says why.
    await host.emit("session.execution.started", { sessionID: worker });
    await host.emit("session.execution.interrupted", {
      sessionID: worker,
      reason: "user",
    });
    await waitFor(() => host.mails.length === 3);
    const deliberate = await readReports(after, "ses-director");
    assert.equal(deliberate.reports[0].kind, "failed");
    assert.ok(deliberate.reports[0].body.includes("NOT COMPLETED"));
    assert.ok(deliberate.reports[0].body.includes("(user)"));
  } finally {
    await afterCleanup?.();
  }
});

test("a resume-exhausted Failed at boot, with no started before it, still files and wakes once", async () => {
  const host = fakeHost();
  // A restarted host: the stamped worker exists, and the first event this
  // fresh activation sees for it is the boot-time Failed.
  const fixture = fakeContext([], { host });
  host.sessions.set("ses-resumed", {
    id: "ses-resumed",
    title: "resumed slice",
    agent: "build",
    metadata: { chancery: { coordinatedBy: "ses-director" } },
    location: { directory: "/tmp/worktree-a" },
  });
  const cleanup = await plugin.setup(fixture.ctx);
  try {
    await host.emit("session.execution.failed", {
      sessionID: "ses-resumed",
      error: { type: "ResumeExhausted", message: "resume budget spent" },
    });
    await waitFor(() => host.mails.length === 1);
    await settleOnce();
    assert.equal(host.mails.length, 1);
    assert.ok(host.mails[0].text.includes("session ses-resumed"));
    assert.ok(host.mails[0].text.includes("report_read"));
    assert.equal(storedRows(host).length, 1);
    const pulled = await readReports(fixture, "ses-director");
    assert.equal(pulled.reports[0].kind, "failed");
    assert.ok(pulled.reports[0].body.includes("NOT COMPLETED"));
    assert.ok(pulled.reports[0].body.includes("resume budget spent"));
    // Adopted at the terminal, it missed no text it could have held.
    assert.ok(!pulled.reports[0].body.includes("PARTIAL"));
  } finally {
    await cleanup?.();
  }
});
