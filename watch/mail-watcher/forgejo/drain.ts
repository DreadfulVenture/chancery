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
