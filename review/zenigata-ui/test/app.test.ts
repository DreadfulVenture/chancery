/**
 * The status page app's behavior: the poll loop, the full composed-view
 * swap every poll carries (DV-632), the surviving DOM state the swap
 * patches around (open, pin, scroll), and the page-level epoch that
 * drops a late older response — driven against fakes, the same modules
 * the browser bundle carries.
 */

import { describe, expect, it, vi } from "vitest";
import { StatusPageApp, type PageEnvironment } from "../src/client/app.js";
import {
  FinishNotifier,
  type FinishNotice,
  type NotificationSink,
  type SeenStore,
} from "../src/notifier.js";
import type { PageData } from "../src/page-feed.js";

const page = (over: Partial<PageData> = {}): PageData => ({
  renderedAt: "2026-11-16T11:00:00.000Z",
  uptime: {
    startedAt: "2026-11-16T09:00:00.000Z",
    uptimeSeconds: 7200,
    listenPort: 8471,
    adapterUrl: "http://adapter.invalid",
  },
  adapterReachable: true,
  forgeUrl: "https://forge.invalid",
  log: [],
  sessions: [],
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

const liveSession = (over: Partial<PageData["sessions"][number]> = {}) => ({
  eventId: "evt-live",
  repo: "acme/widget",
  pr: 1,
  eventKind: "review_requested",
  requester: "example-user",
  commentId: "c-1",
  stage: "review",
  acceptedAt: "2026-11-16T10:00:00.000Z",
  lastActivityAt: "2026-11-16T10:00:05.000Z",
  startedAtMs: 1_000,
  sessionId: "sess-live",
  log: {
    state: "found" as const,
    text: "old turns",
    truncated: false,
    latest: "old turns",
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

const app = (
  container: HTMLElement,
  env: Partial<PageEnvironment> = {},
  pollMs = 30_000,
): StatusPageApp =>
  new StatusPageApp(
    container,
    {
      fetchPage: vi
        .fn<PageEnvironment["fetchPage"]>()
        .mockResolvedValue(page()),
      notifier: new FinishNotifier(noopStore(), silentSink()),
      ...env,
    },
    pollMs,
  );

/** The header's refreshed stamp, as the shell rendered it. */
const refreshedStamp = (container: HTMLElement): string | undefined =>
  container.querySelector("header > p.muted")?.textContent;

describe("the poll loop", () => {
  it("one poll renders the page and consumes the notifications", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const delivered: FinishNotice[] = [];
    const sink: NotificationSink = {
      ...silentSink(),
      deliver: (notice) => {
        delivered.push(notice);
        return true;
      },
    };
    const notifier = new FinishNotifier(noopStore(), sink);
    const env: PageEnvironment = {
      fetchPage: vi.fn<PageEnvironment["fetchPage"]>().mockResolvedValue(
        page({
          runs: [
            {
              ts: "t",
              repo: "acme/widget",
              pr: 1,
              outcome: "posted",
              verdict: "APPROVE",
              phases: [],
              wallSeconds: 1,
            },
          ],
        }),
      ),
      notifier,
    };
    const a = app(container, env);
    await a.poll();
    expect(env.fetchPage).toHaveBeenCalledTimes(1);
    expect(delivered).toHaveLength(1);
    // The page rendered: the settled run's verdict chip is in the table.
    expect(container.querySelector("tbody .chip.ok")?.textContent).toBe(
      "APPROVE",
    );
  });

  it("a failed fetch leaves the page as it is, and the next poll retries", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    let fail = true;
    const env: PageEnvironment = {
      fetchPage: vi.fn<PageEnvironment["fetchPage"]>(() =>
        fail
          ? Promise.reject(new Error("the intake is unreachable"))
          : Promise.resolve(page()),
      ),
      notifier: new FinishNotifier(noopStore(), silentSink()),
    };
    const a = app(container, env);
    await a.poll();
    expect(container.textContent ?? "").toBe("");
    fail = false;
    await a.poll();
    expect(container.textContent).toContain("Nothing running right now.");
  });

  it("every poll swaps the whole composed view: the header stamp takes each response's renderedAt", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const a = app(container, {
      fetchPage: vi
        .fn<PageEnvironment["fetchPage"]>()
        .mockResolvedValueOnce(page({ renderedAt: "2026-11-16T11:00:00.000Z" }))
        .mockResolvedValueOnce(
          page({ renderedAt: "2026-11-16T11:00:30.000Z" }),
        ),
    });
    await a.poll();
    expect(refreshedStamp(container)).toContain("2026-11-16T11:00:00.000Z");
    await a.poll();
    expect(refreshedStamp(container)).toContain("2026-11-16T11:00:30.000Z");
  });

  it("open and pinned state survive the swap: the same block stands", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const a = app(container, {
      fetchPage: vi
        .fn<PageEnvironment["fetchPage"]>()
        .mockResolvedValue(page({ sessions: [liveSession()] })),
    });
    await a.poll();
    const block = container.querySelector("details[data-log-session]")!;
    block.open = true;
    const box = container.querySelector<HTMLInputElement>(".log-pin-box")!;
    box.checked = false;
    await a.poll();
    // lit patches the reused element: open state and pin state are DOM
    // state no template binds.
    expect(container.querySelector("details[data-log-session]")).toBe(block);
    expect(block.open).toBe(true);
    expect(
      container.querySelector<HTMLInputElement>(".log-pin-box")!.checked,
    ).toBe(false);
  });

  it("the swap fills each open log block's body and the footer control — replaced, never a second copy", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const a = app(container, {
      fetchPage: vi
        .fn<PageEnvironment["fetchPage"]>()
        .mockResolvedValue(page({ sessions: [liveSession()] })),
    });
    await a.poll();
    await a.poll();
    await a.poll();
    // One log box for the row, however many swaps ran — the duplicated
    // box was the bug this suite still pins (PRJ-568).
    expect(
      container.querySelectorAll("details[data-log-session] .log-body"),
    ).toHaveLength(1);
    expect(
      container
        .querySelector("details[data-log-session] .log-body")!
        .querySelectorAll(".transcript-body"),
    ).toHaveLength(1);
    expect(
      container.querySelector("details[data-log-session]")?.textContent,
    ).toContain("old turns");
    expect(container.querySelector(".notify-control")?.children).toHaveLength(
      1,
    );
  });

  it("the enable path re-renders the footer control in place, never a second copy", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    let permission: "granted" | "default" = "default";
    const sink = {
      ...silentSink(),
      permission: () => permission,
      request: async () => {
        permission = "granted";
        return permission;
      },
    };
    const a = app(container, {
      fetchPage: vi
        .fn<PageEnvironment["fetchPage"]>()
        .mockResolvedValue(page()),
      notifier: new FinishNotifier(noopStore(), sink),
    });
    await a.poll();
    const control = container.querySelector(".notify-control")!;
    expect(control.querySelector("button")?.textContent).toContain(
      "notifications off — turn on",
    );
    control.querySelector("button")!.click();
    // The gesture's async tail: request, then the control's re-render.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(control.querySelectorAll("button")).toHaveLength(0);
    expect(control.children).toHaveLength(1);
    expect(control.textContent).toContain("notifications on");
  });
});

