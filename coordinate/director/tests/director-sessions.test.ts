// The director suite's director_sessions and the failure filings.
import assert from "node:assert/strict";
import test from "node:test";
import plugin from "../director.ts";
import { dispatchWorker, fakeContext, readReports, waitFor } from "./fakes.ts";

test("director_sessions enumerates the host's sessions with state, last turn end, and recent-first order", async () => {
  const fixture = fakeContext([
    {
      id: "ses-idle",
      agent: "explore",
      location: { directory: "/tmp/worktree-idle" },
      time: { created: 1, updated: 30, busy: 50, idle: 80 },
    },
    {
      // busy outruns idle by the comparison stateOf uses; while the turn
      // runs, idle holds the previous turn's end.
      id: "ses-running",
      agent: "build",
      location: { directory: "/tmp/worktree-run" },
      time: { created: 1, updated: 40, busy: 100, idle: 90 },
    },
    {
      id: "ses-fresh",
      agent: "build",
      location: { directory: "/tmp/worktree-fresh" },
    },
  ]);
  const cleanup = await plugin.setup(fixture.ctx);
  try {
    const tool = fixture.tools.get("director_sessions")!;
    const result = JSON.parse(
      (await tool.execute({}, { sessionID: "ses-director" })).content,
    );
    assert.equal(result.ok, true);
    assert.equal(result.skipped, 0);
    assert.equal("truncated" in result, false);
    assert.deepEqual(result.sessions, [
      {
        sessionID: "ses-running",
        directory: "/tmp/worktree-run",
        agent: "build",
        state: "busy",
        lastTurnEnd: 90,
      },
      {
        sessionID: "ses-idle",
        directory: "/tmp/worktree-idle",
        agent: "explore",
        state: "idle",
        lastTurnEnd: 80,
      },
      {
        sessionID: "ses-fresh",
        directory: "/tmp/worktree-fresh",
        agent: "build",
        state: "idle",
        lastTurnEnd: null,
      },
    ]);
  } finally {
    await cleanup?.();
  }
});

test("director_sessions carries no message text: fixture strings planted on the row stay out of the output", async () => {
  const fixture = fakeContext([
    {
      id: "ses-worker",
      title: "FIXTURE-TITLE-q8x",
      agent: "build",
      location: { directory: "/tmp/worktree-secret" },
      time: { created: 1, updated: 9 },
      metadata: {
        chancery: { coordinatedBy: "ses-director" },
        note: "FIXTURE-MESSAGE-BODY-7f3a",
      },
    },
  ]);
  const cleanup = await plugin.setup(fixture.ctx);
  try {
    const tool = fixture.tools.get("director_sessions")!;
    const raw = (await tool.execute({}, { sessionID: "ses-director" })).content;
    assert.ok(!raw.includes("FIXTURE-MESSAGE-BODY-7f3a"));
    assert.ok(!raw.includes("FIXTURE-TITLE-q8x"));
    // The full payload is the five fields and nothing else.
    assert.deepEqual(JSON.parse(raw), {
      ok: true,
      sessions: [
        {
          sessionID: "ses-worker",
          directory: "/tmp/worktree-secret",
          agent: "build",
          state: "idle",
          lastTurnEnd: null,
        },
      ],
      skipped: 0,
    });
  } finally {
    await cleanup?.();
  }
});

test("unparseable session rows are skipped and logged, never thrown or silently dropped", async () => {
  const fixture = fakeContext([
    null,
    "a bare string",
    { directory: "/no-id" },
    { id: "   " },
    {
      id: "ses-good",
      agent: "build",
      location: { directory: "/tmp/worktree-good" },
      time: { created: 1, updated: 5, idle: 7 },
    },
  ]);
  const logs: string[] = [];
  const originalError = console.error;
  const cleanup = await plugin.setup(fixture.ctx);
  try {
    // Installed after setup returns, inside the try the finally restores
    // from: a throw in setup strands nothing.
    console.error = (...args: unknown[]) =>
      logs.push(args.map(String).join(" "));
    const tool = fixture.tools.get("director_sessions")!;
    const result = JSON.parse(
      (await tool.execute({}, { sessionID: "ses-director" })).content,
    );
    assert.deepEqual(result.sessions, [
      {
        sessionID: "ses-good",
        directory: "/tmp/worktree-good",
        agent: "build",
        state: "idle",
        lastTurnEnd: 7,
      },
    ]);
    assert.equal(result.skipped, 4);
    // Each skip names the row's place (the count) and why it skipped: a
    // silent drop is a shipped-invariant violation this repo paid for.
    const skipLines = logs.filter((line) =>
      line.includes("[director] director_sessions: skipped session row"),
    );
    assert.equal(skipLines.length, 4);
    assert.ok(
      skipLines.some(
        (line) =>
          line.includes("row 1 of 5") && line.includes("not a session object"),
      ),
    );
    assert.ok(
      skipLines.some(
        (line) =>
          line.includes("row 2 of 5") && line.includes("not a session object"),
      ),
    );
    assert.ok(
      skipLines.some(
        (line) => line.includes("row 3 of 5") && line.includes("no usable id"),
      ),
    );
    assert.ok(
      skipLines.some(
        (line) => line.includes("row 4 of 5") && line.includes("no usable id"),
      ),
    );
  } finally {
    console.error = originalError;
    await cleanup?.();
  }
});

