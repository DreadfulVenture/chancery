// The transcript family's scenarios, split from the status suite (PRJ-582).

import { SessionDriver } from "../src/contracts/session.js";
import {
  SESSION_LOG_GLANCE_CAP,
  TOOL_INPUT_CAP,
  TOOL_OUTPUT_CAP,
  TRANSCRIPT_TURN_MARKER,
  TRANSCRIPT_VIEW_CAP,
  composeTranscriptView,
} from "../src/transcript.js";
import { postReviewEvent } from "./helpers.js";
import { describe, expect, it } from "vitest";
import { harness, fetchPage, hangingTranscript } from "./status-helpers.js";

describe("the failed run's transcript view", () => {
  /** A scripted run that fails: the reply carries no status line. */
  const failingScript = () => ["not json"];

  it("a retained failed run offers its reviewer session log while the session stands", async () => {
    const h = await harness({ script: failingScript() });
    await postReviewEvent(h);

    const page = await fetchPage(h);
    // The failed run's transcript view, oldest turn first: the
    // pipeline's own prompt, then the scripted reply.
    const transcript = page.runs[0]?.transcript;
    expect(transcript?.state).toBe("found");
    expect(transcript?.text).toContain("user: ");
    expect(transcript?.text).toContain("reviewer: not json");
    // The posted runs' rows stay transcript-free.
    expect(page.runs).toHaveLength(1);
  });

  it("a swept session degrades: the view names the fact without the sweeper", async () => {
    const h = await harness({
      script: failingScript(),
      // The sweep's window compare on a clock past the window: one
      // on-demand pass disposes the run's retained session.
      sweepNowMs: Date.now() + 100 * 24 * 60 * 60 * 1000,
    });
    await postReviewEvent(h);

    // The first read composes the standing session's transcript and
    // caches it; the sweep's disposal must invalidate that entry, or
    // the second read would serve the stale transcript instead of the
    // gone state.
    const before = await fetchPage(h);
    expect(before.runs[0]?.transcript?.state).toBe("found");

    await h.handle.sweep();
    expect(h.sessions.disposed).toHaveLength(1);

    const page = await fetchPage(h);
    expect(page.runs[0]?.transcript?.state).toBe("swept");
  });

  it("a window-0 failed run parks its work and tears it down when the chain ends", async () => {
    const h = await harness({
      // The same session carries every attempt: the parked resume
      // re-prompts it, and only the chain's end tears the work down.
      script: failingScript(),
      env: { ZENIGATA_RETENTION_WINDOW_SECONDS: "0" },
    });
    await postReviewEvent(h, { eventId: "evt-w0" });

    // The immediate teardown did not run: the chain's resume holds the
    // parked session and worktree for its re-prompt (DV-703). The
    // window-0 record still carries no session id, so the row offers no
    // transcript view.
    expect(h.sessions.disposed).toHaveLength(0);

    // The resume runs, fails, and parks again for the second attempt.
    await h.handle.rearmSweep();
    await h.handle.awaitSettled("rearm-evt-w0-1");
    expect(h.sessions.disposed).toHaveLength(0);

    // The second attempt fails too; the budget is spent, the program
    // posts what the error was, and the teardown runs.
    await h.handle.rearmSweep();
    await h.handle.awaitSettled("rearm-evt-w0-2");
    expect(h.sessions.disposed).toHaveLength(1);
    expect(h.forge.postedFailures).toHaveLength(1);
    expect(h.forge.postedFailures[0]?.body).toContain("example-user");

    const page = await fetchPage(h);
    expect(page.runs[0]?.transcript).toBeUndefined();
  });

  it("a cap cut can never strand a credential: the newest turn is redacted before it is capped", async () => {
    // The raw turn is padded so the cap's cut lands between
    // "https://user:" and its "@": under cap-first the fragment carries
    // the scheme and the user with no "@" behind them, and neither
    // redaction pattern can match — the credential rides the open page.
    // The real order redacts the full text first, so the cut lands in
    // already-redacted text and the page carries only the host.
    const room =
      TRANSCRIPT_VIEW_CAP -
      Buffer.byteLength(TRANSCRIPT_TURN_MARKER, "utf8") -
      Buffer.byteLength("reviewer: ", "utf8");
    // " https://user:" is 14 bytes: the separating space plus the
    // scheme and user the cut keeps whole, the "@" just past it.
    const h = await harness({
      script: [
        `${"y".repeat(room - 14)} https://user:secretpw@forge.invalid/x failed`,
      ],
    });
    await postReviewEvent(h);

    const page = await fetchPage(h);
    // The newest turn rendered, capped and marked: the boundary rule
    // kept it.
    const text = page.runs[0]?.transcript?.text ?? "";
    expect(text).toContain("reviewer: ");
    expect(text).toContain(TRANSCRIPT_TURN_MARKER);
    // And no fragment of the raw credential rode it: the redaction ran
    // on the full text before the cut, so the cut landed in
    // already-redacted text.
    expect(text).not.toContain("https://user");
    expect(text).not.toContain("secretpw");
  });

  it("a newest turn capped mid-codepoint keeps the failed run's transcript", async () => {
    // The unfixed cap cut mid-codepoint and the decoder paid the dangle
    // back as a 3-byte replacement character: the rendered line
    // exceeded the view cap by a byte, the composer dropped the newest
    // turn whole, and the view reported a session that "recorded no
    // turns" — one whose newest turn was merely huge. The boundary
    // trim keeps the turn in place.
    const room =
      TRANSCRIPT_VIEW_CAP -
      Buffer.byteLength(TRANSCRIPT_TURN_MARKER, "utf8") -
      Buffer.byteLength("reviewer: ", "utf8");
    const h = await harness({
      script: [`x${"日".repeat(Math.ceil((room - 1) / 3))}`],
    });
    await postReviewEvent(h);

    const page = await fetchPage(h);
    const transcript = page.runs[0]?.transcript;
    expect(transcript?.state).toBe("found");
    expect(transcript?.text).toContain(TRANSCRIPT_TURN_MARKER);
    expect(transcript?.text).not.toContain("\uFFFD");
  });

  it("a second page read reuses the composed transcript: one driver read across the reads", async () => {
    // The composed view is cached per session until the sweep
    // invalidates it: a failed run's session is frozen between settle
    // and sweep, so the second read serves the entry instead of
    // re-reading the driver.
    let reads = 0;
    const counting = (inner: SessionDriver): SessionDriver => ({
      createSession: (directory, agent, opts) =>
        inner.createSession(directory, agent, opts),
      prompt: (sessionId, text, opts) => inner.prompt(sessionId, text, opts),
      readOutput: (sessionId, opts) => inner.readOutput(sessionId, opts),
      transcript: (sessionId, opts) => {
        reads += 1;
        return inner.transcript(sessionId, opts);
      },
      dispose: (sessionId) => inner.dispose(sessionId),
    });
    const h = await harness({
      script: failingScript(),
      wrapSessions: counting,
    });
    await postReviewEvent(h);

    const first = await fetchPage(h);
    expect(first.runs[0]?.transcript?.state).toBe("found");
    expect(reads).toBe(1);

    const second = await fetchPage(h);
    expect(second.runs[0]?.transcript?.state).toBe("found");
    expect(reads).toBe(1);
  });

  it("the transcript read's bound cancels the read instead of abandoning it", async () => {
    let aborted = false;
    const h = await harness({
      script: failingScript(),
      wrapSessions: hangingTranscript(() => {
        aborted = true;
      }),
    });
    await postReviewEvent(h);

    const started = Date.now();
    const page = await fetchPage(h);
    // The feed answers inside the bound's neighborhood, not hung.
    expect(Date.now() - started).toBeLessThan(10_000);
    // The read itself observed the abort: the contract's signal reached
    // the driver, so the bound cancelled the in-flight request.
    expect(aborted).toBe(true);
    expect(page.runs[0]?.transcript?.state).toBe("unavailable");
  });
});

