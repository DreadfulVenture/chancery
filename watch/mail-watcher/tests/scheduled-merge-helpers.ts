// The scheduled-merge scenarios' shared fixtures (DV-787): the pr's
// head and base shas, the timeline's row-type words, the register and
// mail helpers, and the long-window rows.

import { fakeContext, tool } from "./watcher-suite.ts";
import type { TimelineFixture } from "./watcher-suite.ts";

export const SHA = "49583ae5f3f234e83f61027992b56271acbf1ffa";
export const BASE = "6ee1211ada380e55f6a580c7cc20ec673b7b320b";
export const SCHEDULED = "pull_scheduled_merge";
export const CANCELLED = "pull_cancel_scheduled_merge";

export const register = async (
  fixture: ReturnType<typeof fakeContext>,
  input: Record<string, unknown>,
  sessionID = "ses-1",
) =>
  JSON.parse(
    (await tool(fixture, "watcher_register").execute(input, { sessionID }))
      .content,
  ) as { ok: boolean; existing: boolean; id: string };

export const scheduledMails = (fixture: ReturnType<typeof fakeContext>) =>
  fixture.mails.filter((mail) => mail.text.includes("watch merge scheduled"));

// The long-timeline fixtures: the window rows the walk reads past the
// old page cap, time-ascending like the live route pages.
export const fillerRows = (count: number, from: string): TimelineFixture[] => {
  const base = Date.parse(from);
  const rows: TimelineFixture[] = [];
  for (let n = 1; n <= count; n += 1) {
    rows.push({
      id: 700 + n,
      type: "pull_push",
      createdAt: new Date(base + n * 60000).toISOString(),
    });
  }
  return rows;
};

// The cap journal's line count, off the captured console.error words.
export const capLines = (captured: string[]): number =>
  captured.filter((line) => line.includes("timeline walk's safety cap")).length;