describe("the swap's per-block behavior (PRJ-547's blocks ride the full swap)", () => {
  /** Boot the app with a live row, open its block, and return the handles. */
  const bootedWithOpenBlock = async (
    env: Partial<PageEnvironment> = {},
  ): Promise<{
    container: HTMLElement;
    app: StatusPageApp;
    block: HTMLDetailsElement;
  }> => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const a = app(container, {
      fetchPage: vi
        .fn<PageEnvironment["fetchPage"]>()
        .mockResolvedValue(page({ sessions: [liveSession()] })),
      ...env,
    });
    await a.poll();
    const block = container.querySelector("details[data-log-session]")!;
    block.open = true;
    return { container, app: a, block };
  };

  it("a collapsed block's body still re-stamps from the swap", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const a = app(container, {
      fetchPage: vi
        .fn<PageEnvironment["fetchPage"]>()
        .mockResolvedValueOnce(page({ sessions: [liveSession()] }))
        .mockResolvedValue(
          page({
            sessions: [
              liveSession({
                log: {
                  state: "found",
                  text: "fresh turn",
                  truncated: false,
                  latest: "fresh turn",
                },
              }),
            ],
          }),
        ),
    });
    await a.poll();
    const block = container.querySelector("details[data-log-session]")!;
    // Actually collapsed: the reader never opened it.
    expect(block.open).toBe(false);
    // No /log fetch rides the swap: the body takes the page feed's own
    // live row, collapsed or not.
    await a.poll();
    expect(block.open).toBe(false);
    expect(block.querySelector(".log-body")?.textContent).toContain(
      "fresh turn",
    );
  });

  it("a settled session's row and block leave the wall on the swap", async () => {
    const {
      container,
      app: a,
      block,
    } = await bootedWithOpenBlock({
      fetchPage: vi
        .fn<PageEnvironment["fetchPage"]>()
        .mockResolvedValueOnce(page({ sessions: [liveSession()] }))
        .mockResolvedValue(page({ sessions: [] })),
    });
    await a.poll();
    expect(
      container.querySelectorAll("details[data-log-session]"),
    ).toHaveLength(0);
    expect(block.isConnected).toBe(false);
    expect(container.textContent).toContain("Nothing running right now.");
  });

  /**
   * The swap renders a fresh log box every poll, so a per-instance
   * stub would die with the element it was written on. The scroll
   * surface is stubbed at Element.prototype instead: reads answer the
   * fixed scrollHeight, and every write is captured with the element it
   * landed on. The caller restores in its own finally.
   */
  const captureScrollWrites = (): {
    writes: Array<{ element: Element; value: number }>;
    restore: () => void;
  } => {
    const writes: Array<{ element: Element; value: number }> = [];
    const proto = Element.prototype as unknown as Record<
      string,
      PropertyDescriptor
    >;
    const scrollTop = Object.getOwnPropertyDescriptor(proto, "scrollTop");
    const scrollHeight = Object.getOwnPropertyDescriptor(proto, "scrollHeight");
    const restore = (): void => {
      Object.defineProperty(proto, "scrollTop", scrollTop!);
      Object.defineProperty(proto, "scrollHeight", scrollHeight!);
    };
    Object.defineProperty(proto, "scrollTop", {
      get() {
        return 0;
      },
      set(value: number) {
        writes.push({ element: this as Element, value });
      },
      configurable: true,
    });
    Object.defineProperty(proto, "scrollHeight", {
      get() {
        return 4242;
      },
      configurable: true,
    });
    return { writes, restore };
  };

  it("pinned, every swap's fresh box rides the tail; unpinned, the reading line carries over", async () => {
    const { app: a, block } = await bootedWithOpenBlock();
    const { writes, restore } = captureScrollWrites();
    try {
      await a.poll();
      // Pinned (the rendered default): the fresh box's scrollTop jumped
      // to its scrollHeight, on the box that is actually in the block.
      expect(writes).toEqual([
        { element: block.querySelector(".transcript-body")!, value: 4242 },
      ]);

      // Unpin: the swap carries the old box's scrollTop instead.
      const box = block.querySelector<HTMLInputElement>(".log-pin-box")!;
      box.checked = false;
      writes.length = 0;
      await a.poll();
      expect(writes).toEqual([
        { element: block.querySelector(".transcript-body")!, value: 0 },
      ]);
    } finally {
      restore();
    }
  });

  it("the pin holds through consecutive swaps, and the block never grows a second copy", async () => {
    const { app: a, block } = await bootedWithOpenBlock();
    const { restore } = captureScrollWrites();
    try {
      await a.poll();
      await a.poll();
      await a.poll();
      expect(block.querySelectorAll(".transcript-body")).toHaveLength(1);
      expect(block.querySelectorAll(".log-body")).toHaveLength(1);
      expect(block.textContent).toContain("old turns");
    } finally {
      restore();
    }
  });

  it("re-checking the pin jumps to the tail at once", async () => {
    const { block } = await bootedWithOpenBlock();
    const pre = block.querySelector<HTMLElement>(".transcript-body")!;
    Object.defineProperty(pre, "scrollHeight", {
      get: () => 4242,
      configurable: true,
    });
    const box = block.querySelector<HTMLInputElement>(".log-pin-box")!;
    box.checked = true;
    box.dispatchEvent(new Event("change", { bubbles: true }));
    expect(pre.scrollTop).toBe(4242);
  });
});

