// The two storage-walk shapes every prefix scan rides, shared so the
// report ledger, the manifest surface, and the live-session check never
// fork the walk.

import type { StorageDomain } from "./types.ts";

// One prefix walk over ctx.storage, sorted keys, page-capped. Shared by
// the report ledger and the manifest surface (PRJ-393): one walk, never a
// fork. The label names the caller's surface in the truncation log.
export const SCAN_PAGE = 500;
export const SCAN_PAGE_CAP = 20;

export async function scanRows(
  storage: StorageDomain,
  prefix: string,
): Promise<{
  rows: Array<{ key: string; value: unknown }>;
  truncated: boolean;
}> {
  const rows: Array<{ key: string; value: unknown }> = [];
  let after: string | undefined;
  for (let page = 0; page < SCAN_PAGE_CAP; page += 1) {
    const result = await storage.scan({ prefix, after, limit: SCAN_PAGE });
    rows.push(...result.entries);
    after = result.next;
    if (!after) return { rows, truncated: false };
  }
  console.error(
    `[director] scan under ${prefix} stopped at the ${SCAN_PAGE_CAP}-page cap with a cursor pending; the result is truncated`,
  );
  return { rows, truncated: true };
}

// PRJ-393 review 225: the manifest surface never acts on a partial row
// set. A scan truncated at the report walk's cap would drop superseding
// rows beyond the cursor and republish the facts they retired — the
// outcome the tombstone machinery exists to prevent — and since manifest
// rows are never pruned, that cap is a destination, not a safety valve.
// The manifest's scans therefore walk to exhaustion, with the page cap
// as the loop bound rather than a stop, and the bound raised (10,000
// pages, five million rows) far past what a real manifest reaches so
// exhaustion is the normal exit. A host that keeps serving cursors past
// the bound fails the call with a named error, never a silent partial
// compose. The report leg keeps the stopping scanRows: its rows are
// pruned and capped, so truncation there is a bounded, stated condition.
export const MANIFEST_SCAN_PAGE_CAP = 10000;

// PRJ-472: worktree_remove's live-session check never acts on a partial
// session list either. The check exists because a live session in the
// tree must stop the removal, so a walk that stopped at a page cap with
// a cursor pending is not a safe refusal: it is the check failing while
// looking like one (2026-11-21: two removals refused because the host's
// session list had outgrown 10 pages). Its walk goes to exhaustion like
// the manifest's scans, with the page cap as the loop bound, and a host
// still serving cursors past the bound fails named. director_sessions
// keeps its stopping walk: honest truncation is the right shape for
// discovery, which claims nothing by what it reached.
export const LIVE_SESSION_PAGE_CAP = 10000;

export async function scanEveryRow(
  storage: StorageDomain,
  prefix: string,
): Promise<Array<{ key: string; value: unknown }>> {
  const rows: Array<{ key: string; value: unknown }> = [];
  let after: string | undefined;
  for (let page = 0; page < MANIFEST_SCAN_PAGE_CAP; page += 1) {
    const result = await storage.scan({ prefix, after, limit: SCAN_PAGE });
    rows.push(...result.entries);
    after = result.next;
    if (!after) return rows;
  }
  throw new Error(
    `[director] manifest scan under ${prefix} did not exhaust within the ${MANIFEST_SCAN_PAGE_CAP}-page cap; refusing to act on a partial row set`,
  );
}
