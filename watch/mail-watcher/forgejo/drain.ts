// The ingest queue's drain, shared by the source's poll passes (PRJ-542):
// the queue's takes, per watch kind, and the absorb that keeps a
// delivered item at one wake either path wrote its marker. The queue is
// drained BEFORE the API reads and its entries answer even when the
// read then fails — a verified delivery is never lost behind a failing
// read.

import type {
  AdoptedWatch,
  WatchCursor,
  WatchEvent,
} from "../kernel/kernel.ts";
import { type IngestEntry } from "./webhook.ts";
import type { ForgejoIngest } from "./reads.ts";

// A queue entry the watch consumes or cannot: the entry's family and
// the watch's kind and ref decide. A baseline-pending watch takes
// nothing — the fresh page its first pass reads covers the queue's
// entries, and the markers that pass writes keep their replays absorbed
// (the baseline race's resolution). A queue entry the watch cannot
// consume stays queued for the watch that can; a repo's register still
// in flight is no consumer at all.
export const takeIngest = (
  ingest: ForgejoIngest | null,
  watch: AdoptedWatch,
  cursor: WatchCursor,
  want: (entry: IngestEntry) => boolean,
): IngestEntry[] => {
  if (cursor.baselinePending || !ingest) return [];
  return ingest.take(watch.repo, want);
};

// The boundary take: the poll's first take runs before the family's
// REST read, so a delivery that lands while that read is in flight is
// invisible to it, and the read's own answer would write the REST
// form's marker past the queued delivery. This take runs when the read
// answers and merges with the first take's entries, so the queue's
// deliveries stay ahead of the REST rows across the pass boundary. The
// merged take can carry one event twice — two deliveries of the same
// payload — and stays single-wake only through the kernel's per-event
// pre-check, which absorbs the second copy before it delivers. The
// close family is excluded: its REST word and its delivery dedup across
// the two forms through the lane's settled record and the lifecycle
// marker, so the one-close-mail rule holds without a boundary take.
export const takeAfterRead = (
  ingest: ForgejoIngest | null,
  watch: AdoptedWatch,
  cursor: WatchCursor,
  want: (entry: IngestEntry) => boolean,
  first: IngestEntry[],
): IngestEntry[] => [...first, ...takeIngest(ingest, watch, cursor, want)];

// The run family's boundary answer: the merged take's entries drained
// through the cursor — the events whose neither-form id is unspent —
// and the run ids the merged take answered, which the REST rows skip.
// One helper so the take's merge and its drained read cannot drift.
export const drainAfterRead = (
  ingest: ForgejoIngest | null,
  watch: AdoptedWatch,
  cursor: WatchCursor,
  want: (entry: IngestEntry) => boolean,
  first: IngestEntry[],
): {
  landed: IngestEntry[];
  drained: WatchEvent[];
  takenRunIds: Set<number>;
} => {
  const landed = takeAfterRead(ingest, watch, cursor, want, first);
  return {
    landed,
    drained: drainedRuns(cursor, landed),
    takenRunIds: new Set(
      landed.map((entry) => entry.runId).filter((id) => id !== undefined),
    ),
  };
};

// The spent read the drain and every poll module share: the delivered
// map read through the object's own keys only, so an event id that
// shadows a prototype member neither reads as spent nor writes into
// the prototype (the source-contract base class's rule, carried by the
// modules that poll outside one instance).
export const ownSpent = (cursor: WatchCursor, id: string | number): boolean =>
  Object.prototype.hasOwnProperty.call(cursor.delivered, id);

// The drain's absorb: a queue entry whose dedupe id is spent (a
// replayed delivery) or whose REST-form id is spent (the other path got
// there first — the REST row's plain id, the lifecycle's "closed") is
// dropped here; the marker either form wrote keeps the item at one
// wake.
export const ingestEvents = (
  cursor: WatchCursor,
  entries: IngestEntry[],
  restSpent: (entry: IngestEntry) => boolean,
): WatchEvent[] =>
  entries
    .filter((entry) => !ownSpent(cursor, entry.event.id) && !restSpent(entry))
    .map((entry) => entry.event);

// The drain's events for a reviews watch: the taken entries whose
// neither-form ids are unspent.
export const drainedReviews = (
  cursor: WatchCursor,
  queued: IngestEntry[],
): WatchEvent[] =>
  ingestEvents(cursor, queued, (entry) =>
    ownSpent(cursor, entry.reviewId ?? NaN),
  );

export const drainedOrNothing = (
  cursor: WatchCursor,
  queued: IngestEntry[],
): WatchEvent[] | null => {
  const fromQueue = drainedReviews(cursor, queued);
  return fromQueue.length > 0 ? fromQueue : null;
};

// The drain's events for a run-family watch, spent-filtered the same
// way.
export const drainedRuns = (
  cursor: WatchCursor,
  queued: IngestEntry[],
): WatchEvent[] =>
  ingestEvents(cursor, queued, (entry) =>
    ownSpent(cursor, String(entry.runId)),
  );
