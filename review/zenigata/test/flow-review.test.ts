// The review family's scenarios, split from the flow suite (PRJ-582).

import {
  ForgeDouble,
  makeReviewRequested,
} from "../src/adapters/forge-double.js";
import type { ForgeAdapter } from "../src/contracts/forge.js";
import {
  addReviewWorktree,
  canonicalCloneDir,
  canonicalCloneDirName,
  ensureCanonicalClone,
} from "../src/canonical-clone.js";
import {
  EVENT_TOKEN,
  FAILED_REPLY,
  happyScript,
  PR,
  REPO,
  SEEDED_POSTED_BODY,
  expectGone,
  intakeUrl,
  postReviewEvent,
  waitFor,
} from "./helpers.js";
import { mkdtemp, mkdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  harness,
  fetchMetrics,
  runRecords,
  worktreeDir,
  listWorktrees,
} from "./flow-helpers.js";

describe("review flow", () => {
  it("1. dispatches one prompt and records the posted outcome the session reported", async () => {
    const h = await harness({ script: happyScript() });

    // The session posts its own review through the deployment's forge
    // tools; the double is seeded with what such a post leaves on the
    // forge, so the bookkeeping lookup has something to find.
    await h.forge.postReview({
      repo: REPO,
      pr: PR,
      expectedHeadSha: h.fixture.headSha,
      verdict: "REQUEST_CHANGES",
      body: "The case: two lines land and neither one says what it adds.",
      comments: [
        {
          path: "notes.md",
          line: 3,
          body: "Agent-generated:\n\nissue (blocking): 'added one' names nothing.",
        },
      ],
    });

    await postReviewEvent(h);

    // The pipeline dispatches one prompt and posts nothing itself; the
    // double's one posted review is the test's seed.
    expect(h.sessions.prompts).toHaveLength(1);
    const prompt = h.sessions.prompts[0]?.text ?? "";
    expect(prompt).toContain("Review pull request acme/widget#1");
    expect(prompt).toContain("review-status: posted");
    expect(h.forge.postedReviews).toHaveLength(1);

    const records = await runRecords(h);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      type: "review",
      repo: REPO,
      pr: PR,
      headSha: h.fixture.headSha,
      requester: "example-user",
      verdict: "REQUEST_CHANGES",
      inlineComments: 1,
      outcome: "posted",
    });
    // The humanize stage is the session's own flow now; the record
    // carries no pipeline-side humanizer accounting.
    expect(records[0]).not.toHaveProperty("humanizer");
    const phases = records[0]?.phases as Array<{
      phase: string;
      durationMs: number;
    }>;
    expect(phases.map((p) => p.phase)).toEqual([
      "intake",
      "git",
      "review",
      "bookkeeping",
    ]);
    for (const phase of phases) {
      expect(phase.durationMs).toBeGreaterThanOrEqual(0);
    }

    const metrics = await fetchMetrics(h);
    expect(metrics).toContain(
      `zenigata_reviews_total{repo="${REPO}",status="posted"} 1`,
    );
    expect(metrics).toContain(
      `zenigata_review_phase_seconds_count{phase="git"}`,
    );
    expect(metrics).toMatch(
      /zenigata_review_phase_seconds_sum\{phase="git"\} /,
    );

    // PRJ-382: the run keeps its session and worktree; the journal record
    // names both and stamps the settle moment, so the sweep can retire
    // them inside the window.
    expect(h.sessions.disposed).toHaveLength(0);
    await expect(stat(worktreeDir(h))).resolves.toBeDefined();
    const record = records[0] as Record<string, unknown>;
    expect(record.sessionId).toBe(h.sessions.createdSessions[0]?.sessionId);
    expect(record.worktreeDir).toBe(worktreeDir(h));
    expect(Number.isNaN(Date.parse(record.finishedAt as string))).toBe(false);
  });

  it("5. skips a disallowed requester with no session and no post", async () => {
    const h = await harness({
      script: happyScript(),
      allowedLogins: "someone-else",
    });

    await postReviewEvent(h, { requesterLogin: "stranger" });

    expect(h.forge.postedReviews).toHaveLength(0);
    expect(h.sessions.createdSessions).toHaveLength(0);
    const records = await runRecords(h);
    expect(records[0]).toMatchObject({ outcome: "skipped" });
    const metrics = await fetchMetrics(h);
    expect(metrics).toContain(
      `zenigata_reviews_total{repo="${REPO}",status="skipped"} 1`,
    );
  });

  it("6. skips a fork PR", async () => {
    const h = await harness({
      script: happyScript(),
      forgeOverrides: { isFork: true },
    });

    await postReviewEvent(h);

    expect(h.forge.postedReviews).toHaveLength(0);
    expect(h.sessions.createdSessions).toHaveLength(0);
    const records = await runRecords(h);
    expect(records[0]).toMatchObject({ outcome: "skipped" });
  });

  it("4. journals a mid-pipeline failure with the failing stage", async () => {
    const h = await harness({
      script: () => {
        throw new Error("agent runtime exploded");
      },
    });

    await postReviewEvent(h);

    const records = await runRecords(h);
    expect(records[0]).toMatchObject({
      outcome: "failed",
      failure: { stage: "review", message: "agent runtime exploded" },
    });
    const metrics = await fetchMetrics(h);
    expect(metrics).toContain(
      `zenigata_reviews_total{repo="${REPO}",status="failed"} 1`,
    );
  });

  it("13. settles a timed-out run as failed and records the failure", async () => {
    const h = await harness({
      script: happyScript(),
      // 3s rather than 1s: reaching the bookkeeping stage races real git
      // clone latency, and a loaded runner must not flake the deadline.
      // The assertions' meaning is unchanged: the deadline fires while
      // the bookkeeping lookup is parked.
      env: { ZENIGATA_REVIEW_TIMEOUT_SECONDS: "3" },
    });
    const releaseGate = h.forge.parkGetPostedReviews();

    const event = makeReviewRequested({ repo: REPO, pr: PR });
    const response = await h.source.postToIntake(
      intakeUrl(h),
      EVENT_TOKEN,
      event,
    );
    expect(response.status).toBe(202);

    // The session's one prompt completes with the status line, and the
    // bookkeeping lookup parks there; the deadline then fires while the
    // lookup is still in flight. The run resolves failed and journals
    // the failure.
    await waitFor(() => h.forge.parkedLookups === 1);
    await h.handle.awaitSettled(event.eventId);

    const records = await runRecords(h);
    expect(records[0]).toMatchObject({
      outcome: "failed",
      failure: { stage: "bookkeeping" },
    });
    const metrics = await fetchMetrics(h);
    expect(metrics).toContain(
      `zenigata_reviews_total{repo="${REPO}",status="failed"} 1`,
    );

    // Release the parked lookup: the abandoned body resumes into an
    // already-aborted signal, and the record count stays at one.
    releaseGate();
    await waitFor(() => h.forge.parkedLookups === 0);
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(await runRecords(h)).toHaveLength(1);
  });

  it("rejects a dash-leading ref before git runs", async () => {
    const h = await harness({
      script: happyScript(),
      forgeOverrides: { headRef: "-oProxyCommand=evil" },
    });

    await postReviewEvent(h);

    expect(h.forge.postedReviews).toHaveLength(0);
    expect(h.sessions.createdSessions).toHaveLength(0);
    expect(h.forge.postedFailures).toHaveLength(0);
    const records = await runRecords(h);
    expect(records[0]).toMatchObject({ outcome: "failed" });
  });

  it("rejects a cloneUrl with a disallowed scheme", async () => {
    const h = await harness({
      script: happyScript(),
      forgeOverrides: { cloneUrl: "ext::sh -c echo pwned" },
    });

    await postReviewEvent(h);

    expect(h.forge.postedReviews).toHaveLength(0);
    expect(h.sessions.createdSessions).toHaveLength(0);
    expect(h.forge.postedFailures).toHaveLength(0);
    const records = await runRecords(h);
    expect(records[0]).toMatchObject({ outcome: "failed" });
  });

  it("rejects an http cloneUrl before git runs (DV-279)", async () => {
    const h = await harness({
      script: happyScript(),
      forgeOverrides: {
        // Port 1 refuses immediately, so a guard miss would fail the git
        // stage in well under the review deadline.
        cloneUrl: "http://user:supersecrettoken@127.0.0.1:1/repo.git",
      },
    });

    await postReviewEvent(h);

    expect(h.forge.postedReviews).toHaveLength(0);
    expect(h.sessions.createdSessions).toHaveLength(0);
    expect(h.forge.postedFailures).toHaveLength(0);
    const records = await runRecords(h);
    expect(records[0]).toMatchObject({ outcome: "failed" });
    const failure = records[0]?.failure as
      | { stage?: string; message?: string }
      | undefined;
    // The allowlist is the security line for transports; http would ship
    // the adapter-composed credentials in cleartext, so the guard refuses
    // the scheme before any git argv forms.
    expect(failure?.stage).toBe("git");
    expect(failure?.message).toMatch(/cloneUrl scheme http: is not allowed/);
  });

  it("admits an https cloneUrl past the guard (DV-279)", async () => {
    const h = await harness({
      script: happyScript(),
      forgeOverrides: {
        cloneUrl: "https://user:supersecrettoken@127.0.0.1:1/repo.git",
      },
    });

    await postReviewEvent(h);

    // The guard admits the scheme, so the run reaches the git stage and
    // fails on the unreachable host, never on the allowlist.
    const records = await runRecords(h);
    expect(records[0]).toMatchObject({ outcome: "failed" });
    const failure = records[0]?.failure as
      | { stage?: string; message?: string }
      | undefined;
    expect(failure?.stage).toBe("git");
    expect(failure?.message).toMatch(/git clone .* failed:/);
    expect(failure?.message).not.toMatch(/scheme .* is not allowed/);
  });

  it("admits an ssh cloneUrl past the guard (DV-279)", async () => {
    const h = await harness({
      script: happyScript(),
      forgeOverrides: {
        cloneUrl: "ssh://user:supersecrettoken@127.0.0.1:1/repo.git",
      },
    });

    await postReviewEvent(h);

    const records = await runRecords(h);
    expect(records[0]).toMatchObject({ outcome: "failed" });
    const failure = records[0]?.failure as
      | { stage?: string; message?: string }
      | undefined;
    expect(failure?.stage).toBe("git");
    expect(failure?.message).toMatch(/git clone .* failed:/);
    expect(failure?.message).not.toMatch(/scheme .* is not allowed/);
  });

  it("redacts the cloneUrl when the URL parser rejects it", async () => {
    const h = await harness({
      script: happyScript(),
      // A space in the host makes new URL() throw; the parse-error
      // message embeds the raw cloneUrl and must not carry the token.
      forgeOverrides: { cloneUrl: "https://user:supersecrettoken@ho st/repo" },
    });

    await postReviewEvent(h);

    expect(h.forge.postedReviews).toHaveLength(0);
    expect(h.sessions.createdSessions).toHaveLength(0);
    expect(h.forge.postedFailures).toHaveLength(0);
    // The redaction holds in the journal record: the failure message
    // truncates only after the secrets are gone.
    const records = await runRecords(h);
    expect(records[0]).toMatchObject({ outcome: "failed" });
    const message = (records[0]?.failure as { message?: string } | undefined)
      ?.message;
    expect(message).not.toContain("supersecrettoken");
    expect(message).toMatch(/cloneUrl/);
  });

  it("completes the git stage over a stale worktree registration in the canonical clone", async () => {
    // The retry's log line is the observable for "fires only when needed".
    const infoLines: string[] = [];
    const h = await harness({
      script: happyScript(),
      logger: {
        info: (message) => infoLines.push(message),
        error: () => {},
      },
    });

    // An earlier run died between add and cleanup: the per-PR path is
    // registered in the canonical clone while its directory is gone.
    const cloneDir = canonicalCloneDir(h.stateDir, REPO);
    await ensureCanonicalClone({
      stateDir: h.stateDir,
      repo: REPO,
      cloneUrl: h.fixture.cloneUrl,
    });
    await addReviewWorktree({
      canonicalCloneDir: cloneDir,
      worktreeDir: worktreeDir(h),
      sha: h.fixture.headSha,
    });
    await rm(worktreeDir(h), { recursive: true, force: true });
    // The stale registration is the bug: the exact add the run performs
    // refuses the path until the clone drops the entry.
    await expect(
      addReviewWorktree({
        canonicalCloneDir: cloneDir,
        worktreeDir: worktreeDir(h),
        sha: h.fixture.headSha,
      }),
    ).rejects.toThrow(/missing but already registered worktree/);

    await postReviewEvent(h);

    // The pre-add prune cleared the entry: the review completed, the
    // deregister retry never fired. PRJ-382: the run keeps its fresh
    // worktree registered alongside the clone, so the sweep is what will
    // deregister and remove it.
    const records = await runRecords(h);
    expect(records[0]).toMatchObject({ outcome: "posted" });
    expect(
      infoLines.filter((line) => line.includes("deregistering and retrying")),
    ).toEqual([]);
    const registered = await listWorktrees(cloneDir);
    expect(registered).toHaveLength(2);
    expect(registered).toContain(worktreeDir(h));
    expect(
      registered.some((entry) => entry.includes(canonicalCloneDirName(REPO))),
    ).toBe(true);
    await expect(stat(worktreeDir(h))).resolves.toBeDefined();
  });

  it("surfaces a worktree add that fails through the deregister retry exactly as any stage failure", async () => {
    const infoLines: string[] = [];
    const h = await harness({
      script: happyScript(),
      // The clone can never hold this commit: the add fails, the belt
      // deregisters and repeats the add exactly once, and the retry's
      // failure surfaces as an ordinary git stage failure.
      forgeOverrides: { headSha: "e".repeat(40) },
      logger: {
        info: (message) => infoLines.push(message),
        error: () => {},
      },
    });

    await postReviewEvent(h);

    expect(h.forge.postedReviews).toHaveLength(0);
    expect(h.forge.postedFailures).toHaveLength(0);
    expect(h.sessions.createdSessions).toHaveLength(0);
    const records = await runRecords(h);
    expect(records[0]).toMatchObject({
      outcome: "failed",
      failure: {
        stage: "git",
        message: expect.stringContaining("e".repeat(40)),
      },
    });
    // The belt fired exactly once: one retry line, then the run settled.
    expect(
      infoLines.filter((line) => line.includes("deregistering and retrying")),
    ).toHaveLength(1);
    await expectGone(worktreeDir(h));
  });

  it("15. settles the run when the journal append fails", async () => {
    const h = await harness({ script: happyScript() });
    // The journal path is now a directory: every append fails with EISDIR.
    await mkdir(join(h.stateDir, "reviews.jsonl"));

    await postReviewEvent(h);

    // The run settled with its pre-journal outcome; the process survived.
    const metrics = await fetchMetrics(h);
    expect(metrics).toContain(
      `zenigata_reviews_total{repo="${REPO}",status="posted"} 1`,
    );
    await expect(h.journal()).rejects.toMatchObject({ code: "EISDIR" });
  });

  it("7. records failed with the reply's head when the final reply carries no status line", async () => {
    const h = await harness({
      script: [
        "I thought about the change a lot. Here is my opinion, but nothing posted.",
      ],
    });

    await postReviewEvent(h);

    const records = await runRecords(h);
    expect(records[0]).toMatchObject({
      outcome: "failed",
      failure: {
        stage: "bookkeeping",
        message: expect.stringContaining("no review-status line"),
      },
    });
    const message =
      (records[0]?.failure as { message?: string } | undefined)?.message ?? "";
    expect(message).toContain("Here is my opinion");
    // One prompt so far: the resume rides the rearm ledger, and this
    // scenario drives no drain pass.
    expect(h.sessions.prompts).toHaveLength(1);
  });

  it("8. records failed when the session reports the review failed", async () => {
    const h = await harness({ script: [FAILED_REPLY] });

    await postReviewEvent(h);

    const records = await runRecords(h);
    expect(records[0]).toMatchObject({
      outcome: "failed",
      failure: {
        stage: "bookkeeping",
        message: "the session reported the review failed",
      },
    });
    const metrics = await fetchMetrics(h);
    expect(metrics).toContain(
      `zenigata_reviews_total{repo="${REPO}",status="failed"} 1`,
    );
    // The lookup's tolerance on the failed path: nothing landed, so no
    // flag, no degenerate count, and the record stays thin.
    expect(metrics).not.toContain(
      `zenigata_degenerate_reviews_total{repo="${REPO}"}`,
    );
  });

  it("counts a degenerate post the session itself reported failed", async () => {
    const h = await harness({ script: [FAILED_REPLY] });
    await h.forge.postReview({
      repo: REPO,
      pr: PR,
      expectedHeadSha: h.fixture.headSha,
      verdict: "REQUEST_CHANGES",
      body: "",
      comments: [],
    });

    await postReviewEvent(h);

    // The session's own report is what settles the run; the degenerate
    // post it left behind rides the record as evidence and the counter,
    // and the failure names it.
    const records = await runRecords(h);
    expect(records[0]).toMatchObject({
      outcome: "failed",
      failure: {
        stage: "bookkeeping",
        message:
          "the landed review is degenerate: verdict REQUEST_CHANGES with an empty body and no inline comments",
      },
      verdict: "REQUEST_CHANGES",
      inlineComments: 0,
      body: "",
    });
    const metrics = await fetchMetrics(h);
    expect(metrics).toContain(
      `zenigata_reviews_total{repo="${REPO}",status="failed"} 1`,
    );
    expect(metrics).toContain(
      `zenigata_degenerate_reviews_total{repo="${REPO}"} 1`,
    );
    // The failed run posts nothing at an unmoved head; its response is
    // the chain's scheduled resume, not a comment.
    expect(h.forge.postedFailures).toHaveLength(0);
  });

  it("fails the run when the landed review carries no content", async () => {
    const h = await harness({ script: happyScript() });
    // The session "posted" through its forge tools and the forge held a
    // contentless verdict: an empty body and no inline comment give the
    // author nothing to address.
    await h.forge.postReview({
      repo: REPO,
      pr: PR,
      expectedHeadSha: h.fixture.headSha,
      verdict: "REQUEST_CHANGES",
      body: "",
      comments: [],
    });

    await postReviewEvent(h);

    const records = await runRecords(h);
    expect(records[0]).toMatchObject({
      outcome: "failed",
      failure: {
        stage: "bookkeeping",
        message: expect.stringContaining(
          "the landed review is degenerate: verdict REQUEST_CHANGES",
        ),
      },
    });
    // The landed shape stays on the failed record as the refusal's evidence.
    expect(records[0]).toMatchObject({
      verdict: "REQUEST_CHANGES",
      inlineComments: 0,
      body: "",
    });
    const metrics = await fetchMetrics(h);
    expect(metrics).toContain(
      `zenigata_reviews_total{repo="${REPO}",status="failed"} 1`,
    );
    expect(metrics).toContain(
      `zenigata_degenerate_reviews_total{repo="${REPO}"} 1`,
    );
    // The degenerate post stays on the forge — the bot removes nothing —
    // and the failed run posts nothing at an unmoved head: its response
    // is the chain's scheduled resume, not a comment.
    expect(h.forge.postedReviews).toHaveLength(1);
    expect(h.forge.postedFailures).toHaveLength(0);
  });

  it("counts a whitespace-only body as contentless", async () => {
    const h = await harness({ script: happyScript() });
    await h.forge.postReview({
      repo: REPO,
      pr: PR,
      expectedHeadSha: h.fixture.headSha,
      verdict: "REQUEST_CHANGES",
      body: "   \n",
      comments: [],
    });

    await postReviewEvent(h);

    const records = await runRecords(h);
    expect(records[0]).toMatchObject({
      outcome: "failed",
      failure: { stage: "bookkeeping" },
    });
    const metrics = await fetchMetrics(h);
    expect(metrics).toContain(
      `zenigata_degenerate_reviews_total{repo="${REPO}"} 1`,
    );
  });

  it("fails the run on an empty APPROVE with no comments", async () => {
    const h = await harness({ script: happyScript() });
    await h.forge.postReview({
      repo: REPO,
      pr: PR,
      expectedHeadSha: h.fixture.headSha,
      verdict: "APPROVE",
      body: "",
      comments: [],
    });

    await postReviewEvent(h);

    const records = await runRecords(h);
    expect(records[0]).toMatchObject({
      outcome: "failed",
      failure: {
        stage: "bookkeeping",
        message: expect.stringContaining("verdict APPROVE"),
      },
    });
  });

  it("keeps the run posted when the landed review carries content in either channel", async () => {
    // A body with no inline comments is a real review.
    const withBody = await harness({ script: happyScript() });
    await withBody.forge.postReview({
      repo: REPO,
      pr: PR,
      expectedHeadSha: withBody.fixture.headSha,
      verdict: "REQUEST_CHANGES",
      body: SEEDED_POSTED_BODY,
      comments: [],
    });
    await postReviewEvent(withBody);
    expect((await runRecords(withBody))[0]).toMatchObject({
      outcome: "posted",
    });

    // Inline comments with an empty body are a real review too.
    const withComments = await harness({ script: happyScript() });
    await withComments.forge.postReview({
      repo: REPO,
      pr: PR,
      expectedHeadSha: withComments.fixture.headSha,
      verdict: "REQUEST_CHANGES",
      body: "",
      comments: [
        {
          path: "notes.md",
          line: 3,
          body: "Agent-generated:\n\nissue (blocking): 'added one' names nothing.",
        },
      ],
    });
    await postReviewEvent(withComments);
    expect((await runRecords(withComments))[0]).toMatchObject({
      outcome: "posted",
    });
  });

  it("settles posted on a thin record when the lookup finds nothing", async () => {
    // The status line's word stands when the adapter answers no landed
    // review: the degenerate guard checks only content the lookup found.
    const h = await harness({ script: happyScript() });

    await postReviewEvent(h);

    const records = await runRecords(h);
    expect(records[0]).toMatchObject({ outcome: "posted" });
    expect(records[0]).not.toHaveProperty("verdict");
    expect(records[0]).not.toHaveProperty("body");
    const metrics = await fetchMetrics(h);
    expect(metrics).toContain(
      `zenigata_reviews_total{repo="${REPO}",status="posted"} 1`,
    );
    // The counter's HELP/TYPE lines render even with no series; the
    // series line is what a counted degenerate post adds.
    expect(metrics).not.toContain(
      `zenigata_degenerate_reviews_total{repo="${REPO}"}`,
    );
  });

  it("9. stages the material the harness holds in the one prompt", async () => {
    const h = await harness({
      script: happyScript(),
    });

    await postReviewEvent(h);

    const prompt = h.sessions.prompts[0]?.text ?? "";
    expect(prompt).toContain("Head feature @ ");
    expect(prompt).toContain("base main");
    expect(prompt).toContain("Title: add two lines");
    expect(prompt).toContain("a fixture pull request");
    // DV-626: the prompt no longer renders recalled corrections (the
    // server gateway is retired); it tells the session to recall the
    // repository's stored corrections through its own memory tools.
    expect(prompt).toContain("memory_memory_recall");
    expect(prompt).not.toContain("Corrections previously stored");
  });

  it("10. injects the persona from the override file, or the packaged default", async () => {
    const overridePath = join(
      await mkdtemp(join(tmpdir(), "zenigata-persona-")),
      "persona.md",
    );
    await writeFile(overridePath, "CUSTOM PERSONA MARKER\nsecond line\n");

    const overridden = await harness({
      script: happyScript(),
      personaFile: overridePath,
    });
    await postReviewEvent(overridden);
    expect(overridden.sessions.prompts[0]?.text).toContain(
      "CUSTOM PERSONA MARKER",
    );

    const defaulted = await harness({ script: happyScript() });
    await postReviewEvent(defaulted);
    // The packaged persona.md opens with this line.
    expect(defaulted.sessions.prompts[0]?.text).toContain(
      "# The inspector's report",
    );
  });

  it("schedules a held resume when a failed run's head moved mid-flight", async () => {
    const movedSha = "b".repeat(40);
    // The intake read returns the seeded shape; every later read — the
    // settle-time comparison — sees the moved head.
    const h = await harness({
      script: [FAILED_REPLY],
      wrapForge: (inner: ForgeDouble): ForgeAdapter => ({
        getPullRequest: async (repo, pr, opts) => {
          const shape = await inner.getPullRequest(repo, pr, opts);
          inner.setHead(repo, pr, movedSha);
          return shape;
        },
        getPostedReview: (repo, pr, headSha, opts) =>
          inner.getPostedReview(repo, pr, headSha, opts),
        getDiff: (repo, pr) => inner.getDiff(repo, pr),
        postReview: (review, opts) => inner.postReview(review, opts),
        postReply: (input) => inner.postReply(input),
        postFailureComment: (input) => inner.postFailureComment(input),
        clearReviewRequest: (repo, pr, opts) =>
          inner.clearReviewRequest(repo, pr, opts),
      }),
    });

    await postReviewEvent(h, { eventId: "evt-move" });

    // The failed run's chain schedules the resume with the de-bounce
    // hold and posts nothing itself; folding the new diff is the
    // resume's job (DV-703).
    const records = await runRecords(h);
    expect(records[0]).toMatchObject({ outcome: "failed" });
    expect(h.forge.postedFailures).toHaveLength(0);
    const journal = (await h.journal()) as Array<Record<string, unknown>>;
    const scheduled = journal.find(
      (line) => line.type === "rearm-scheduled",
    ) as Record<string, unknown> | undefined;
    expect(scheduled).toMatchObject({
      type: "rearm-scheduled",
      repo: REPO,
      pr: PR,
      originalEventId: "evt-move",
      resumeEventId: "rearm-evt-move-1",
      attempt: 1,
      headSha: h.fixture.headSha,
      failure: { stage: "bookkeeping" },
    });
    // The hold is the de-bounce window: ten minutes from the schedule.
    expect(Date.parse(scheduled?.holdUntil as string)).toBeGreaterThan(
      Date.now() + 9 * 60 * 1000,
    );
  });

  it("posts nothing when a failed run's head did not move", async () => {
    const h = await harness({ script: [FAILED_REPLY] });

    await postReviewEvent(h);

    const records = await runRecords(h);
    expect(records[0]).toMatchObject({ outcome: "failed" });
    expect(h.forge.postedFailures).toHaveLength(0);
  });

  it("reconciles as posted over a moved head when the review landed at the recorded head", async () => {
    const movedSha = "b".repeat(40);
    const h = await harness({
      script: [FAILED_REPLY],
      wrapForge: (inner: ForgeDouble): ForgeAdapter => ({
        getPullRequest: async (repo, pr, opts) => {
          const shape = await inner.getPullRequest(repo, pr, opts);
          inner.setHead(repo, pr, movedSha);
          return shape;
        },
        getPostedReview: (repo, pr, headSha, opts) =>
          inner.getPostedReview(repo, pr, headSha, opts),
        getDiff: (repo, pr) => inner.getDiff(repo, pr),
        postReview: (review, opts) => inner.postReview(review, opts),
        postReply: (input) => inner.postReply(input),
        postFailureComment: (input) => inner.postFailureComment(input),
        clearReviewRequest: (repo, pr, opts) =>
          inner.clearReviewRequest(repo, pr, opts),
      }),
    });
    // The session's post succeeded though the record went on to settle
    // failed (a bookkeeping refusal, or the deadline race lost to a late
    // bookkeeping): the forged review sits at the recorded head, and the
    // head moved afterwards.
    await h.forge.postReview({
      repo: REPO,
      pr: PR,
      expectedHeadSha: h.fixture.headSha,
      verdict: "REQUEST_CHANGES",
      body: SEEDED_POSTED_BODY,
      comments: [],
    });

    await postReviewEvent(h);

    const records = await runRecords(h);
    // The landed review at the run's head reconciles the run as posted
    // (DV-703): the session's failed report loses to the forge's truth,
    // and the run posts nothing.
    expect(records[0]).toMatchObject({
      outcome: "posted",
      reconciled: true,
      verdict: "REQUEST_CHANGES",
    });
    expect(h.forge.postedFailures).toHaveLength(0);
  });

  it("never takes the notice on a posted run, whatever the head did after", async () => {
    const movedSha = "b".repeat(40);
    const h = await harness({
      script: happyScript(),
      wrapForge: (inner: ForgeDouble): ForgeAdapter => ({
        getPullRequest: async (repo, pr, opts) => {
          const shape = await inner.getPullRequest(repo, pr, opts);
          inner.setHead(repo, pr, movedSha);
          return shape;
        },
        getPostedReview: (repo, pr, headSha, opts) =>
          inner.getPostedReview(repo, pr, headSha, opts),
        getDiff: (repo, pr) => inner.getDiff(repo, pr),
        postReview: (review, opts) => inner.postReview(review, opts),
        postReply: (input) => inner.postReply(input),
        postFailureComment: (input) => inner.postFailureComment(input),
        clearReviewRequest: (repo, pr, opts) =>
          inner.clearReviewRequest(repo, pr, opts),
      }),
    });
    // The session's own post, seeded before the event fires: the
    // bookkeeping lookup finds it under the intake-time head.
    await h.forge.postReview({
      repo: REPO,
      pr: PR,
      expectedHeadSha: h.fixture.headSha,
      verdict: "REQUEST_CHANGES",
      body: SEEDED_POSTED_BODY,
      comments: [],
    });

    await postReviewEvent(h);

    const records = await runRecords(h);
    expect(records[0]).toMatchObject({ outcome: "posted" });
    expect(h.forge.postedFailures).toHaveLength(0);
  });

  it("settles the run when the notice's post fails", async () => {
    const movedSha = "b".repeat(40);
    const h = await harness({
      script: [FAILED_REPLY],
      wrapForge: (inner: ForgeDouble): ForgeAdapter => ({
        getPullRequest: async (repo, pr, opts) => {
          const shape = await inner.getPullRequest(repo, pr, opts);
          inner.setHead(repo, pr, movedSha);
          return shape;
        },
        getPostedReview: (repo, pr, headSha, opts) =>
          inner.getPostedReview(repo, pr, headSha, opts),
        getDiff: (repo, pr) => inner.getDiff(repo, pr),
        postReview: (review, opts) => inner.postReview(review, opts),
        postReply: (input) => inner.postReply(input),
        postFailureComment: async () => {
          throw new Error("the forge refused the comment");
        },
      }),
    });

    await postReviewEvent(h);

    const records = await runRecords(h);
    expect(records[0]).toMatchObject({ outcome: "failed" });
    expect(h.forge.postedFailures).toHaveLength(0);
  });

  it("settles the run when the notice's settle-time read fails", async () => {
    let reads = 0;
    const h = await harness({
      script: [FAILED_REPLY],
      wrapForge: (inner: ForgeDouble): ForgeAdapter => ({
        getPullRequest: async (repo, pr, opts) => {
          reads += 1;
          if (reads > 1) {
            throw new Error("the PR read failed");
          }
          return inner.getPullRequest(repo, pr, opts);
        },
        getPostedReview: (repo, pr, headSha, opts) =>
          inner.getPostedReview(repo, pr, headSha, opts),
        getDiff: (repo, pr) => inner.getDiff(repo, pr),
        postReview: (review, opts) => inner.postReview(review, opts),
        postReply: (input) => inner.postReply(input),
        postFailureComment: (input) => inner.postFailureComment(input),
        clearReviewRequest: (repo, pr, opts) =>
          inner.clearReviewRequest(repo, pr, opts),
      }),
    });

    await postReviewEvent(h);

    const records = await runRecords(h);
    expect(records[0]).toMatchObject({ outcome: "failed" });
    expect(h.forge.postedFailures).toHaveLength(0);
  });
});
