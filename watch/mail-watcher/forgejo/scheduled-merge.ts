// The scheduled-merge read (DV-787): the operator's scheduled-merge state
// rides the issue timeline's `pull_scheduled_merge` rows (the deployed
// forge's surface, verified live 2026-12-09), so the pr watch's and the
// pr-ci composite's poll read
// the timeline once per pass and wake once per unspent scheduled row. This
// module holds the read's machinery, shared by its callers: the
// timeline read with its floor, the events (the pending split
// included), and the register-time baseline markers. The cancel row
// (`pull_cancel_scheduled_merge`) is read and skipped — it wakes
// nobody, and nothing spends it; the ticket wakes per scheduled merge
// and per re-schedule, never per cancel.
//
// The floor: the timeline pages ascending from its oldest row, so an
// unbounded read answers the head of a long timeline and misses the
// tail where fresh scheduled rows land. Every read bounds itself with
// `since` — the floor marker (`scheduled-since-<timestamp>`, one per
// watch) holds the newest row time the watch has bounded, written at
// the register baseline, at the pending spend (a synthetic baseline
// event the kernel's spend commits), at each scheduled-merge delivery
// (the source's annotate hook), and at the read watermark — a walk
// that carried no unspent scheduled row commits the newest row it
// read, whatever stopped it. The walk reads the whole window: to the
// timeline's end, never to a page count. The page cap is the loud
// safety bound: hitting it journals once per watch, and the floor
// never advances past the rows the walk read — the next pass resumes
// from the committed floor, and the wake is late, never lost.

import type { WatchCursor, WatchEvent } from "../kernel/kernel.ts";
import {
  TIMELINE_PER_READ,
  SCHEDULED_MERGE,
  parseTimelineRows,
  type TimelineRow,
} from "./parse.ts";
import {
  SCHEDULED_TYPE,
  scheduledEventOf,
  scheduledFloorMarkerOf,
  scheduledMarkerOf,
} from "./mail.ts";
import { ownSpent } from "./drain.ts";
import type { ForgejoReads } from "./reads.ts";

// The walk's page cap: the loud safety bound, not the walk's end — a
// row flood between two passes costs this many pages before the walk
// says so and hands the pass what it read. The bound the walk trusts
// is the since-window's own end.
export const TIMELINE_PAGES = 3;

// The read: the timeline's rows after the floor. The deployed forge
// pages over a join-superset and drops rows past its cap, so a page
// yields fewer rows than the ask without being the end (verified live
// 2026-12-10: a 40-row timeline answers 32 at limit 50 page 1, then 8,
// then null) — the walk ends on an empty page only, never a short
// one. The page cap stops the walk when the window outgrows it: the
// read answers `capped`, the caller journals, and the floor the pass
// commits never sits past the rows the walk read. One extra read after
// the cap's last full page decides the cap honestly — a window that
// ends exactly at the budget's last full page is not over budget, and
// only a row past it trips the bound. A read failure throws (the
// caller says it and skips this pass's wake); a page that does not
// parse fails the whole read family (null) — a half-read answer is not
// the pass's word on the tail.
export type TimelineRead = {
  rows: TimelineRow[];
  capped: boolean;
};

export const timelineRowsOf = async (
  reads: ForgejoReads,
  owner: string,
  repo: string,
  index: number,
  since: string | undefined,
): Promise<TimelineRead | null> => {
  const rows: TimelineRow[] = [];
  for (let page = 1; ; page += 1) {
    const data = await reads.timelineOf(
      owner,
      repo,
      index,
      TIMELINE_PER_READ,
      page,
      since,
    );
    const parsed = parseTimelineRows(data);
    if (!parsed) return null;
    if (parsed.length === 0) break;
    rows.push(...parsed);
    if (page >= TIMELINE_PAGES) {
      // The cap's last full page is not the verdict: one extra read
      // says whether the window ends here (not over budget, no
      // journal, the register's baseline read throws for nothing) or
      // carries rows past it (the cap, the rows the probe read riding
      // beside so the floor never sits past what the walk saw).
      const probe = parseTimelineRows(
        await reads.timelineOf(
          owner,
          repo,
          index,
          TIMELINE_PER_READ,
          page + 1,
          since,
        ),
      );
      if (!probe) return null;
      if (probe.length === 0) break;
      rows.push(...probe);
      return { rows, capped: true };
    }
  }
  return { rows, capped: false };
};

// The floor marker's read, off the delivered map's own keys. The newest
// `scheduled-since-` key by time wins — never whichever key Object.keys
// yields last — and a key whose suffix does not parse as a date is
// skipped: the value feeds both the walk's `since` and the watermark's
// guard, so a garbage word is never a floor.
export const scheduledFloorOf = (delivered: unknown): string | null => {
  let floor: string | null = null;
  for (const key of Object.keys(delivered ?? {})) {
    if (!key.startsWith("scheduled-since-")) continue;
    const at = key.slice("scheduled-since-".length);
    if (!Number.isFinite(Date.parse(at))) continue;
    if (floor === null || Date.parse(at) > Date.parse(floor)) floor = at;
  }
  return floor;
};

// The newest row time the read saw — the floor the watch bounds its
// next reads with — falling back to the given one when no row carried a
// timestamp at all. A timestamp that does not parse as a date is not a
// floor: it is skipped, so a garbage word can never pin `best` (a NaN
// comparison loses against every later good timestamp) and the
// committed floor is always a date the next read's `since` can carry.
const floorAtOf = (
  rows: TimelineRow[],
  fallbackAt: string | null,
): string | null => {
  let best = null;
  for (const row of rows) {
    if (row.at === undefined || !Number.isFinite(Date.parse(row.at))) continue;
    if (best === null || Date.parse(row.at) >= Date.parse(best)) best = row.at;
  }
  return best ?? fallbackAt;
};

