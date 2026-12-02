// The reply family's scenarios, split from the flow suite (PRJ-582).

import { makeReply } from "../src/adapters/forge-double.js";
import { canonicalCloneDirName } from "../src/canonical-clone.js";
import { ForgeAdapter } from "../src/contracts/forge.js";
import { SessionDriver } from "../src/contracts/session.js";
import {
  EVENT_TOKEN,
  SEEDED_POSTED_BODY,
  happyScript,
  PR,
  REPO,
  intakeUrl,
  postReviewEvent,
  waitFor,
  Harness,
} from "./helpers.js";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { harness, fetchMetrics, runRecords } from "./flow-helpers.js";

describe("reply flow operator speech", () => {
  it("renders the operator-speech sentence and names the reply's author", async () => {
    const h = await harness({
      seedPostedReview: true,
      script: (sessionId, index) => {
        // First session: the review. Second session: the answer.
        if (sessionId.endsWith("-1")) {
          return happyScript()[index] ?? "";
        }
        return JSON.stringify({
          answer: "Fair point; the verdict stands.",
        });
      },
      env: {
        ZENIGATA_HUMANS: "example-user, example-two",
      },
    });
    await postReviewEvent(h);
    const replyEvent = makeReply({
      repo: REPO,
      pr: PR,
      inReplyTo: "r1",
      authorLogin: "example-user",
      text: "why is this blocking? it is just a name",
    });
    const response = await h.source.postToIntake(
      intakeUrl(h),
      EVENT_TOKEN,
      replyEvent,
    );
    expect(response.status).toBe(202);
    await h.handle.awaitSettled(replyEvent.eventId);
    expect(h.forge.postedReplies).toHaveLength(1);

    // The answer prompt carries the same sentence the blind pass renders,
    // built by the same builder, and names the reply's author where the
    // reply is introduced (review 589, count 18599).
    const prompt = h.sessions.prompts.find((p) => p.sessionId.endsWith("-2"));
    expect(prompt?.text).toContain(
      "Operator speech: the forge names an author on every comment; " +
        "prose authored by example-user and example-two is the operator's own words",
    );
    expect(prompt?.text).toContain(
      "example-user replied to your review comment",
    );
  });

  it("names the author and renders no sentence without a humans list", async () => {
    const h = await harness({
      seedPostedReview: true,
      script: (sessionId, index) => {
        if (sessionId.endsWith("-1")) {
          return happyScript()[index] ?? "";
        }
        return JSON.stringify({
          answer: "Standing by the label.",
        });
      },
    });
    await postReviewEvent(h);
    const replyEvent = makeReply({
      repo: REPO,
      pr: PR,
      inReplyTo: "r1",
      authorLogin: "example-bot",
      text: "why is this blocking?",
    });
    const response = await h.source.postToIntake(
      intakeUrl(h),
      EVENT_TOKEN,
      replyEvent,
    );
    expect(response.status).toBe(202);
    await h.handle.awaitSettled(replyEvent.eventId);
    expect(h.forge.postedReplies).toHaveLength(1);

    const prompt = h.sessions.prompts.find((p) => p.sessionId.endsWith("-2"));
    // The author's name rides the answer prompt as context whatever the
    // lists carry; the rule renders only from the humans list.
    expect(prompt?.text).toContain(
      "example-bot replied to your review comment",
    );
    expect(prompt?.text).not.toContain("Operator speech:");
  });
});