// ---------------------------------------------------------------------------
// The transcript view's cap math
// ---------------------------------------------------------------------------

describe("the transcript view's cap math", () => {
  it("an oversized newest turn renders its capped line at the view cap exactly", () => {
    const view = composeTranscriptView([
      { role: "assistant", at: 0, text: "y".repeat(200_000) },
    ]);
    expect(view.state).toBe("found");
    expect(view.truncated).toBe(false);
    // The prefix is budgeted inside the cap: the rendered line totals
    // the view cap once, never over it.
    expect(Buffer.byteLength(view.text, "utf8")).toBe(TRANSCRIPT_VIEW_CAP);
    expect(view.text.startsWith("reviewer: ")).toBe(true);
    expect(view.text.endsWith(TRANSCRIPT_TURN_MARKER)).toBe(true);
  });

  it("an oversized newest turn cut mid-codepoint renders at or under the view cap", () => {
    // The one-byte spacer shifts the three-byte codepoints so the cap's
    // cut lands inside one. The unfixed cap paid the dangle back as a
    // 3-byte replacement character — the rendered line exceeded the
    // view cap, the composer dropped the newest turn whole, and the
    // failure cell reported "recorded no turns" about a session whose
    // newest turn was merely huge.
    const room =
      TRANSCRIPT_VIEW_CAP -
      Buffer.byteLength(TRANSCRIPT_TURN_MARKER, "utf8") -
      Buffer.byteLength("reviewer: ", "utf8");
    const view = composeTranscriptView([
      {
        role: "assistant",
        at: 0,
        text: `x${"日".repeat(Math.ceil((room - 1) / 3))}`,
      },
    ]);
    expect(view.state).toBe("found");
    expect(view.truncated).toBe(false);
    expect(view.text.length).toBeGreaterThan(0);
    // The prefix is budgeted inside the cap and the boundary trim drops
    // the partial codepoint: the rendered line totals at or under the
    // view cap once, never over it.
    expect(Buffer.byteLength(view.text, "utf8")).toBeLessThanOrEqual(
      TRANSCRIPT_VIEW_CAP,
    );
    expect(view.text.startsWith("reviewer: ")).toBe(true);
    expect(view.text.endsWith(TRANSCRIPT_TURN_MARKER)).toBe(true);
    expect(view.text).not.toContain("\uFFFD");
  });

  it("older turns drop whole once the newest capped line fills the cap", () => {
    const view = composeTranscriptView([
      { role: "user", at: 0, text: "the older prompt" },
      { role: "assistant", at: 0, text: "y".repeat(200_000) },
    ]);
    expect(view.truncated).toBe(true);
    expect(view.text).not.toContain("the older prompt");
    expect(Buffer.byteLength(view.text, "utf8")).toBe(TRANSCRIPT_VIEW_CAP);
  });

  it("a view under the cap keeps every turn and claims no truncation", () => {
    const view = composeTranscriptView([
      { role: "user", at: 0, text: "prompt" },
      { role: "assistant", at: 0, text: "reply" },
    ]);
    expect(view.truncated).toBe(false);
    expect(view.text).toBe("user: prompt\n\nreviewer: reply");
  });

  it("an unstamped turn renders bare, and a stamped one carries its local time (PRJ-538)", () => {
    const view = composeTranscriptView([
      { role: "user", at: 0, text: "prompt" },
      // A fixed epoch whose local rendering the assertion reads back
      // off the page's own clock — the stamp is the server's local time.
      { role: "assistant", at: 1_700_000_000_000, text: "reply" },
    ]);
    expect(view.text).toContain("user: prompt\n\n");
    expect(view.text).toMatch(/\[\d{2}:\d{2}:\d{2}\] reviewer: reply$/);
  });

  it("a tool turn renders its block: status, input, output, error", () => {
    const view = composeTranscriptView([
      {
        role: "tool",
        at: 0,
        name: "bash",
        status: "completed",
        input: '{"command":"git log -1"}',
        output: "abc the head",
      },
      {
        role: "tool",
        at: 0,
        name: "read",
        status: "error",
        input: '{"path":"src/x.ts"}',
        output: "",
        error: "file not found",
      },
    ]);
    expect(view.text).toContain(
      'tool bash — completed\n    input: {"command":"git log -1"}\n    output: abc the head',
    );
    expect(view.text).toContain(
      'tool read — error\n    input: {"path":"src/x.ts"}\n    error: file not found',
    );
    // No output line on a tool without one, no error line on a success.
    expect(view.text).not.toContain("    error: undefined");
  });

  it("a subagent report renders under its own prefix", () => {
    const view = composeTranscriptView([
      { role: "report", at: 0, text: "the blind pass found nothing" },
    ]);
    expect(view.text).toBe("report: the blind pass found nothing");
  });

  it("a tool output's credential is redacted before the cap cuts it", () => {
    // The credentialed-URL rule holds per piece: the redaction runs on
    // the full tool output first, so the capped head can only carry
    // already-redacted text — no scheme://user fragment without its @.
    const raw = `head https://user:secretpw@forge.invalid/x ${"y".repeat(TOOL_OUTPUT_CAP)}`;
    const view = composeTranscriptView([
      {
        role: "tool",
        at: 0,
        name: "bash",
        status: "completed",
        input: "",
        output: raw,
      },
    ]);
    expect(view.text).not.toContain("https://user");
    expect(view.text).not.toContain("secretpw");
    expect(view.text).toContain("forge.invalid/x");
  });

  it("a huge tool piece is capped to its own budget, not the view's", () => {
    const view = composeTranscriptView([
      {
        role: "tool",
        at: 0,
        name: "bash",
        status: "completed",
        input: '{"command":"' + "z".repeat(5000) + '"}',
        output: "y".repeat(5000),
      },
    ]);
    // Input line under TOOL_INPUT_CAP, output line under TOOL_OUTPUT_CAP:
    // one tool cannot eat the view and strand every older turn.
    const inputLine = /    input: .*/.exec(view.text)?.[0] ?? "";
    const outputLine = /    output: .*/.exec(view.text)?.[0] ?? "";
    expect(Buffer.byteLength(inputLine, "utf8")).toBeLessThanOrEqual(
      TOOL_INPUT_CAP + 32,
    );
    expect(Buffer.byteLength(outputLine, "utf8")).toBeLessThanOrEqual(
      TOOL_OUTPUT_CAP + 32,
    );
    expect(view.text).toContain("[cut at the page's cap]");
  });

  it("latest carries the newest turn's first line, capped for the glance", () => {
    const view = composeTranscriptView([
      { role: "user", at: 0, text: "prompt" },
      {
        role: "tool",
        at: 0,
        name: "bash",
        status: "running",
        input: '{"command":"long build"}',
        output: "",
      },
    ]);
    expect(view.latest).toBe("tool bash — running");
    const view2 = composeTranscriptView([
      { role: "assistant", at: 0, text: "y".repeat(500) },
    ]);
    // The glance stays short even when the newest line is huge.
    expect(Buffer.byteLength(view2.latest ?? "", "utf8")).toBeLessThanOrEqual(
      SESSION_LOG_GLANCE_CAP,
    );
  });
});

// ---------------------------------------------------------------------------
// The live session ledger
// ---------------------------------------------------------------------------

/** One journaled start record for the ledger's unit fixtures. */
