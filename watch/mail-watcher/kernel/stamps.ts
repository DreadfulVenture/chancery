// The durable stamp I/O the watcher family shares: the `chancery.watches`
// rows one session's metadata carries, read, written whole, and patched.

import type { Debug } from "./kernel.ts";
import type { KernelContext } from "./kernel.ts";
import { isRecord } from "./kernel.ts";
import type { AdoptedWatch } from "./kernel.ts";

export const STAMP = "chancery";
export const WATCHES = "watches";

// The stamp row the machinery reads and patches: the `chancery.watches`
// row, host-opaque beyond the fields the machinery names. The kernel's
// in-memory watch carries one field the stamp never sees (`source`) —
// stampRowOf strips it again on the way in.
export type StampRow = {
  id?: unknown;
  session?: unknown;
  kind?: unknown;
  repo?: unknown;
  ref?: unknown;
  note?: unknown;
  delivered?: unknown;
  baseline?: unknown;
  baselineAt?: unknown;
  claimedBy?: unknown;
  [key: string]: unknown;
};

export function stampOf(metadata: unknown): StampRow[] | null {
  if (!isRecord(metadata)) return null;
  const stamp = metadata[STAMP];
  if (!isRecord(stamp) || !Array.isArray(stamp[WATCHES])) return null;
  return stamp[WATCHES] as StampRow[];
}

// The stamp is host-opaque and written back whole: a fresh read, the
// watches subtree patched, the full record sent back. A session that no
// longer answers is a stamp that left with it: reads come back undefined
// and callers keep the watch unmarked.
export async function readStamps(
  ctx: KernelContext,
  debug: Debug,
  sessionID: string,
): Promise<StampRow[] | null | undefined> {
  try {
    const info = (await ctx.session.get({ sessionID })) as
      | { metadata?: unknown }
      | undefined;
    return stampOf(info?.metadata);
  } catch {
    debug("stamp.session.gone", { session: sessionID });
    return undefined;
  }
}

export async function writeStamps(
  ctx: KernelContext,
  sessionID: string,
  rows: StampRow[],
): Promise<boolean> {
  let info;
  try {
    info = (await ctx.session.get({ sessionID })) as
      | { metadata?: unknown }
      | undefined;
  } catch {
    return false;
  }
  const fresh: Record<string, unknown> = {
    ...(info?.metadata as object | undefined),
  };
  const priorStamp = fresh[STAMP];
  const chancery: Record<string, unknown> = isRecord(priorStamp)
    ? { ...priorStamp }
    : {};
  chancery[WATCHES] = rows;
  fresh[STAMP] = chancery;
  try {
    await ctx.session.update({ sessionID, metadata: fresh });
  } catch (error) {
    console.error(
      `[forgejo-watcher] stamp write to ${sessionID} failed: ${error}`,
    );
    return false;
  }
  return true;
}

// The patch fn returns the new rows array, or null when the watch is gone
// from the fresh stamp — forgotten between adoption and this write.
// Returns the patched rows on a written stamp, null for a forgotten row,
// false when the write itself failed (a transient stamp fault: the caller
// keeps its row and re-attempts on the next pass), undefined when the
// session is gone (the stamp left with it). An unchanged array is still
// an attempted write — the answer is then the array or false, never
// null: a patch that finds its row already in the shape it wants returns
// the array and lets the write commit (the kernel's failedWrites
// recovery re-attempts exactly that way).
export async function patchStamps(
  ctx: KernelContext,
  debug: Debug,
  sessionID: string,
  patch: (rows: StampRow[]) => StampRow[] | null,
): Promise<StampRow[] | null | false | undefined> {
  const rows = await readStamps(ctx, debug, sessionID);
  if (rows === undefined) return undefined;
  const copies = (rows ?? []).map((row) => (isRecord(row) ? { ...row } : row));
  const next = patch(copies);
  if (next === null) return null;
  return (await writeStamps(ctx, sessionID, next)) ? next : false;
}

// The stamped row: the kernel's in-memory watch minus the source field —
// today's `chancery.watches` row, byte for byte.
export const stampRowOf = (watch: AdoptedWatch): StampRow => ({
  id: watch.id,
  session: watch.session,
  kind: watch.kind,
  repo: watch.repo,
  ref: watch.ref,
  ...(watch.claimedBy ? { claimedBy: watch.claimedBy } : {}),
  ...(watch.baseline ? { baseline: watch.baseline } : {}),
  ...(watch.baselineAt !== undefined ? { baselineAt: watch.baselineAt } : {}),
  ...(watch.parked ? { parked: watch.parked } : {}),
  ...(watch.note ? { note: watch.note } : {}),
  ...(watch.reviewers ? { reviewers: watch.reviewers } : {}),
  ...(watch.login ? { login: watch.login } : {}),
  ...(watch.teams ? { teams: watch.teams } : {}),
  ...(watch.heads ? { heads: watch.heads } : {}),
  ...(typeof watch.mergeableLast === "boolean"
    ? { mergeableLast: watch.mergeableLast }
    : {}),
  delivered: watch.delivered,
});
