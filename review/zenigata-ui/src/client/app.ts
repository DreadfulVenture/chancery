/**
 * The status page app: renders GET /page's data with lit and polls it on
 * the 30s cadence, consuming the finished-review notifications. Every
 * successful poll swaps the whole composed view for the fresh response
 * (DV-632): the header's refreshed stamp takes the response's
 * renderedAt, the rows re-render from its JSON, and the open session-log
 * blocks re-stamp the same way — the /page feed carries each live
 * session's log, so no fragment fetches or partial mutations ride along.
 *
 * The class is the testable unit: the environment's fetch seam and
 * notification sink are injected, so the suite drives poll() against
 * fakes and the browser runs the same modules bundled.
 */

import { render } from "lit";
import { POLL_MS, type FinishNotifier } from "../notifier.js";
import type { PageData } from "../page-feed.js";
import { hydratePage, notifyControl, pageTemplate } from "./page.js";

/** What the app reaches the world through; injected, never imported. */
export interface PageEnvironment {
  fetchPage(): Promise<PageData>;
  notifier: FinishNotifier;
}

export class StatusPageApp {
  private timer: ReturnType<typeof setInterval> | undefined;

  /**
   * The page's render epoch. Two polls can overlap (no browser fetch
   * timeout): the older response must never render over the newer one,
   * so each poll answers only while its epoch is the current one.
   */
  private epoch = 0;

  constructor(
    private readonly container: HTMLElement,
    private readonly env: PageEnvironment,
    private readonly pollMs: number = POLL_MS,
  ) {
    // Re-checking the pin jumps to the tail at once and resumes
    // following with the next swap. The listener is delegated — the
    // checkboxes are rendered once per block, never wired one by one.
    this.container.addEventListener("change", (event) => {
      const box = event.target;
      if (
        !(box instanceof HTMLInputElement) ||
        !box.classList.contains("log-pin-box")
      ) {
        return;
      }
      const block = box.closest("details[data-log-session]");
      if (block === null || !box.checked) {
        return;
      }
      const body = block.querySelector<HTMLElement>(".transcript-body");
      if (body !== null) {
        body.scrollTop = body.scrollHeight;
      }
    });
  }

  start(): void {
    this.timer = setInterval(() => void this.poll(), this.pollMs);
    void this.poll();
  }

  stop(): void {
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  /** One poll: fetch, swap the composed view, consume the finish windows. */
  async poll(): Promise<void> {
    const epoch = this.epoch + 1;
    this.epoch = epoch;
    let page: PageData;
    try {
      page = await this.env.fetchPage();
    } catch {
      // A failed poll leaves the page as it is; the next one retries.
      return;
    }
    // The swap only when this poll's answer is the current one.
    if (this.epoch === epoch) {
      this.render(page);
    }
    // The windows consume whatever the epoch decided: a stale answer
    // that lost the race still consumed — the seen-state's own dedupe
    // makes any overlap harmless, and skipping a window is a lost
    // notification.
    this.env.notifier.consume(page.runs);
  }

  /**
   * The swap: the shell template re-rendered over the container, then
   * the hydrate filling the open log blocks' bodies and the footer
   * control from the same response. The tables' rows render keyed by
   * identity (lit's repeat, on each row's own key — the sessions' event
   * id, the runs' settled identity), so a block's `open` attribute and
   * its pin box's checked state — natural DOM state no template binds —
   * ride the row they belong to and survive every swap. A block the
   * swap removed (its session settled, its run aged out of the window)
   * takes its state with it; the row that takes its position renders
   * with none of it.
   */
  render(page: PageData): void {
    // The reading lines: a swap re-renders each open block's log body,
    // so the old box's scrollTop is captured by session before the
    // render replaces it. (The block's summary and pin control are
    // outside the body and survive the swap as lit-patched DOM.)
    const readingLines = new Map<string, number>();
    for (const block of this.openBlocks()) {
      const sessionId = block.getAttribute("data-log-session");
      const box = block.querySelector<HTMLElement>(".transcript-body");
      if (sessionId !== null && box !== null) {
        readingLines.set(sessionId, box.scrollTop);
      }
    }
    render(pageTemplate(page), this.container);
    hydratePage(
      page,
      this.container,
      this.env.notifier.state,
      () => void this.enableNotifications(),
    );
    // Both scroll modes are the swap's job: pinned, the fresh box rides
    // the tail; unpinned, the captured reading line carries over. A cap
    // cut removes whole turns at the old end above the reader, and the
    // carried scrollTop then reads a shifted line — the best-effort
    // cost of the simple anchor, accepted rather than reconstructing
    // per-turn offsets the view does not carry. A block the swap
    // removed (its session settled) restores nothing.
    for (const block of this.openBlocks()) {
      const sessionId = block.getAttribute("data-log-session");
      if (sessionId === null) {
        continue;
      }
      const fresh = block.querySelector<HTMLElement>(".transcript-body");
      if (fresh === null) {
        continue;
      }
      const pin = block.querySelector<HTMLInputElement>(".log-pin-box");
      if (pin !== null && pin.checked) {
        fresh.scrollTop = fresh.scrollHeight;
      } else {
        const top = readingLines.get(sessionId);
        if (top !== undefined) {
          fresh.scrollTop = top;
        }
      }
    }
  }

  /** The container's open, keyed log blocks, in document order. */
  private openBlocks(): Array<HTMLDetailsElement> {
    return Array.from(
      this.container.querySelectorAll<HTMLDetailsElement>(
        "details[data-log-session]",
      ),
    ).filter((block) => block.open);
  }

  /**
   * The footer control's request: the user gesture the prompt needs.
   * The control's own span is the render()'s container, so its content
   * is replaced in place, the way the old page's script re-rendered it.
   */
  private async enableNotifications(): Promise<void> {
    await this.env.notifier.enable();
    const control =
      this.container.querySelector<HTMLElement>(".notify-control");
    if (control !== null) {
      render(
        notifyControl(
          this.env.notifier.state,
          () => void this.enableNotifications(),
        ),
        control,
      );
    }
  }
}
