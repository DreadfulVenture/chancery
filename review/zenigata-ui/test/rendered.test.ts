/**
 * The rendered wall (DV-632): the composed view the app actually
 * renders, asserted as output — not the helpers' units. Response A
 * renders the wall; response B swaps it; every assertion reads what a
 * browser would show. The pre-fix poll rendered once and dropped every
 * later response, so each swap assertion here is red against that code
 * by construction: the frozen header stamp, the frozen elapsed chip,
 * and the stale glance line were exactly the regression DV-632
 * captured.
 *
 * The harness is the app's own pattern (lit rendered into the test
 * document, the same templates the browser bundle carries) driven
 * through the real StatusPageApp's poll loop.
 */

import { describe, expect, it, vi } from "vitest";
import { StatusPageApp, type PageEnvironment } from "../src/client/app.js";
import {
  FinishNotifier,
  type NotificationSink,
  type SeenStore,
} from "../src/notifier.js";
import type { PageData } from "../src/page-feed.js";

/** The wall's own minute: A renders it, B is one cadence later. */
const A_RENDERED_AT = "2026-12-02T01:59:23.000Z";
const B_RENDERED_AT = "2026-12-02T02:04:23.000Z";
const STARTED_AT_MS = Date.parse(A_RENDERED_AT) - 931_000; // 15m31s before A

const page = (renderedAt: string, over: Partial<PageData> = {}): PageData => ({
  renderedAt,
  uptime: {
    startedAt: "2026-12-01T21:00:00.000Z",
    uptimeSeconds: 17963,
    listenPort: 8471,
    adapterUrl: "http://adapter.invalid",
  },
  adapterReachable: true,
  forgeUrl: "https://forge.invalid",
  log: [],
  sessions: [
    {
      eventId: "evt-380",
      repo: "acme/widget",
      pr: 380,
      eventKind: "review_requested",
      requester: "example-user",
      commentId: "c-380",
      stage: "review",
      acceptedAt: "2026-12-02T01:43:00.000Z",
      lastActivityAt:
        renderedAt === A_RENDERED_AT
          ? "2026-12-02T01:50:00.000Z" // 9m23s before A
          : "2026-12-02T02:01:00.000Z", // 3m23s before B
      startedAtMs: STARTED_AT_MS,
      sessionId: "sess-380",
      log:
        renderedAt === A_RENDERED_AT
          ? {
              state: "found",
              text: "[20:58:19] reviewer: drafting the context",
              truncated: false,
              latest: "[20:58:19] reviewer: drafting the context",
            }
          : {
              state: "found",
              text: "[20:58:19] reviewer: drafting the context\n\n[21:03:40] reviewer: posted the review",
              truncated: false,
              latest: "[21:03:40] reviewer: posted the review",
            },
    },
  ],
  droppedStarts: { count: 0, starts: [] },
  runs: [],
  pendingReviews: null,
  config: {
    listenPort: 0,
    allowedLogins: 1,
    retryPolicy: "never",
    reviewTimeoutSeconds: 1800,
    turnPollSeconds: 3,
    turnBudgetSeconds: 900,
    agent: "zenigata-reviewer",
  },
  ...over,
});

const silentSink = (): NotificationSink => ({
  supported: () => true,
  permission: () => "granted",
  request: async () => "granted",
  deliver: () => true,
});

const noopStore = (): SeenStore => {
  const held = new Set<string>();
  return {
    read: () => [...held],
    write: (ids) => {
      held.clear();
      for (const id of ids) held.add(id);
    },
  };
};

/**
 * The app booted on a scripted fetchPage: one poll per response, in
 * order — a later poll takes the next response, and a poll past the
 * list holds the last one.
 */
const booted = async (
  responses: Array<PageData>,
): Promise<{ container: HTMLElement; app: StatusPageApp }> => {
  const container = document.createElement("div");
  document.body.appendChild(container);
  let served = 0;
  const a = new StatusPageApp(
    container,
    {
      fetchPage: vi.fn<PageEnvironment["fetchPage"]>(() =>
        Promise.resolve(responses[Math.min(served++, responses.length - 1)]!),
      ),
      notifier: new FinishNotifier(noopStore(), silentSink()),
    },
    30_000,
  );
  await a.poll();
  return { container, app: a };
};

/** The composed view's text, whitespace-flattened for assertions. */
const flat = (el: Element | null): string =>
  (el?.textContent ?? "").replace(/\s+/g, " ");

