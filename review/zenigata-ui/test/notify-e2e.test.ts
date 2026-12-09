/**
 * The notification flow's end to end (PRJ-590), through the page's real
 * boot: importing main.ts wires the BrowserNotificationSink, the
 * localStorage seen-state, the FinishNotifier, the StatusPageApp, and
 * hydratePage's footer control exactly as the browser bundle does, and
 * the suite drives that wiring with stubbed /page fetches and the real
 * 30s poll interval. Nothing in the flow is re-implemented here.
 *
 * jsdom has no Notification global, so each test installs a faithful
 * fake on the stubbed global: the constructor, the static permission,
 * and the promise-dialect requestPermission — the surface
 * notification-sink.ts types — recording every construction.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SEEN_KEY } from "../src/notifier.js";
import type { PageData } from "../src/page-feed.js";
import type { RunDraftsView } from "../src/run-data.js";

/** Every Notification the fake constructed during the current test. */
let constructed: Array<{ title: string; body?: string; tag?: string }> = [];

/**
 * The fake Notification global: the API surface notification-sink.ts
 * types — a constructor recording its instances, the static permission
 * the browser holds, and the promise-dialect requestPermission the
 * enable gesture rides. Granting is the browser's accept path: the
 * call resolves granted and the static permission moves with it.
 */
class FakeNotification {
  static permission: "granted" | "denied" | "default" = "default";
  static requestPermissionCalls = 0;

  static requestPermission(): Promise<"granted" | "denied" | "default"> {
    FakeNotification.requestPermissionCalls += 1;
    FakeNotification.permission = "granted";
    return Promise.resolve("granted");
  }

  readonly title: string;
  readonly body?: string;
  readonly tag?: string;

  constructor(title: string, options?: { body?: string; tag?: string }) {
    this.title = title;
    this.body = options?.body;
    this.tag = options?.tag;
    constructed.push({ title, body: options?.body, tag: options?.tag });
  }
}

/** A fresh finished run: the default window's finish, varied by pr. */
const postedRun = (over: Partial<RunDraftsView> = {}): RunDraftsView => ({
  ts: "2026-11-25T12:00:00.000Z",
  repo: "acme/widget",
  pr: 7,
  outcome: "posted",
  verdict: "APPROVE",
  phases: [],
  wallSeconds: 42,
  ...over,
});

const page = (runs: RunDraftsView[]): PageData => ({
  renderedAt: "2026-11-25T12:00:30.000Z",
  uptime: {
    startedAt: "2026-11-25T09:00:00.000Z",
    uptimeSeconds: 10830,
    listenPort: 8471,
    adapterUrl: "http://adapter.invalid",
  },
  adapterReachable: true,
  forgeUrl: "https://forge.invalid",
  log: [],
  sessions: [],
  droppedStarts: { count: 0, starts: [] },
  runs,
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
});

/** The /page window the stub serves; each test moves it directly. */
let servedRuns: RunDraftsView[];