test("a client surface without session.list fails with a named error, not a fallback", async () => {
  const fixture = fakeContext();
  const cleanup = await plugin.setup(fixture.ctx);
  try {
    const tool = fixture.tools.get("director_sessions")!;
    delete fixture.ctx.session.list;
    await assert.rejects(
      tool.execute({}, { sessionID: "ses-director" }),
      (error: Error) => {
        assert.match(error.message, /^director_sessions: /);
        assert.match(error.message, /lacks session\.list/);
        return true;
      },
    );
  } finally {
    await cleanup?.();
  }
});

test("a paged session.list is walked through its cursor", async () => {
  const fixture = fakeContext();
  const cleanup = await plugin.setup(fixture.ctx);
  try {
    fixture.ctx.session.list = async (input?: { cursor?: string }) => {
      const page = input?.cursor === "page-2" ? 1 : 0;
      return {
        data: [
          {
            id: page === 0 ? "ses-first-page" : "ses-second-page",
            agent: "build",
            location: {
              directory: `/tmp/worktree-page-${page + 1}`,
            },
            time: { created: 1, updated: page, idle: page === 0 ? 50 : 10 },
          },
        ],
        cursor: page === 0 ? { next: "page-2" } : {},
      };
    };
    const tool = fixture.tools.get("director_sessions")!;
    const result = JSON.parse(
      (await tool.execute({}, { sessionID: "ses-director" })).content,
    );
    assert.deepEqual(result.sessions, [
      {
        sessionID: "ses-first-page",
        directory: "/tmp/worktree-page-1",
        agent: "build",
        state: "idle",
        lastTurnEnd: 50,
      },
      {
        sessionID: "ses-second-page",
        directory: "/tmp/worktree-page-2",
        agent: "build",
        state: "idle",
        lastTurnEnd: 10,
      },
    ]);
    assert.equal("truncated" in result, false);
  } finally {
    await cleanup?.();
  }
});

test("enumeration past the page cap stops and says it truncated", async () => {
  const fixture = fakeContext();
  const cleanup = await plugin.setup(fixture.ctx);
  try {
    fixture.ctx.session.list = async (input?: { cursor?: string }) => {
      const page = input?.cursor === undefined ? 0 : Number(input.cursor);
      return {
        data: [
          {
            id: `ses-page-${page}`,
            agent: "build",
            location: { directory: `/tmp/worktree-p${page}` },
            time: { created: 1, updated: page, idle: page },
          },
        ],
        cursor: { next: String(page + 1) },
      };
    };
    const logs: string[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) =>
      logs.push(args.map(String).join(" "));
    try {
      const tool = fixture.tools.get("director_sessions")!;
      const result = JSON.parse(
        (await tool.execute({}, { sessionID: "ses-director" })).content,
      );
      assert.equal(result.truncated, true);
      assert.equal(result.sessions.length, 10);
      assert.equal(result.sessions[0].sessionID, "ses-page-9");
      assert.ok(
        logs.some((line) =>
          line.includes("director_sessions: stopped at the 10-page cap"),
        ),
      );
    } finally {
      console.error = originalError;
    }
  } finally {
    await cleanup?.();
  }
});

