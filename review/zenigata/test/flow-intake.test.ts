// The intake family's scenarios, split from the flow suite (PRJ-582).

import {
  makeReply,
  makeReviewRequested,
} from "../src/adapters/forge-double.js";
import { SessionDriver } from "../src/contracts/session.js";
import { MAX_BODY_BYTES } from "../src/http/intake.js";
import { EVENT_TOKEN, happyScript, PR, REPO, intakeUrl } from "./helpers.js";
import { once } from "node:events";
import net from "node:net";
import { describe, expect, it } from "vitest";
import { harness } from "./flow-helpers.js";

describe("intake auth and validation", () => {
  it("11. rejects a wrong token with 401 and an invalid event with 400", async () => {
    const h = await harness({ script: happyScript() });

    const wrongToken = await fetch(`${intakeUrl(h)}/v1/events`, {
      method: "POST",
      headers: {
        Authorization: "Bearer nope",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ kind: "review_requested" }),
    });
    expect(wrongToken.status).toBe(401);

    const noAuth = await fetch(`${intakeUrl(h)}/v1/events`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(noAuth.status).toBe(401);

    const invalid = await fetch(`${intakeUrl(h)}/v1/events`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${EVENT_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ kind: "star", eventId: "evt-x" }),
    });
    expect(invalid.status).toBe(400);

    const unparseable = await fetch(`${intakeUrl(h)}/v1/events`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${EVENT_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: "not json",
    });
    expect(unparseable.status).toBe(400);

    const health = await fetch(`${intakeUrl(h)}/healthz`);
    expect(health.status).toBe(200);
    expect(await health.text()).toBe("ok");
  });

  it("rejects a non-integer or non-positive pr with 400 on both event kinds", async () => {
    const h = await harness({ script: happyScript() });

    for (const pr of [1.5, 0, -1]) {
      const review = await fetch(`${intakeUrl(h)}/v1/events`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${EVENT_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(makeReviewRequested({ repo: REPO, pr })),
      });
      expect(review.status).toBe(400);

      const reply = await fetch(`${intakeUrl(h)}/v1/events`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${EVENT_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(makeReply({ repo: REPO, pr })),
      });
      expect(reply.status).toBe(400);
    }
  });

  it("rejects a repo outside owner/name with 400", async () => {
    const h = await harness({ script: happyScript() });

    for (const repo of ["no slash", "/leading", "trailing/", "a b/c", "a//b"]) {
      const response = await fetch(`${intakeUrl(h)}/v1/events`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${EVENT_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(makeReviewRequested({ repo })),
      });
      expect(response.status).toBe(400);
    }
  });

  it("answers 413 on an oversized body", async () => {
    const h = await harness({ script: happyScript() });

    const response = await fetch(`${intakeUrl(h)}/v1/events`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${EVENT_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ padding: "x".repeat(MAX_BODY_BYTES) }),
    });
    expect(response.status).toBe(413);
  });

  it("answers promptly when a client stops mid-upload", async () => {
    const h = await harness({ script: happyScript() });

    const socket = net.connect(h.handle.port, "127.0.0.1");
    await once(socket, "connect");
    socket.write(
      `POST /v1/events HTTP/1.1\r\nHost: 127.0.0.1\r\n` +
        `Authorization: Bearer ${EVENT_TOKEN}\r\n` +
        `Content-Type: application/json\r\nContent-Length: 1000\r\n\r\n` +
        `{"partial"`,
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    // Half-close: the body never completes, but the client can still read
    // the response. Without the close handler the body read never settles
    // and no response ever goes out.
    socket.end();
    const [data] = await once(socket, "data");
    expect(String(data)).toContain("400");
    socket.destroy();

    // The cut did not wedge the server.
    const health = await fetch(`${intakeUrl(h)}/healthz`);
    expect(health.status).toBe(200);
  });
});

describe("settled map pruning", () => {
  it("evicts the oldest settled entries past the cap and keeps the newest awaitable", async () => {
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
            // Park the first review in flight so every later event for
            // the same repo#pr settles as a skipped duplicate.
            await gate;
          }
          return inner.prompt(sid, text);
        },
        readOutput: (sid) => inner.readOutput(sid),
        dispose: (sid) => inner.dispose(sid),
      }),
    });

    const first = makeReviewRequested({ repo: REPO, pr: PR });
    const firstResponse = await h.source.postToIntake(
      intakeUrl(h),
      EVENT_TOKEN,
      first,
    );
    expect(firstResponse.status).toBe(202);

    const duplicates = Array.from({ length: 510 }, () =>
      makeReviewRequested({ repo: REPO, pr: PR }),
    );
    for (const duplicate of duplicates) {
      const response = await h.source.postToIntake(
        intakeUrl(h),
        EVENT_TOKEN,
        duplicate,
      );
      expect(response.status).toBe(202);
    }

    // Settled entries evict oldest-first past the cap: the earliest
    // duplicates are gone, the newest is still awaitable, and the parked
    // (never settled) first review survived the pruning.
    await expect(h.handle.awaitSettled(duplicates[0].eventId)).rejects.toThrow(
      /no accepted event/,
    );
    const last = duplicates[duplicates.length - 1].eventId;
    await expect(h.handle.awaitSettled(last)).resolves.toMatchObject({
      repo: REPO,
      pr: PR,
    });

    releaseGate?.();
    await h.handle.awaitSettled(first.eventId);
  }, 60_000);

  it("keeps pending entries past the cap until they settle", async () => {
    const h = await harness({ script: happyScript() });
    // Park every getPullRequest: the review semaphore queues everything
    // behind the parked slots, so all 505 events' settled entries stay
    // pending and none may be evicted by the cap.
    const releaseGets = h.forge.parkGetPullRequests();

    const events = Array.from({ length: 505 }, (_, i) =>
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

    // The oldest entry is still present (a pending entry over the cap is
    // never evicted, or the completion signal for running work is lost).
    let rejected = false;
    h.handle.awaitSettled(events[0].eventId).catch(() => {
      rejected = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(rejected).toBe(false);

    // The newest is present too.
    let lastRejected = false;
    h.handle.awaitSettled(events[504].eventId).catch(() => {
      lastRejected = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(lastRejected).toBe(false);

    // The work itself was never cancelled by pruning: releasing the gate
    // settles the first event normally.
    releaseGets();
    await h.handle.awaitSettled(events[0].eventId);
  }, 60_000);
});