// The synthetic floor event: a baseline event whose own id is the
// floor marker, so its marker write is the floor's commit — the
// pending pass's spend commits it with the backlog, and a settled
// pass's read watermark rides deliver (the kernel commits a baseline
// event's marker and never mails it). The `scheduled-at` field rides
// beside the id so the source's annotate shapes the row the same way
// a wake's delivery does: one floor marker per watch, the previous one
// dropped.
const floorEventOf = (at: string) => ({
  id: scheduledFloorMarkerOf(at),
  type: SCHEDULED_TYPE,
  baseline: true,
  fields: [{ kind: "measure", name: "scheduled-at", value: at }],
});

// The pending split's per-row word: a row the register read carried is
// the backlog (spent silently), a row that arrived after the register
// time wakes, and a row without a timestamp has no honest split point
// and is spent — the same shape the reviews split holds.
const pendingScheduledEventOf = (
  row: TimelineRow,
  cursor: WatchCursor,
): WatchEvent => {
  const at = row.at === undefined ? NaN : Date.parse(row.at);
  const event = scheduledEventOf(row);
  return cursor.baselineAt !== null &&
    Number.isFinite(at) &&
    at > cursor.baselineAt
    ? event
    : { ...event, baseline: true };
};

// The events the read builds: the pending pass splits by the row's time
// against the register time, a settled pass wakes every scheduled row
// the markers have not spent, and a settled read whose watch carries no
// floor at all is the upgrade's first pass — a watch adopted before
// this leg shipped holds neither a floor nor scheduled markers — and it
// follows the register's own rule: the read's scheduled rows spend
// silently, the floor plants at the newest row the read saw, and the
// first wake fires only on a scheduled row that arrives after this
// read.
export const scheduledMergeEventsOf = (
  rows: TimelineRow[],
  cursor: WatchCursor,
  hasFloor = true,
): WatchEvent[] => {
  const events: WatchEvent[] = [];
  for (const row of rows) {
    if (row.type !== SCHEDULED_MERGE) continue;
    const event = scheduledEventOf(row);
    if (cursor.baselinePending) {
      events.push(pendingScheduledEventOf(row, cursor));
      continue;
    }
    if (!hasFloor) {
      events.push({ ...event, baseline: true });
      continue;
    }
    if (ownSpent(cursor, event.id)) continue;
    events.push(event);
  }
  if (cursor.baselinePending) {
    const at = floorAtOf(
      rows,
      cursor.baselineAt !== null
        ? new Date(cursor.baselineAt).toISOString()
        : null,
    );
    if (at !== null) events.push(floorEventOf(at));
  } else if (!hasFloor) {
    const at = floorAtOf(rows, null);
    if (at !== null) events.push(floorEventOf(at));
  } else if (events.length === 0 && rows.length > 0) {
    // The read watermark: a window whose every scheduled row is
    // already spent (or that carried none) has nothing owed behind it,
    // so the floor may commit to the newest row the walk read —
    // whatever stopped the walk, a page cap included — and the next
    // pass resumes from there. A window with an unspent scheduled row
    // emits nothing: its delivery's own annotate moves the floor, and
    // a floor past an undelivered row would take the retry's
    // re-derivation away.
    const at = floorAtOf(rows, null);
    const floor = scheduledFloorOf(cursor.delivered);
    if (at !== null && (floor === null || Date.parse(at) > Date.parse(floor))) {
      events.push(floorEventOf(at));
    }
  }
  return events;
};

// The register-time baseline's scheduled markers: every scheduled row the
// timeline already carries is the spent backlog, and the floor rides
// the same map (the register stamps it, so the watch's first pass reads
// only rows after this walk). A read that cannot run throws — the
// register stamps the row baseline-pending and the first poll pass
// spends the backlog instead, the backlog never waking whatever the
// timing.
export const scheduledMergeBaselineOf = async (
  reads: ForgejoReads,
  owner: string,
  repo: string,
  index: number,
): Promise<Record<string, boolean>> => {
  const read = await timelineRowsOf(reads, owner, repo, index, undefined);
  if (!read) throw new Error("the timeline read did not parse");
  // A baseline read the walk's cap cut short is not the backlog's
  // word: the floor it would plant sits mid-timeline and the scheduled
  // rows past the cut would wake on the first settled pass — the
  // register's promise inverted. The read throws, the row stamps
  // baseline-pending, and the pending pass reads the window from the
  // register time instead, the backlog behind that floor never waking.
  if (read.capped) {
    throw new Error("the timeline walk hit its page cap before the end");
  }
  const rows = read.rows;
  const spent: Record<string, boolean> = {};
  for (const row of rows) {
    if (row.type !== SCHEDULED_MERGE) continue;
    spent[scheduledMarkerOf(row.id)] = true;
  }
  const at = floorAtOf(rows, new Date().toISOString());
  // The floor stamps whatever the read bounded, even a timeline with no
  // timestamped row yet — the read saw all of it, so the read's own
  // moment is the honest bound. A register that stamps no floor would
  // read as the upgrade's no-floor state on the first settled pass, and
  // the watch's first real scheduled merge would spend as backlog.
  spent[scheduledFloorMarkerOf(at)] = true;
  return spent;
};