test("a session object without time.idle enumerates as never having ended a turn", async () => {
  // The pinned opencode shape (2.2.5): the session mapper renders a row's
  // null time_idle as undefined, so a session that has never ended a turn
  // omits time.idle entirely, while created and updated ride along.
  const fixture = fakeContext([
    {
      id: "ses-never-ended",
      agent: "build",
      location: { directory: "/tmp/worktree-never" },
      time: { created: 1734067200000, updated: 1734067201000 },
    },
  ]);
  const cleanup = await plugin.setup(fixture.ctx);
  try {
    const tool = fixture.tools.get("director_sessions")!;
    const raw = (await tool.execute({}, { sessionID: "ses-director" })).content;
    const result = JSON.parse(raw);
    assert.equal(result.ok, true);
    assert.equal(result.skipped, 0);
    assert.deepEqual(result.sessions, [
      {
        sessionID: "ses-never-ended",
        directory: "/tmp/worktree-never",
        agent: "build",
        state: "idle",
        lastTurnEnd: null,
      },
    ]);
    // Absence renders as the field present and null — not 1970, not an
    // invented epoch, not a dropped key the caller has to guess around.
    assert.ok(raw.includes('"lastTurnEnd":null'));
    assert.ok(!raw.includes('"lastTurnEnd":0'));
  } finally {
    await cleanup?.();
  }
});

test("a session id listed on two pages of the walk enumerates exactly once", async () => {
  const fixture = fakeContext();
  const cleanup = await plugin.setup(fixture.ctx);
  try {
    fixture.ctx.session.list = async (input?: { cursor?: string }) => {
      const page = input?.cursor === "page-2" ? 1 : 0;
      const listedAgain = {
        id: "ses-dup",
        agent: "build",
        location: { directory: "/tmp/worktree-dup" },
        time: { created: 1, updated: page, idle: page === 0 ? 50 : 10 },
      };
      return {
        data:
          page === 0
            ? [listedAgain]
            : [
                listedAgain,
                {
                  id: "ses-single",
                  agent: "explore",
                  location: { directory: "/tmp/worktree-single" },
                  time: { created: 1, updated: 1, idle: 4 },
                },
              ],
        cursor: page === 0 ? { next: "page-2" } : {},
      };
    };
    const tool = fixture.tools.get("director_sessions")!;
    const result = JSON.parse(
      (await tool.execute({}, { sessionID: "ses-director" })).content,
    );
    // The first sighting stands: the page-2 replay of ses-dup contributes
    // nothing (its newer idle included), and ses-single enumerates beside it.
    assert.deepEqual(result.sessions, [
      {
        sessionID: "ses-dup",
        directory: "/tmp/worktree-dup",
        agent: "build",
        state: "idle",
        lastTurnEnd: 50,
      },
      {
        sessionID: "ses-single",
        directory: "/tmp/worktree-single",
        agent: "explore",
        state: "idle",
        lastTurnEnd: 4,
      },
    ]);
    assert.equal(result.skipped, 0);
  } finally {
    await cleanup?.();
  }
});

test("a provider or turn failure files a turn-not-completed report with the reason and partial text", async () => {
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
      text: "half an answer",
    });
    await fixture.emit("session.execution.failed", {
      sessionID: worker,
      error: {
        type: "ProviderError",
        message: "the provider route returned 502",
      },
    });

    await waitFor(() => fixture.mails.length === 1);
    // The notice stays fixed; the failure is said in the pulled report.
    assert.ok(fixture.mails[0].text.includes(`session ${worker}`));
    assert.ok(!fixture.mails[0].text.includes("NOT COMPLETED"));
    const pulled = await readReports(fixture, "ses-director");
    const body = pulled.reports[0].body;
    assert.equal(pulled.reports[0].kind, "failed");
    assert.ok(body.includes("turn-not-completed"));
    assert.ok(
      body.includes("reason: ProviderError: the provider route returned 502"),
    );
    assert.ok(body.includes("Treat its outputs as unverified"));
    assert.ok(
      body.includes("half an answer"),
      "the partial text rides the failure report",
    );
    // Failure is never dressed as a success report.
    assert.ok(!body.includes("Worker turn report\n"));
  } finally {
    await cleanup?.();
  }
});

test("an interrupt with no shutdown reason files as turn-not-completed", async () => {
  const fixture = fakeContext();
  const cleanup = await plugin.setup(fixture.ctx);
  try {
    const dispatched = await dispatchWorker(fixture, {
      directory: "/tmp/worktree-a",
      brief: "do the slice work",
    });
    await fixture.emit("session.execution.interrupted", {
      sessionID: dispatched.sessionID,
    });
    await waitFor(() => fixture.mails.length === 1);
    const pulled = await readReports(fixture, "ses-director");
    assert.equal(pulled.reports[0].kind, "failed");
    assert.ok(pulled.reports[0].body.includes("turn-not-completed"));
    assert.ok(
      pulled.reports[0].body.includes("interrupted before it completed"),
    );
  } finally {
    await cleanup?.();
  }
});