describe("the rendered wall takes each response whole (DV-632)", () => {
  it("the initial render reads response A: stamp, elapsed chip, relative stamps, glance, log body", async () => {
    const { container } = await booted([page(A_RENDERED_AT)]);
    // The refreshed stamp is the response's renderedAt.
    expect(container.querySelector("header > p.muted")?.textContent).toBe(
      `refreshed ${A_RENDERED_AT}`,
    );
    // The running row's chip recomputes against that stamp: 15m31s of
    // elapsed, not a frozen boot value.
    const chip = [...container.querySelectorAll("tbody .chip.ok")].find((c) =>
      (c.textContent ?? "").startsWith("running"),
    );
    expect(chip?.textContent).toBe("running 15m 31s");
    // The relative stamps carry the same response's moment.
    const stamps = [...container.querySelectorAll("td span[title]")].map(
      (s) => s.textContent,
    );
    expect(stamps).toContain("16m ago"); // accepted at 01:43:00
    expect(stamps).toContain("9m ago"); // last activity at 01:50:00
    // The glance line is the live row's own newest activity.
    expect(
      container.querySelector("td:last-child .muted.small")?.textContent,
    ).toBe("[20:58:19] reviewer: drafting the context");
    // The keyed block's body filled from the same response — the
    // formatter splits each turn into stamp, role, and prose spans, so
    // the assertion reads the flattened text.
    const body = container.querySelector("details[data-log-session] .log-body");
    expect(flat(body)).toContain("[20:58:19] reviewer drafting the context");
    expect(flat(body)).not.toContain("[21:03:40]");
  });

  it("the post-poll swap reads response B: the stamp, the elapsed, the glance, the body all move", async () => {
    const { container, app } = await booted([
      page(A_RENDERED_AT),
      page(B_RENDERED_AT),
    ]);
    await app.poll();
    // The stamp took B's renderedAt — the 37-minute-stale header is
    // the regression this line pins.
    expect(container.querySelector("header > p.muted")?.textContent).toBe(
      `refreshed ${B_RENDERED_AT}`,
    );
    expect(
      container.querySelector("header > p.muted")?.textContent,
    ).not.toContain(A_RENDERED_AT);
    // The elapsed recomputed: five minutes later, five minutes older.
    const chip = [...container.querySelectorAll("tbody .chip.ok")].find((c) =>
      (c.textContent ?? "").startsWith("running"),
    );
    expect(chip?.textContent).toBe("running 20m 31s");
    // The relative stamps re-stamped against B: the row is not the
    // byte-identical capture DV-632 held for five minutes.
    const stamps = [...container.querySelectorAll("td span[title]")].map(
      (s) => s.textContent,
    );
    expect(stamps).toContain("21m ago"); // accepted at 01:43:00
    expect(stamps).toContain("3m ago"); // last activity at 02:01:00
    // The glance re-stamped: the fresh activity, not the 20:58 era.
    expect(
      container.querySelector("td:last-child .muted.small")?.textContent,
    ).toBe("[21:03:40] reviewer: posted the review");
    // The session-log fragment re-stamped the same way.
    expect(
      flat(container.querySelector("details[data-log-session] .log-body")),
    ).toContain("[21:03:40] reviewer posted the review");
  });

  it("the swap renders around the reader: open state, pin state, and the reading line survive", async () => {
    const { container, app } = await booted([
      page(A_RENDERED_AT),
      page(B_RENDERED_AT),
    ]);
    const block = container.querySelector<HTMLDetailsElement>(
      "details[data-log-session]",
    )!;
    block.open = true;
    const pin = block.querySelector<HTMLInputElement>(".log-pin-box")!;
    pin.checked = false;
    await app.poll();
    expect(container.querySelector("details[data-log-session]")).toBe(block);
    expect(block.open).toBe(true);
    expect(pin.checked).toBe(false);
    // One box, B's content: replaced in place, never appended beside.
    expect(block.querySelectorAll(".transcript-body")).toHaveLength(1);
    expect(flat(block.querySelector(".log-body"))).toContain(
      "[21:03:40] reviewer posted the review",
    );
  });

  it("the stale guard made visible: a late older response never regresses the wall", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    let releaseStale: ((value: PageData) => void) | undefined;
    const staleAnswer = new Promise<PageData>((resolve) => {
      releaseStale = resolve;
    });
    const a = new StatusPageApp(
      container,
      {
        fetchPage: vi
          .fn<PageEnvironment["fetchPage"]>()
          // Poll 1 hangs, holding the stale A from the earlier cadence.
          .mockImplementationOnce(() => staleAnswer)
          // Poll 2 answers with B and swaps the wall.
          .mockResolvedValue(page(B_RENDERED_AT)),
        notifier: new FinishNotifier(noopStore(), silentSink()),
      },
      30_000,
    );
    const first = a.poll();
    await a.poll();
    expect(container.querySelector("header > p.muted")?.textContent).toBe(
      `refreshed ${B_RENDERED_AT}`,
    );
    // Poll 1's answer finally lands — older than what the wall shows.
    releaseStale?.(page(A_RENDERED_AT));
    await first;
    // The wall is still B's: the epoch dropped the late older response.
    expect(container.querySelector("header > p.muted")?.textContent).toBe(
      `refreshed ${B_RENDERED_AT}`,
    );
    expect(
      container.querySelector("td:last-child .muted.small")?.textContent,
    ).toBe("[21:03:40] reviewer: posted the review");
  });
});

