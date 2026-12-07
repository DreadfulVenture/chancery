// The worktree family's scenarios, split from the flow suite (PRJ-582).

import { makeReviewRequested } from "../src/adapters/forge-double.js";
import { SessionDriver } from "../src/contracts/session.js";
import { REVIEW_SLOTS } from "../src/pipeline.js";
import { worktreeDirName } from "../src/review/git.js";
import {
  EVENT_TOKEN,
  happyScript,
  PR,
  REPO,
  intakeUrl,
  waitFor,
} from "./helpers.js";
import { describe, expect, it } from "vitest";
import { harness, runRecords } from "./flow-helpers.js";

describe("worktree naming", () => {
  it("keeps slug-colliding repos on distinct directories", () => {
    expect(worktreeDirName("acme/widget", 1)).toBe(
      worktreeDirName("acme/widget", 1),
    );
    expect(worktreeDirName("acme/widget", 1)).not.toBe(
      worktreeDirName("acme-widget", 1),
    );
    expect(worktreeDirName("acme/widget", 1)).toMatch(
      /^acme-widget-1-[0-9a-f]{8}$/,
    );
  });
});

describe("duplicate in-flight reviews", () => {
  it("12. skips a second review for the same repo#pr while the first runs", async () => {
    let releaseGate: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    let prompted = false;

    const h = await harness({
      script: happyScript(),
      wrapSessions: (inner: SessionDriver): SessionDriver => ({
        createSession: (d, a) => inner.createSession(d, a),
        prompt: async (sid, text) => {
          if (!prompted) {
            prompted = true;
            await gate;
          }
          return inner.prompt(sid, text);
        },
        readOutput: (sid) => inner.readOutput(sid),
        dispose: (sid) => inner.dispose(sid),
      }),
    });

    const first = makeReviewRequested({ repo: REPO, pr: PR });
    const duplicate = makeReviewRequested({ repo: REPO, pr: PR });
    const firstResponse = await h.source.postToIntake(
      intakeUrl(h),
      EVENT_TOKEN,
      first,
    );
    expect(firstResponse.status).toBe(202);
    // The first review is parked inside its first prompt; fire the duplicate.
    const duplicateResponse = await h.source.postToIntake(
      intakeUrl(h),
      EVENT_TOKEN,
      duplicate,
    );
    expect(duplicateResponse.status).toBe(202);
    await h.handle.awaitSettled(duplicate.eventId);
    await new Promise((resolve) => setTimeout(resolve, 20));

    releaseGate?.();
    await h.handle.awaitSettled(first.eventId);

    expect(h.sessions.createdSessions).toHaveLength(1);
    const records = await runRecords(h);
    expect(records).toHaveLength(1);
  });
});

describe("review concurrency cap", () => {
  it("runs reviews up to the slot cap and queues the rest", async () => {
    const extra = Array.from({ length: 2 * REVIEW_SLOTS - 1 }, (_, i) => ({
      repo: REPO,
      pr: i + 2,
    }));
    const h = await harness({ script: happyScript(), extraPrs: extra });
    // Park every getPullRequest: each review body holds its semaphore
    // slot parked in the intake stage, so parkedGets is the number of
    // reviews running concurrently.
    const releaseGets = h.forge.parkGetPullRequests();

    const events = Array.from({ length: 2 * REVIEW_SLOTS }, (_, i) =>
      makeReviewRequested({ repo: REPO, pr: i + 1 }),
    );
    for (const event of events) {
      const response = await h.source.postToIntake(
        intakeUrl(h),
        EVENT_TOKEN,
        event,
      );
      expect(response.status).toBe(202);
    }

    // The slots fill; the remaining reviews queue and never reach the
    // forge while the slots are out.
    await waitFor(() => h.forge.parkedGets === REVIEW_SLOTS);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(h.forge.parkedGets).toBe(REVIEW_SLOTS);

    releaseGets();
    await Promise.all(
      events.map((event) => h.handle.awaitSettled(event.eventId)),
    );
    const records = await runRecords(h);
    expect(records).toHaveLength(events.length);
    for (const record of records) {
      expect((record as { outcome?: string }).outcome).toBe("posted");
    }
  });
});
