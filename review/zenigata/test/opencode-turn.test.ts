// The turn barrier's pure read: turnOpen over message pages and job
// lists (PRJ-582 split from the opencode-client suite).

import { describe, expect, it } from "vitest";
import { turnOpen } from "../src/adapters/opencode.js";

describe("turnOpen", () => {
  const userMs = 1000;

  /** A 2.3.x-shaped subagent job, as the schema's Job.Subagent carries it. */
  const subagentJob = (status: string, childMs: number) => ({
    kind: "subagent",
    id: `job-${childMs}`,
    sessionID: "ses-fake-1",
    status,
    time: {
      started: childMs,
      completed: status === "running" ? undefined : childMs + 100,
    },
    childSessionID: "ses-child-1",
    agent: "reviewer-child",
    description: "the blind pass",
  });

  it("settles on the idle marker after the user item with no outstanding work", () => {
    expect(
      turnOpen(
        [
          { type: "idle", time: { created: userMs + 9000 } },
          { type: "user", time: { created: userMs } },
        ],
        [],
        userMs,
      ),
    ).toBeNull();
  });

  it("stays open while the turn runs and on a scheduled retry", () => {
    expect(
      turnOpen(
        [
          {
            type: "assistant",
            time: { created: userMs + 5000, completed: 100 },
            finish: "tool-calls",
          },
        ],
        [],
        userMs,
      ),
    ).not.toBeNull();
    expect(
      turnOpen(
        [
          {
            type: "assistant",
            time: { created: userMs + 5000, completed: 200 },
            finish: "error",
            retry: { attempt: 2 },
          },
        ],
        [],
        userMs,
      ),
    ).not.toBeNull();
  });

  it("a terminal-error assistant stands in for the idle marker", () => {
    expect(
      turnOpen(
        [
          {
            type: "assistant",
            time: { created: userMs + 5000, completed: 200 },
            error: { message: "boom" },
          },
        ],
        [],
        userMs,
      ),
    ).toBeNull();
  });

  it("a listed job keeps the turn open even with an idle marker present", () => {
    // The launch turn idled while the child is still out — the 2.3.x
    // early-settle shape.
    expect(
      turnOpen(
        [
          { type: "idle", time: { created: userMs + 9000 } },
          { type: "user", time: { created: userMs } },
        ],
        [subagentJob("running", userMs + 8000)],
        userMs,
      ),
    ).toMatch(/background work outstanding/);
  });

  it("a completed-but-unconsumed job keeps the turn open through the report race", () => {
    expect(
      turnOpen(
        [
          { type: "idle", time: { created: userMs + 9000 } },
          { type: "user", time: { created: userMs } },
        ],
        [subagentJob("completed", userMs + 8000)],
        userMs,
      ),
    ).toMatch(/background work outstanding/);
    expect(
      turnOpen(
        [
          { type: "idle", time: { created: userMs + 9000 } },
          { type: "user", time: { created: userMs } },
        ],
        [subagentJob("error", userMs + 8000)],
        userMs,
      ),
    ).toMatch(/background work outstanding/);
  });

  it("a delivered report newer than the newest idle keeps the turn open", () => {
    // The wake execution the report starts is still running.
    expect(
      turnOpen(
        [
          { type: "synthetic", time: { created: userMs + 9500 } },
          { type: "idle", time: { created: userMs + 9000 } },
          { type: "user", time: { created: userMs } },
        ],
        [],
        userMs,
      ),
    ).toMatch(/wake execution/);
  });

  it("settles once the wake's idle lands after the delivered report", () => {
    expect(
      turnOpen(
        [
          { type: "idle", time: { created: userMs + 12000 } },
          { type: "synthetic", time: { created: userMs + 9500 } },
          { type: "idle", time: { created: userMs + 9000 } },
          { type: "user", time: { created: userMs } },
        ],
        [],
        userMs,
      ),
    ).toBeNull();
  });

  it("ignores markers from before the queued user item", () => {
    expect(
      turnOpen([{ type: "idle", time: { created: userMs - 10 } }], [], userMs),
    ).toMatch(/no idle marker/);
  });
});