const fetchPageFeed = vi.fn<(input: unknown) => Promise<Response>>(
  async (input: unknown) => {
    const url = String(input);
    if (url === "/page") {
      return new Response(JSON.stringify(page(servedRuns)), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    // No other fetch rides the flow: the poll swaps the page from its
    // own response (DV-632), and no /log/<session id> fetch exists.
    return new Response(null, { status: 404 });
  },
);

/**
 * The real boot: import main.ts against the stubbed world, then let the
 * boot poll's async tail settle on the fake clock.
 */
const bootThePage = async (): Promise<void> => {
  await import("../src/client/main.js");
  await vi.advanceTimersByTimeAsync(1);
};

/** One more real interval tick: the app's own 30s poll cadence. */
const nextPoll = async (): Promise<void> => {
  await vi.advanceTimersByTimeAsync(30_000);
};

/** The footer control's enable gesture, and its async re-render. */
const enable = async (): Promise<void> => {
  document.querySelector<HTMLButtonElement>(".notify-control button")!.click();
  await vi.advanceTimersByTimeAsync(1);
};

/** The seen-state the boot wrote into the browser's localStorage. */
const seenIds = (): string[] => {
  const raw = window.localStorage.getItem(SEEN_KEY);
  return raw === null ? [] : (JSON.parse(raw) as string[]);
};

describe("the notification flow end to end (PRJ-590)", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    constructed = [];
    FakeNotification.permission = "default";
    FakeNotification.requestPermissionCalls = 0;
    servedRuns = [];
    vi.stubGlobal("Notification", FakeNotification);
    vi.stubGlobal("fetch", fetchPageFeed);
    window.localStorage.clear();
    document.body.innerHTML = '<div id="app"></div>';
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("permission default: the control renders the off — turn on button", async () => {
    await bootThePage();
    const control = document.querySelector(".notify-control")!;
    expect(control.querySelector("button")?.textContent).toContain(
      "notifications off — turn on",
    );
    // Default asks for nothing on its own: no prompt has been raised.
    expect(FakeNotification.requestPermissionCalls).toBe(0);
    expect(constructed).toEqual([]);
  });

  it("the enable click: requestPermission runs, resolves granted, the control reads on", async () => {
    await bootThePage();
    await enable();
    expect(FakeNotification.requestPermissionCalls).toBe(1);
    expect(FakeNotification.permission).toBe("granted");
    const control = document.querySelector(".notify-control")!;
    expect(control.querySelector("button")).toBeNull();
    expect(control.textContent).toContain("notifications on");
  });

  it("permission granted, control on, a poll whose window carries a fresh finished run: a Notification constructs with the finish's title and body, and the page renders the run", async () => {
    await bootThePage();
    await enable();
    servedRuns = [postedRun()];
    await nextPoll();
    // The poll really consumed the window: the seen-state is the
    // browser's own localStorage record, and a silent notification
    // cannot pass as an unrun poll.
    expect(seenIds()).toEqual([
      "acme/widget#7@2026-11-25T12:00:00.000Z@posted",
    ]);
    expect(constructed).toEqual([
      {
        title: "acme/widget#7",
        body: "APPROVE",
        tag: "acme/widget#7@2026-11-25T12:00:00.000Z@posted",
      },
    ]);
    // The swap rendered what the notification consumed: the run's
    // verdict chip is in the runs table, the header stamp is the
    // response's renderedAt, and the control still reads on — the
    // poll's re-render carries the notifier state, never a reset to
    // the off button.
    expect(document.querySelector("tbody .chip.ok")?.textContent).toBe(
      "APPROVE",
    );
    expect(document.querySelector("header > p.muted")?.textContent).toContain(
      "2026-11-25T12:00:30.000Z",
    );
    expect(document.querySelector(".notify-control")?.textContent).toContain(
      "notifications on",
    );
    expect(document.querySelector(".notify-control button")).toBeNull();
  });

  it("the repeat poll of the same window does not double: the seen-state advanced", async () => {
    await bootThePage();
    await enable();
    servedRuns = [postedRun()];
    await nextPoll();
    await nextPoll();
    await nextPoll();
    expect(constructed).toHaveLength(1);
    // The advanced seen-state is the browser's own localStorage record.
    expect(seenIds()).toEqual([
      "acme/widget#7@2026-11-25T12:00:00.000Z@posted",
    ]);
    // The rendered wall keeps the run's row through the repeats, and
    // the control keeps its on state — consumption is not deletion.
    expect(document.querySelectorAll("tbody .chip.ok")).toHaveLength(1);
    expect(document.querySelector(".notify-control")?.textContent).toContain(
      "notifications on",
    );
  });

  it("a browser reload boots on the advanced seen-state: the same run re-served never re-notifies", async () => {
    // The seen-state's reason to exist: what a previous session's poll
    // left in the browser's own localStorage survives a reload. Seed
    // it, re-boot through the same bootThePage flow a fresh browser
    // runs, and serve the already-seen run again. The grant is the
    // browser's persisted one.
    window.localStorage.setItem(
      SEEN_KEY,
      JSON.stringify(["acme/widget#7@2026-11-25T12:00:00.000Z@posted"]),
    );
    FakeNotification.permission = "granted";
    servedRuns = [postedRun()];
    await bootThePage();
    // No Notification constructs: the run's id is already seen.
    expect(constructed).toEqual([]);
    // The seen-state itself is unchanged by the re-consumption.
    expect(seenIds()).toEqual([
      "acme/widget#7@2026-11-25T12:00:00.000Z@posted",
    ]);
    // Consumption is not deletion: the wall still renders the run's
    // row, and the persisted grant renders the control quiet.
    expect(document.querySelectorAll("tbody .chip.ok")).toHaveLength(1);
    expect(document.querySelector(".notify-control")?.textContent).toContain(
      "notifications on",
    );
    expect(document.querySelector(".notify-control button")).toBeNull();
  });

  it("never-granted permission: the poll delivers nothing and consumes the window unread", async () => {
    servedRuns = [postedRun()];
    await bootThePage();
    expect(constructed).toEqual([]);
    // Consumed unread: the id is in the seen-state even though no
    // Notification ever carried it.
    expect(seenIds()).toEqual([
      "acme/widget#7@2026-11-25T12:00:00.000Z@posted",
    ]);
  });

  it("denied permission: delivers nothing, consumes unread, and a later grant starts fresh — no flood of the denied window", async () => {
    FakeNotification.permission = "denied";
    servedRuns = [postedRun()];
    await bootThePage();
    expect(constructed).toEqual([]);
    expect(seenIds()).toEqual([
      "acme/widget#7@2026-11-25T12:00:00.000Z@posted",
    ]);
    // The grant arrives later: the same window repeats and the fresh
    // diff is empty, so the grant starts with the next finish instead
    // of replaying what the denial did not cover.
    FakeNotification.permission = "granted";
    await nextPoll();
    expect(constructed).toEqual([]);
  });
});