describe("the wall's keyed rows (DV-632's review)", () => {
  const wallSession = (
    over: Partial<PageData["sessions"][number]> = {},
  ): PageData["sessions"][number] => ({
    eventId: "evt-380",
    repo: "acme/widget",
    pr: 380,
    eventKind: "review_requested",
    requester: "example-user",
    commentId: "c-380",
    stage: "review",
    acceptedAt: "2026-12-02T01:43:00.000Z",
    lastActivityAt: "2026-12-02T01:50:00.000Z",
    startedAtMs: STARTED_AT_MS,
    sessionId: "sess-380",
    log: {
      state: "found",
      text: "[20:58:19] reviewer: drafting the context",
      truncated: false,
      latest: "[20:58:19] reviewer: drafting the context",
    },
    ...over,
  });

  const failedRun = (
    ts: string,
    pr: number,
    transcriptText: string,
  ): PageData["runs"][number] => ({
    ts,
    repo: "acme/widget",
    pr,
    outcome: "failed",
    verdict: null,
    phases: [],
    wallSeconds: 60,
    failure: { stage: "review", message: "the review died" },
    sessionId: `sess-run-${pr}`,
    transcript: { state: "found", text: transcriptText, truncated: false },
  });

  it("a row above settling never hands its open block to the row below", async () => {
    const settled = wallSession({
      eventId: "evt-379",
      pr: 379,
      sessionId: "sess-379",
      log: {
        state: "found",
        text: "[20:40:00] reviewer: the older work",
        truncated: false,
        latest: "[20:40:00] reviewer: the older work",
      },
    });
    const standing = wallSession();
    const { container, app } = await booted([
      page(A_RENDERED_AT, { sessions: [settled, standing] }),
      page(B_RENDERED_AT, { sessions: [standing] }),
    ]);
    const block = container.querySelector<HTMLDetailsElement>(
      'details[data-log-session="sess-380"]',
    )!;
    block.open = true;
    await app.poll();
    // One block stands, and it is the element the reader opened: the
    // keyed identity kept it with its session. An unkeyed re-render
    // reuses the row-0 element for the surviving session — the block
    // below would inherit the position and none of the state.
    const blocks = container.querySelectorAll("details[data-log-session]");
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toBe(block);
    expect(block.getAttribute("data-log-session")).toBe("sess-380");
    expect(block.open).toBe(true);
  });

  it("a newer run inserting above never inherits the older run's open transcript", async () => {
    const older = failedRun(
      "2026-12-02T01:00:00.000Z",
      379,
      "the older run's transcript",
    );
    const newer = failedRun(
      "2026-12-02T02:00:00.000Z",
      380,
      "the newer run's transcript",
    );
    const { container, app } = await booted([
      page(A_RENDERED_AT, { sessions: [], runs: [older] }),
      page(B_RENDERED_AT, { sessions: [], runs: [newer, older] }),
    ]);
    const oldBlock = container.querySelector("details.transcript")!;
    oldBlock.open = true;
    await app.poll();
    const blocks = container.querySelectorAll("details.transcript");
    expect(blocks).toHaveLength(2);
    // The reader's block still holds the older run's transcript, open:
    // keyed identity, not position. Unkeyed, the insert re-patches the
    // row-0 element — the older run's opened block — with the newer
    // run's data, and the new run's transcript renders open.
    const oldAfter = [...blocks].find((b) =>
      (b.textContent ?? "").includes("the older run's transcript"),
    )!;
    expect(oldAfter).toBe(oldBlock);
    expect(oldAfter.open).toBe(true);
    const newBlock = [...blocks].find((b) =>
      (b.textContent ?? "").includes("the newer run's transcript"),
    )!;
    expect(newBlock.open).toBe(false);
  });

  it("a transient unavailable read holds the open block with the legible holding line", async () => {
    const unavailable = wallSession({
      log: { state: "unavailable" },
    });
    const { container, app } = await booted([
      page(A_RENDERED_AT),
      page(B_RENDERED_AT, { sessions: [unavailable] }),
      page(B_RENDERED_AT),
    ]);
    const block = container.querySelector<HTMLDetailsElement>(
      "details[data-log-session]",
    )!;
    block.open = true;
    // The failed read: the block stands, open, with the holding line.
    await app.poll();
    expect(container.querySelector("details[data-log-session]")).toBe(block);
    expect(block.open).toBe(true);
    expect(block.querySelector(".log-body")?.textContent).toContain(
      "the log could not be read right now",
    );
    expect(block.querySelectorAll(".transcript-body")).toHaveLength(0);
    // The next read answers again: the same block re-stamps its body.
    await app.poll();
    expect(container.querySelector("details[data-log-session]")).toBe(block);
    expect(block.open).toBe(true);
    expect(flat(block.querySelector(".log-body"))).toContain(
      "[20:58:19] reviewer drafting the context",
    );
    expect(block.querySelectorAll(".transcript-body")).toHaveLength(1);
  });
});