describe("the page-level epoch", () => {
  it("a late older response never renders over the fresher one", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    let releaseStale: ((value: PageData) => void) | undefined;
    const staleAnswer = new Promise<PageData>((resolve) => {
      releaseStale = resolve;
    });
    const fetchPage = vi
      .fn<PageEnvironment["fetchPage"]>()
      .mockImplementationOnce(() => staleAnswer)
      .mockResolvedValue(page({ renderedAt: "2026-11-16T11:01:00.000Z" }));
    const a = app(container, { fetchPage });
    // Two overlapping polls: the first hangs; the second answers and
    // swaps; the late first answer must never land.
    const first = a.poll();
    await a.poll();
    expect(refreshedStamp(container)).toContain("2026-11-16T11:01:00.000Z");
    releaseStale?.(page({ renderedAt: "2026-11-16T11:00:00.000Z" }));
    await first;
    expect(refreshedStamp(container)).toContain("2026-11-16T11:01:00.000Z");
    expect(refreshedStamp(container)).not.toContain("2026-11-16T11:00:00.000Z");
  });

  it("the guard drops only the stale render: its finish windows still consume", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const delivered: FinishNotice[] = [];
    const sink: NotificationSink = {
      ...silentSink(),
      deliver: (notice) => {
        delivered.push(notice);
        return true;
      },
    };
    let releaseStale: ((value: PageData) => void) | undefined;
    const staleAnswer = new Promise<PageData>((resolve) => {
      releaseStale = resolve;
    });
    const freshRun = {
      ts: "2026-11-16T11:00:10.000Z",
      repo: "acme/widget",
      pr: 9,
      outcome: "posted",
      verdict: "APPROVE",
      phases: [],
      wallSeconds: 1,
    };
    const fetchPage = vi
      .fn<PageEnvironment["fetchPage"]>()
      // Poll 1 hangs, holding the window with the fresh finish.
      .mockImplementationOnce(() => staleAnswer)
      // Poll 2 answers newer, carrying nothing new.
      .mockResolvedValue(page({ renderedAt: "2026-11-16T11:01:00.000Z" }));
    const a = app(container, {
      fetchPage,
      notifier: new FinishNotifier(noopStore(), sink),
    });
    const first = a.poll();
    await a.poll();
    releaseStale?.(page({ runs: [freshRun] }));
    await first;
    // The stale render lost the race, but its window landed: the
    // seen-state's own dedupe is what makes the overlap safe.
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.title).toBe("acme/widget#9");
  });
});
