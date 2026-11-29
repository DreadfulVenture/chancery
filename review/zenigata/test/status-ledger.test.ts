// The ledger family's scenarios, split from the status suite (PRJ-582).

import { makeReviewRequested } from "../src/adapters/forge-double.js";
import { LiveSessions } from "../src/status.js";
import { REPO } from "./helpers.js";
import { describe, expect, it } from "vitest";
import { ledgerClock, ledgerStart } from "./status-helpers.js";

describe("the live session ledger", () => {
  it("stamps the started moment once, at the first stage entry, and later entries never move it", () => {
    const clock = ledgerClock();
    const ledger = new LiveSessions(clock);
    const event = makeReviewRequested({ repo: REPO, pr: 9 });
    ledger.accept(event, ledgerStart(event.eventId), clock.now());

    // Parked: the row carries no started stamp — the queue has not let
    // go, and the page can claim nothing older than the accepted moment.
    const parked = ledger.viewsWithStartedAt();
    expect(parked).toHaveLength(1);
    expect(parked[0]?.stage).toBe("queued");
    expect(parked[0]?.startedAtMs).toBeUndefined();
    expect(parked[0]?.acceptedAt).toBe("2026-11-16T09:00:00.000Z");

    // The first stage entry stamps the transition out of the queue...
    clock.advance(60_000);
    ledger.markStage(event.eventId, "intake");
    expect(ledger.viewsWithStartedAt()[0]?.startedAtMs).toBe(1_060_000);

    // ...and a later entry moves the stage and the activity, never the
    // started stamp.
    clock.advance(30_000);
    ledger.markStage(event.eventId, "blind");
    const running = ledger.viewsWithStartedAt()[0];
    expect(running?.startedAtMs).toBe(1_060_000);
    expect(running?.stage).toBe("blind");
    expect(running?.lastActivityAt).toBe(new Date(1_090_000).toISOString());
  });

  it("views() — the machine contract's read — stays the pinned nine keys, no started stamp among them", () => {
    const clock = ledgerClock();
    const ledger = new LiveSessions(clock);
    const event = makeReviewRequested({ repo: REPO, pr: 9 });
    ledger.accept(event, ledgerStart(event.eventId), clock.now());
    ledger.markStage(event.eventId, "intake");

    const rows = ledger.views();
    expect(rows).toHaveLength(1);
    expect(Object.keys(rows[0] ?? {})).toEqual([
      "eventId",
      "repo",
      "pr",
      "eventKind",
      "requester",
      "commentId",
      "stage",
      "acceptedAt",
      "lastActivityAt",
    ]);
  });

  it("a stage mark for an unknown event id marks nothing, and a release empties the ledger", () => {
    const clock = ledgerClock();
    const ledger = new LiveSessions(clock);
    const event = makeReviewRequested({ repo: REPO, pr: 9 });
    ledger.accept(event, ledgerStart(event.eventId), clock.now());
    ledger.markStage("evt-unknown", "intake");
    expect(ledger.viewsWithStartedAt()[0]?.startedAtMs).toBeUndefined();
    ledger.release(event.eventId);
    expect(ledger.views()).toHaveLength(0);
  });

  it("markSession puts the reviewer session's id on the row — the page's log key, outside the machine contract (PRJ-538)", () => {
    const clock = ledgerClock();
    const ledger = new LiveSessions(clock);
    const event = makeReviewRequested({ repo: REPO, pr: 9 });
    ledger.accept(event, ledgerStart(event.eventId), clock.now());
    // Before the session exists the row carries none.
    expect(ledger.viewsWithStartedAt()[0]?.sessionId).toBeUndefined();
    ledger.markStage(event.eventId, "review");
    ledger.markSession(event.eventId, "ses-fake-1");
    expect(ledger.viewsWithStartedAt()[0]?.sessionId).toBe("ses-fake-1");
    // The machine contract's views stay pinned nine keys.
    expect(Object.keys(ledger.views()[0] ?? {})).toEqual([
      "eventId",
      "repo",
      "pr",
      "eventKind",
      "requester",
      "commentId",
      "stage",
      "acceptedAt",
      "lastActivityAt",
    ]);
    // A re-run's fresh session overwrites the id.
    ledger.markSession(event.eventId, "ses-fake-2");
    expect(ledger.viewsWithStartedAt()[0]?.sessionId).toBe("ses-fake-2");
  });

  it("a markSession for an unknown event id marks nothing", () => {
    const clock = ledgerClock();
    const ledger = new LiveSessions(clock);
    const event = makeReviewRequested({ repo: REPO, pr: 9 });
    ledger.accept(event, ledgerStart(event.eventId), clock.now());
    ledger.markSession("evt-unknown", "ses-fake-1");
    expect(ledger.viewsWithStartedAt()[0]?.sessionId).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// The status db projection
// ---------------------------------------------------------------------------