describe("reply flow", () => {
  it("2. answers a reply in thread; the prompt states the session's own store", async () => {
    const h = await harness({
      seedPostedReview: true,
      script: (sessionId, index) => {
        // First session: the review. Second: the reply answer. The
        // session's memory_remember tool call runs at the runtime layer
        // (the runtime-compat harness's reply pass) — the unit double
        // scripts the answer text; the unit suite pins the prompts.
        if (sessionId.endsWith("-1")) {
          return happyScript()[index] ?? "";
        }
        return JSON.stringify({
          answer:
            "Fair point; I still stand by the label. The verdict does not move under questioning.",
        });
      },
    });

    await postReviewEvent(h);
    const replyEvent = makeReply({
      repo: REPO,
      pr: PR,
      inReplyTo: "r1",
      text: "why is this blocking? it is just a name",
    });
    const response = await h.source.postToIntake(
      intakeUrl(h),
      EVENT_TOKEN,
      replyEvent,
    );
    expect(response.status).toBe(202);
    await h.handle.awaitSettled(replyEvent.eventId);

    expect(h.forge.postedReplies).toHaveLength(1);
    expect(h.forge.postedReplies[0]).toMatchObject({
      repo: REPO,
      pr: PR,
      inReplyTo: "r1",
    });
    expect(h.forge.postedReplies[0]?.body).toContain("does not move");

    // The reply prompt quotes the posted review body, states the
    // allowed-author gate, and tells the session to store its durable
    // learning with its own memory tool (DV-626).
    const replyPrompt = h.sessions.prompts.find((p) =>
      p.sessionId.endsWith("-2"),
    );
    expect(replyPrompt?.text).toContain(SEEDED_POSTED_BODY);
    expect(replyPrompt?.text).toContain("why is this blocking");
    expect(replyPrompt?.text).toContain("memory_memory_remember");
    expect(replyPrompt?.text).toContain(
      "Their reply's login is in the allowed logins",
    );
    expect(h.sessions.createdSessions[1]?.metadata).toEqual({
      chancery_memory_writes: "allowed",
    });

    // The gateway is retired: no server-side write, no pipeline metric,
    // and the journal record names no learning.
    const records = await runRecords(h);
    expect(records[1]).toMatchObject({
      type: "reply",
      repo: REPO,
      pr: PR,
      author: "example-user",
      inReplyTo: "r1",
      outcome: "posted",
    });
    expect(records[1]?.learning).toBeUndefined();

    const metrics = await fetchMetrics(h);
    expect(metrics).toContain(`zenigata_replies_total{repo="${REPO}"} 1`);
    expect(metrics).not.toContain("zenigata_memory_observations_total");
  });

  it("answers an unknown inReplyTo with a no-record reply and no session", async () => {
    const h = await harness({ script: happyScript() });
    const replyEvent = makeReply({
      repo: REPO,
      pr: PR,
      inReplyTo: "nonexistent",
      text: "what?",
    });
    await h.source.postToIntake(intakeUrl(h), EVENT_TOKEN, replyEvent);
    await h.handle.awaitSettled(replyEvent.eventId);

    expect(h.forge.postedReplies).toHaveLength(1);
    expect(h.forge.postedReplies[0]?.body).toContain("no record");
    // The trigger sentence names the shipped re-fire set, not a single
    // stale promise: a forge re-request runs, and each forge delivery
    // is spend-gated.
    expect(h.forge.postedReplies[0]?.body).toContain(
      "Reviews fire on a forge review re-request. PR comments trigger nothing.",
    );
    expect(h.forge.postedReplies[0]?.body).toContain(
      "Each forge delivery runs at most once",
    );
    expect(h.sessions.createdSessions).toHaveLength(0);
    const records = await runRecords(h);
    expect(records[0]).toMatchObject({ type: "reply", outcome: "posted" });
  });

  it("16. answers a non-allowed author and tells it to store nothing", async () => {
    const h = await harness({
      seedPostedReview: true,
      script: (sessionId, index) => {
        if (sessionId.endsWith("-1")) {
          return happyScript()[index] ?? "";
        }
        return JSON.stringify({
          answer: "standing answer",
        });
      },
    });

    await postReviewEvent(h);
    const replyEvent = makeReply({
      repo: REPO,
      pr: PR,
      inReplyTo: "r1",
      authorLogin: "stranger",
    });
    await h.source.postToIntake(intakeUrl(h), EVENT_TOKEN, replyEvent);
    await h.handle.awaitSettled(replyEvent.eventId);

    // The answer still posts; the author gate the prompt states is the
    // only store gate now (DV-626): the pipeline decides it and the
    // prompt says it.
    expect(h.forge.postedReplies).toHaveLength(1);
    const replyPrompt = h.sessions.prompts.find((p) =>
      p.sessionId.endsWith("-2"),
    );
    expect(replyPrompt?.text).toContain("their words do not teach you");
    expect(replyPrompt?.text).toContain(
      "Their reply's login is NOT in the allowed logins",
    );
    // DV-626 review 22016: the decision rides the session's creation
    // metadata, so the plugin refuses the denied session's memory-write
    // calls at the client layer — prompt prose cannot bypass it.
    expect(h.sessions.createdSessions[1]?.metadata).toEqual({
      chancery_memory_writes: "denied",
    });
    const records = await runRecords(h);
    expect(records[1]).toMatchObject({ outcome: "posted" });
    const metrics = await fetchMetrics(h);
    expect(metrics).not.toContain("zenigata_memory_observations_total");
  });

  it("17. seats the answer session in the repo's canonical clone", async () => {
    const h = await harness({
      seedPostedReview: true,
      script: (sessionId, index) => {
        if (sessionId.endsWith("-1")) {
          return happyScript()[index] ?? "";
        }
        return JSON.stringify({ answer: "standing answer" });
      },
    });

    await postReviewEvent(h);
    const replyEvent = makeReply({ repo: REPO, pr: PR, inReplyTo: "r1" });
    await h.source.postToIntake(intakeUrl(h), EVENT_TOKEN, replyEvent);
    await h.handle.awaitSettled(replyEvent.eventId);

    // DV-626: the plugin stamps cwd off the session's own directory, so
    // the repo scoping the old server-side write carried by hand now
    // rides the seat: the answer session is created inside the repo's
    // persistent per-repo checkout.
    expect(h.sessions.createdSessions[1]?.directory).toContain(
      join("canonical-clones", canonicalCloneDirName(REPO)),
    );
    const records = await runRecords(h);
    expect(records[1]).toMatchObject({ outcome: "posted" });
  });

  it("17b. falls back to the state-directory seat when the repo seat fails", async () => {
    // DV-626 review 22014: the answer session always exists. The PR
    // lookup or the clone failing logs by name and the session seats the
    // bot's state directory — the shape the flow had before the clone
    // seat — and the reply posts anyway.
    const errorLines: string[] = [];
    let forgeCalls = 0;
    const h = await harness({
      seedPostedReview: true,
      script: (sessionId, index) => {
        if (sessionId.endsWith("-1")) {
          return happyScript()[index] ?? "";
        }
        return JSON.stringify({ answer: "standing answer" });
      },
      wrapForge: (inner: ForgeAdapter): ForgeAdapter => ({
        getPullRequest: (repo, pr, opts) => {
          forgeCalls += 1;
          if (forgeCalls > 1) {
            return Promise.reject(
              Object.assign(new Error("the forge is unreachable"), {
                status: 503,
              }),
            );
          }
          return inner.getPullRequest(repo, pr, opts);
        },
        getPostedReview: (repo, pr, sha, opts) =>
          inner.getPostedReview(repo, pr, sha, opts),
        getDiff: (repo, pr) => inner.getDiff(repo, pr),
        postReview: (review, opts) => inner.postReview(review, opts),
        postReply: (input) => inner.postReply(input),
        postFailureComment: (input) => inner.postFailureComment(input),
      }),
      logger: {
        info: () => {},
        error: (message) => errorLines.push(message),
      },
    });

    await postReviewEvent(h);
    const replyEvent = makeReply({ repo: REPO, pr: PR, inReplyTo: "r1" });
    await h.source.postToIntake(intakeUrl(h), EVENT_TOKEN, replyEvent);
    await h.handle.awaitSettled(replyEvent.eventId);

    // The answer posted from the state-directory seat, and the fallback
    // carried its name.
    expect(h.forge.postedReplies).toHaveLength(1);
    expect(h.sessions.createdSessions[1]?.directory).toBe(h.stateDir);
    expect(errorLines.some((line) => line.includes("repo seat for "))).toBe(
      true,
    );
    expect(
      errorLines.some((line) => line.includes("state directory seat")),
    ).toBe(true);
    const records = await runRecords(h);
    expect(records[1]).toMatchObject({ outcome: "posted" });
  });

  it("18. posts a failure reply and journals failed when the answer run times out", async () => {
    let releaseGate: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });

    const h = await harness({
      seedPostedReview: true,
      script: (sessionId, index) => {
        if (sessionId.endsWith("-1")) {
          return happyScript()[index] ?? "";
        }
        return JSON.stringify({ answer: "never reached" });
      },
      // Same 3s reasoning as scenario 13.
      env: { ZENIGATA_REVIEW_TIMEOUT_SECONDS: "3" },
      wrapSessions: (inner: SessionDriver): SessionDriver => ({
        createSession: (d, a) => inner.createSession(d, a),
        prompt: async (sid, text) => {
          if (sid.endsWith("-2")) {
            // Park the reply's first prompt past the deadline.
            await gate;
          }
          return inner.prompt(sid, text);
        },
        readOutput: (sid) => inner.readOutput(sid),
        dispose: (sid) => inner.dispose(sid),
      }),
    });

    await postReviewEvent(h);
    const replyEvent = makeReply({ repo: REPO, pr: PR, inReplyTo: "r1" });
    await h.source.postToIntake(intakeUrl(h), EVENT_TOKEN, replyEvent);
    // Resolves instead of hanging: the deadline settles the parked run.
    await h.handle.awaitSettled(replyEvent.eventId);

    expect(h.forge.postedReplies).toHaveLength(1);
    expect(h.forge.postedReplies[0]?.body).toContain("question stands");
    const records = await runRecords(h);
    expect(records[1]).toMatchObject({ type: "reply", outcome: "failed" });

    releaseGate?.();
    await waitFor(() => h.sessions.prompts.length >= 2);
    await new Promise((resolve) => setTimeout(resolve, 50));
    // The abandoned answer run landed nothing extra.
    expect(h.forge.postedReplies).toHaveLength(1);
  });

  it("19. caps an oversized reply text in the prompt", async () => {
    const longText = "x".repeat(4500) + "THE-TAIL-MARKER";
    const h = await harness({
      seedPostedReview: true,
      script: (sessionId, index) => {
        if (sessionId.endsWith("-1")) {
          return happyScript()[index] ?? "";
        }
        return JSON.stringify({ answer: "standing answer" });
      },
    });

    await postReviewEvent(h);
    const replyEvent = makeReply({
      repo: REPO,
      pr: PR,
      inReplyTo: "r1",
      text: longText,
    });
    await h.source.postToIntake(intakeUrl(h), EVENT_TOKEN, replyEvent);
    await h.handle.awaitSettled(replyEvent.eventId);

    const replyPrompt = h.sessions.prompts.find((p) =>
      p.sessionId.endsWith("-2"),
    );
    expect(replyPrompt?.text).toContain("[reply truncated]");
    expect(replyPrompt?.text).toContain("x".repeat(4000));
    expect(replyPrompt?.text).not.toContain("THE-TAIL-MARKER");
    expect(h.forge.postedReplies).toHaveLength(1);
  });

  it("20. treats a reply pointing at another PR's comment as unknown", async () => {
    const h = await harness({
      script: happyScript(),
      extraPrs: [{ repo: REPO, pr: 2 }],
    });

    await postReviewEvent(h);
    const replyEvent = makeReply({ repo: REPO, pr: 2, inReplyTo: "r1" });
    await h.source.postToIntake(intakeUrl(h), EVENT_TOKEN, replyEvent);
    await h.handle.awaitSettled(replyEvent.eventId);

    // The r1 record belongs to PR 1: no session was spent quoting its
    // body into the wrong thread, and the reply takes the no-record path.
    expect(h.sessions.createdSessions).toHaveLength(1);
    expect(h.forge.postedReplies).toHaveLength(1);
    expect(h.forge.postedReplies[0]).toMatchObject({ repo: REPO, pr: 2 });
    expect(h.forge.postedReplies[0]?.body).toContain("no record");
    expect(h.forge.postedReplies[0]?.body).not.toContain(SEEDED_POSTED_BODY);
  });

  it("skips a reply to a repository outside allowedRepos", async () => {
    const h = await harness({
      script: happyScript(),
      allowedRepos: "acme/widget",
    });

    const replyEvent = makeReply({
      repo: "other/repo",
      pr: 1,
      inReplyTo: "r1",
    });
    const response = await h.source.postToIntake(
      intakeUrl(h),
      EVENT_TOKEN,
      replyEvent,
    );
    expect(response.status).toBe(202);
    await h.handle.awaitSettled(replyEvent.eventId);

    // Skipped entirely: no session, no post, one journal record.
    expect(h.sessions.createdSessions).toHaveLength(0);
    expect(h.forge.postedReplies).toHaveLength(0);
    const records = await runRecords(h);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      type: "reply",
      repo: "other/repo",
      outcome: "skipped",
    });
    const metrics = await fetchMetrics(h);
    expect(metrics).toContain(`zenigata_replies_total{repo="other/repo"} 1`);
  });

  it("skips a replayed reply event while the first is in flight", async () => {
    let releaseGate: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    let parkedReplies = 0;

    const h = await harness({
      seedPostedReview: true,
      script: (sessionId, index) => {
        if (sessionId.endsWith("-1")) {
          return happyScript()[index] ?? "";
        }
        return JSON.stringify({ answer: "standing answer" });
      },
      wrapForge: (inner): ForgeAdapter => ({
        getPullRequest: (repo, pr, opts) =>
          inner.getPullRequest(repo, pr, opts),
        getDiff: (repo, pr) => inner.getDiff(repo, pr),
        getPostedReview: (repo, pr, head, opts) =>
          inner.getPostedReview(repo, pr, head, opts),
        postReview: (review, opts) => inner.postReview(review, opts),
        postReply: async (input) => {
          parkedReplies += 1;
          await gate;
          parkedReplies -= 1;
          return inner.postReply(input);
        },
        postFailureComment: (input) => inner.postFailureComment(input),
      }),
    });

    await postReviewEvent(h);
    const first = makeReply({
      repo: REPO,
      pr: PR,
      inReplyTo: "r1",
      text: "why?",
    });
    const firstResponse = await h.source.postToIntake(
      intakeUrl(h),
      EVENT_TOKEN,
      first,
    );
    expect(firstResponse.status).toBe(202);
    await waitFor(() => parkedReplies === 1);

    const replay = makeReply({
      repo: REPO,
      pr: PR,
      inReplyTo: "r1",
      text: "why?",
    });
    await h.source.postToIntake(intakeUrl(h), EVENT_TOKEN, replay);
    // The replay skips instead of queueing a second post behind the gate.
    await h.handle.awaitSettled(replay.eventId);
    expect(parkedReplies).toBe(1);

    releaseGate?.();
    await h.handle.awaitSettled(first.eventId);
    expect(h.forge.postedReplies).toHaveLength(1);
  });

  it("caps the reply queue and skips the excess with a journal record", async () => {
    let releaseGate: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    let parkedReplies = 0;

    const h = await harness({
      script: happyScript(),
      wrapForge: (inner): ForgeAdapter => ({
        getPullRequest: (repo, pr, opts) =>
          inner.getPullRequest(repo, pr, opts),
        getDiff: (repo, pr) => inner.getDiff(repo, pr),
        getPostedReview: (repo, pr, head, opts) =>
          inner.getPostedReview(repo, pr, head, opts),
        postReview: (review, opts) => inner.postReview(review, opts),
        postReply: async (input) => {
          parkedReplies += 1;
          await gate;
          parkedReplies -= 1;
          return inner.postReply(input);
        },
        postFailureComment: (input) => inner.postFailureComment(input),
      }),
    });

    await postReviewEvent(h);

    // Distinct threads: 4 run, 100 wait in the queue, the 105th skips.
    const events = Array.from({ length: 105 }, (_, i) =>
      makeReply({ repo: REPO, pr: PR, inReplyTo: `unknown-${i}`, text: "q" }),
    );
    for (const event of events) {
      const response = await h.source.postToIntake(
        intakeUrl(h),
        EVENT_TOKEN,
        event,
      );
      expect(response.status).toBe(202);
    }
    await waitFor(() => parkedReplies === 4);

    // The 105th reply skipped; its journal record is written before the
    // event settles.
    await h.handle.awaitSettled(events[104].eventId);
    const records = await runRecords(h);
    const skipped = records.filter(
      (record) => record.type === "reply" && record.outcome === "skipped",
    );
    expect(skipped).toHaveLength(1);

    releaseGate?.();
    await waitFor(() => h.forge.postedReplies.length === 104, 10_000);
  }, 30_000);

  it("indexes the bot's answer so a reply to it resolves in a two-turn thread", async () => {
    const h = await harness({
      seedPostedReview: true,
      script: (sessionId, index) => {
        if (sessionId.endsWith("-1")) {
          return happyScript()[index] ?? "";
        }
        if (sessionId.endsWith("-2")) {
          return JSON.stringify({ answer: "FIRST ANSWER BODY" });
        }
        return JSON.stringify({ answer: "SECOND ANSWER BODY" });
      },
    });

    await postReviewEvent(h);
    const first = makeReply({
      repo: REPO,
      pr: PR,
      inReplyTo: "r1",
      text: "why?",
    });
    await h.source.postToIntake(intakeUrl(h), EVENT_TOKEN, first);
    await h.handle.awaitSettled(first.eventId);

    // The journal carries the posted answer id and text.
    let records = await runRecords(h);
    expect(records[1]).toMatchObject({
      type: "reply",
      outcome: "posted",
      postedCommentId: "p1",
      body: "FIRST ANSWER BODY",
    });

    const second = makeReply({
      repo: REPO,
      pr: PR,
      inReplyTo: "p1",
      text: "and again?",
    });
    await h.source.postToIntake(intakeUrl(h), EVENT_TOKEN, second);
    await h.handle.awaitSettled(second.eventId);

    // The second reply resolved against the bot's answer: the prompt
    // quoted it, and the run answered instead of posting the no-record
    // text.
    expect(h.forge.postedReplies).toHaveLength(2);
    expect(h.forge.postedReplies[1]?.body).toBe("SECOND ANSWER BODY");
    const prompt = h.sessions.prompts.find((p) => p.sessionId.endsWith("-3"));
    expect(prompt?.text).toContain("FIRST ANSWER BODY");
    expect(prompt?.text).not.toContain("no record");

    // Re-read: the first read predates the second reply's journal write.
    records = await runRecords(h);
    const secondRecord = records[2];
    expect(secondRecord).toMatchObject({
      type: "reply",
      inReplyTo: "p1",
      postedCommentId: "p2",
    });
  });

  it("instructs the model to store its own learning plainly", async () => {
    const h = await harness({
      seedPostedReview: true,
      script: (sessionId, index) => {
        if (sessionId.endsWith("-1")) {
          return happyScript()[index] ?? "";
        }
        return JSON.stringify({ answer: "standing answer" });
      },
    });

    await postReviewEvent(h);
    const replyEvent = makeReply({ repo: REPO, pr: PR, inReplyTo: "r1" });
    await h.source.postToIntake(intakeUrl(h), EVENT_TOKEN, replyEvent);
    await h.handle.awaitSettled(replyEvent.eventId);

    const prompt = h.sessions.prompts.find((p) => p.sessionId.endsWith("-2"));
    // DV-626: the store is the session's own tool action, scoped by its
    // own seat; the prompt states the content's shape and keeps the
    // JSON out of it.
    expect(prompt?.text).toContain("memory_memory_remember");
    expect(prompt?.text).toContain(
      'source "fact" | "insight" | "decision" | "task"',
    );
    expect(prompt?.text).not.toContain(`Repo ${REPO}: `);
    expect(prompt?.text).toContain('"answer"');
    expect(prompt?.text).not.toContain('"learning"');
  });

  it("truncates an oversized answer before posting", async () => {
    const longAnswer = "a".repeat(9000) + "THE-TAIL-MARKER";
    const h = await harness({
      seedPostedReview: true,
      script: (sessionId, index) => {
        if (sessionId.endsWith("-1")) {
          return happyScript()[index] ?? "";
        }
        return JSON.stringify({ answer: longAnswer });
      },
    });

    await postReviewEvent(h);
    const replyEvent = makeReply({ repo: REPO, pr: PR, inReplyTo: "r1" });
    await h.source.postToIntake(intakeUrl(h), EVENT_TOKEN, replyEvent);
    await h.handle.awaitSettled(replyEvent.eventId);

    expect(h.forge.postedReplies).toHaveLength(1);
    const body = h.forge.postedReplies[0]?.body ?? "";
    expect(body.length).toBeLessThanOrEqual(
      8000 + "\n\n[answer truncated]".length,
    );
    expect(body).toContain("[answer truncated]");
    expect(body).not.toContain("THE-TAIL-MARKER");
  });
});

describe("json repair in the answer loop (PRJ-381)", () => {
  /** Transpose the valid `,\"` into the observed backslash-comma-quote form. */
  const transpose = (jsonText: string): string =>
    jsonText.replace(',\\"', '\\,"');

  const UNREPAIRABLE_ANSWER = '{ "answer": STANDING-NOTE }';

  const intendedAnswer = () => ({
    answer:
      'standing by the label: "the wording is thin," and the verdict holds.',
  });

  /** The review record's failed-attempt entries. */
  const failedDrafts = (
    record: Record<string, unknown>,
  ): Array<{
    stage?: string;
    attempt?: number;
    reply?: string;
    parseError?: string;
  }> =>
    record.failedDrafts as Array<{
      stage?: string;
      attempt?: number;
      reply?: string;
      parseError?: string;
    }>;

  /**
   * The one reply-session prompt count and texts, filtered from the
   * review pipeline's prompts.
   */
  const replyPrompts = (h: Harness, suffix: string) =>
    h.sessions.prompts.filter((p) => p.sessionId.endsWith(suffix));

  it("6. repairs a transposed answer output on attempt 0", async () => {
    const intended = JSON.stringify(intendedAnswer());
    const broken = transpose(intended);
    expect(() => JSON.parse(broken)).toThrow(/Bad escaped character/);
    const h = await harness({
      seedPostedReview: true,
      script: (sessionId, index) => {
        if (sessionId.endsWith("-1")) {
          return happyScript()[index] ?? "";
        }
        return index === 0 ? broken : intended;
      },
    });

    await postReviewEvent(h);
    const replyEvent = makeReply({ repo: REPO, pr: PR, inReplyTo: "r1" });
    await h.source.postToIntake(intakeUrl(h), EVENT_TOKEN, replyEvent);
    await h.handle.awaitSettled(replyEvent.eventId);

    expect(h.forge.postedReplies).toHaveLength(1);
    // The answer posted was parsed from the repaired output.
    expect(h.forge.postedReplies[0]?.body).toBe(intendedAnswer().answer);
    // One prompt only: no corrective retry for a repaired reply.
    expect(replyPrompts(h, "-2")).toHaveLength(1);
    const records = await runRecords(h);
    expect(records[1]).toMatchObject({
      type: "reply",
      outcome: "posted",
    });
    expect(
      (records[1] as Record<string, unknown>).failedDrafts,
    ).toBeUndefined();
  });

  it("7. re-prompts once for an unrepairable answer output, naming the parse error and the output head", async () => {
    const h = await harness({
      seedPostedReview: true,
      script: (sessionId, index) => {
        if (sessionId.endsWith("-1")) {
          return happyScript()[index] ?? "";
        }
        return index === 0
          ? UNREPAIRABLE_ANSWER
          : JSON.stringify(intendedAnswer());
      },
    });

    await postReviewEvent(h);
    const replyEvent = makeReply({ repo: REPO, pr: PR, inReplyTo: "r1" });
    await h.source.postToIntake(intakeUrl(h), EVENT_TOKEN, replyEvent);
    await h.handle.awaitSettled(replyEvent.eventId);

    expect(h.forge.postedReplies).toHaveLength(1);
    expect(h.forge.postedReplies[0]?.body).toBe(intendedAnswer().answer);
    const prompts = replyPrompts(h, "-2");
    expect(prompts).toHaveLength(2);
    const retryPrompt = prompts[1]?.text ?? "";
    expect(retryPrompt).toContain("failed validation");
    expect(retryPrompt).toContain("not valid JSON");
    // The head shows the model the text it actually sent.
    expect(retryPrompt).toContain("STANDING-NOTE");
    expect(retryPrompt).not.toContain("received undefined");
    const records = await runRecords(h);
    const drafts = failedDrafts(records[1] as Record<string, unknown>);
    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toMatchObject({
      stage: "answer",
      attempt: 0,
      reply: UNREPAIRABLE_ANSWER,
    });
    expect(drafts[0]?.parseError).toContain("not valid JSON");
  });

  it("8. posts the static failure reply on double answer failure and journals the raw outputs with the parse error", async () => {
    const errorLines: string[] = [];
    const h = await harness({
      seedPostedReview: true,
      script: (sessionId, index) => {
        if (sessionId.endsWith("-1")) {
          return happyScript()[index] ?? "";
        }
        return UNREPAIRABLE_ANSWER;
      },
      logger: {
        info: () => {},
        error: (message) => errorLines.push(message),
      },
    });

    await postReviewEvent(h);
    const replyEvent = makeReply({ repo: REPO, pr: PR, inReplyTo: "r1" });
    await h.source.postToIntake(intakeUrl(h), EVENT_TOKEN, replyEvent);
    await h.handle.awaitSettled(replyEvent.eventId);

    // The thread still gets the static failure text; only the thrown
    // text stops lying (naming the parse error, logged here).
    expect(h.forge.postedReplies).toHaveLength(1);
    expect(h.forge.postedReplies[0]?.body).toContain("The answer run failed");
    const failureLine = errorLines.find((line) =>
      line.includes("reply output failed validation twice"),
    );
    expect(failureLine).toContain("not valid JSON");
    expect(failureLine).not.toContain("received undefined");

    const records = await runRecords(h);
    expect(records[1]).toMatchObject({ type: "reply", outcome: "failed" });
    const drafts = failedDrafts(records[1] as Record<string, unknown>);
    expect(drafts).toHaveLength(2);
    expect(drafts[0]).toMatchObject({
      stage: "answer",
      attempt: 0,
      reply: UNREPAIRABLE_ANSWER,
    });
    expect(drafts[1]).toMatchObject({
      stage: "answer",
      attempt: 1,
      reply: UNREPAIRABLE_ANSWER,
    });
    for (const draft of drafts) {
      expect(draft.parseError).toContain("not valid JSON");
    }
  });
});
