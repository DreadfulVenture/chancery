// The watch registry's kernel-side machinery (DV-689 half one): the
// durable store's write legs, the degraded refusal, the adoption walk,
// and the list merge. The kernel is the sole writer of the registry;
// these are the pieces of that writing that outgrew kernel.ts's size
// gate, split into the module whose subject is the registry's own
// state.
//
// The store is the daemon's own durable copy of the stamp rows: every
// registry mutation writes through, boot loads it, and an open that
// fails starts the kernel degraded — every registration and the list
// refuse with the named reason instead of serving a half-tracked
// registry. A failed store write is said and left to the next
// mutation: it costs survival-at-restart for that mutation, never the
// mutation itself.

import {
  isRecord,
  type AdoptedWatch,
  type KernelOptions,
  type KernelState,
  type WatchSource,
} from "./contract.ts";
import {
  readStamps,
  stampOf,
  stampRowOf,
  patchStamps,
  type StampRow,
} from "./stamps.ts";
import { openWatchRegistry, type WatchStore } from "./watch-store.ts";

// A degraded kernel's refusal: the named reason the store could not
// open, thrown for every registry mutation and the list — the daemon
// serves, but nothing registers, and nothing answers an empty list as
// if nothing was ever registered.
// A degraded kernel's refusal, op-prefixed: the store could not open,
// so the registry surface refuses named (DV-689 half one; review 23644
// keeps the wording single).
export const degradedRefusal = (state: KernelState, op: string): Error =>
  new Error(
    `${op}: the watch registry is degraded: ${state.degraded} — repair the store file and restart the daemon`,
  );

// The list's refusal: the same text under the list tool's own op.
export const degradedThrow = (state: KernelState, op: string): void => {
  throw degradedRefusal(state, op);
};

// The store's write legs: the row verbatim, a failure said on its own
// line and left to the next write — the stamps stay the runtime's
// marker of record, the store is the restart record.
export const storePut = (state: KernelState, watch: AdoptedWatch): void => {
  if (!state.store) return;
  try {
    state.store.put(stampRowOf(watch));
  } catch (error) {
    console.error(
      `[forgejo-watcher] the registry store write for ${watch.id} failed: ${error}`,
    );
  }
};

export const storeDel = (state: KernelState, id: string): void => {
  if (!state.store) return;
  try {
    state.store.del(id);
  } catch (error) {
    console.error(
      `[forgejo-watcher] the registry store delete for ${id} failed: ${error}`,
    );
  }
};

// One watch row's park flip (DV-806): the in-memory flag, the stamp
// row, and the durable store move together. The caller holds the
// registry row; a row the stamp no longer carries drops like the other
// paths' exits. Answers whether the row is still held.
export const setWatchParked = async (
  state: KernelState,
  watch: AdoptedWatch,
  parked: boolean,
): Promise<boolean> => {
  if (parked) watch.parked = true;
  else delete watch.parked;
  // The durable store first: a failed stamp write still parks the row
  // across a restart, and the patch's own failure is already said.
  storePut(state, watch);
  const next = await patchStamps(
    state.ctx,
    state.debug,
    watch.session,
    (rows) => {
      const row = rows.find((candidate) => candidate?.id === watch.id);
      if (!row) return null;
      if (parked) row.parked = true;
      else delete row.parked;
      return rows;
    },
  );
  if (next === null || next === undefined) {
    // Forgotten or its stamp left with the session meanwhile: the
    // other paths' exit, mirrored.
    state.registry.delete(watch.id);
    storeDel(state, watch.id);
    state.debug("watch.inert", { id: watch.id });
    return false;
  }
  return true;
};

// A register whose own baseline read could not run leaves the baseline
// to the first poll pass; the marker and the register time ride the
// stamp so a reload does not turn the backlog into a wake, nor a
// post-register message into backlog. A pending row without a time gets
// none guessed for it — the poll pass holds such a row (the kernel's
// hold), because with no register time there is no honest split point
// and spending the page would eat real post-register events.
const pendingOf = (
  row: StampRow,
): Pick<AdoptedWatch, "baseline" | "baselineAt"> => {
  if (row.baseline !== "pending") return {};
  return typeof row.baselineAt === "number" && Number.isFinite(row.baselineAt)
    ? { baseline: "pending", baselineAt: row.baselineAt }
    : { baseline: "pending" };
};

// One stamp row, whichever home it rode (a store row or a stamp row),
// to the kernel's in-memory watch. A row whose kind sits outside the
// registered kinds (a legacy leg's own row family) is not adopted; the
// delivered markers stay exactly as its owner wrote them, nothing
// rebuilds it.
export const adoptedWatchOf = (
  sessionID: string,
  source: WatchSource,
  row: StampRow,
): AdoptedWatch | null => {
  if (typeof row.id !== "string" || !row.id) return null;
  const session =
    typeof row.session === "string" && row.session ? row.session : sessionID;
  return {
    source: source.id,
    id: row.id,
    session,
    kind: String(row.kind),
    repo: typeof row.repo === "string" ? row.repo : "",
    ref: typeof row.ref === "string" ? row.ref : "",
    delivered: isRecord(row.delivered)
      ? ({ ...row.delivered } as Record<string, boolean>)
      : {},
    ...pendingOf(row),
    ...(row.parked === true ? { parked: true as const } : {}),
    ...(row.claimedBy && typeof row.claimedBy === "string"
      ? { claimedBy: row.claimedBy }
      : {}),
    ...(row.note && typeof row.note === "string" ? { note: row.note } : {}),
    ...(Array.isArray(row.reviewers)
      ? { reviewers: row.reviewers.filter((r) => typeof r === "string") }
      : {}),
    ...(typeof row.login === "string" && row.login ? { login: row.login } : {}),
    ...(Array.isArray(row.teams)
      ? { teams: row.teams.filter((t) => typeof t === "string") }
      : {}),
    ...(isRecord(row.heads)
      ? {
          heads: Object.fromEntries(
            Object.entries(row.heads).filter(
              ([, sha]) => typeof sha === "string",
            ),
          ),
        }
      : {}),
    ...(typeof row.mergeableLast === "boolean"
      ? { mergeableLast: row.mergeableLast }
      : {}),
  };
};

// The store opened over the boot's path, its rows in: the answer the
// kernel's construction consumes. An open that fails answers a degraded
// kernel — the named reason said once here, and every registration and
// the list refuse with it.
export const openRegistryStore = (
  options: KernelOptions,
): { store: WatchStore | null; degraded: string | null } => {
  if (!options.dbPath) return { store: null, degraded: null };
  try {
    return { store: openWatchRegistry(options.dbPath), degraded: null };
  } catch (error) {
    const degraded = `the watch registry table in ${options.dbPath} failed to open: ${(error as Error)?.message ?? error}`;
    console.error(`[forgejo-watcher] ${degraded}`);
    return { store: null, degraded };
  }
};

// The store's rows into the registry, before the adoption walk and the
// first poll: a restart re-arms what the last process registered,
// markers intact. A load that fails closes the store and degrades the
// kernel the same way an open failure does.
export const loadStoreRows = (state: KernelState, dbPath: string): void => {
  if (!state.store) return;
  try {
    for (const row of state.store.loadAll()) {
      const source =
        typeof row.kind === "string"
          ? state.sourceOfKind.get(row.kind)
          : undefined;
      if (!source) continue;
      if (state.registry.has(String(row.id))) continue;
      const watch = adoptedWatchOf("", source, row);
      if (watch) state.registry.set(watch.id, watch);
    }
  } catch (error) {
    state.store.close();
    state.store = null;
    state.degraded = `the watch registry table in ${dbPath} failed to load: ${(error as Error)?.message ?? error}`;
    console.error(`[forgejo-watcher] ${state.degraded}`);
  }
};

// Reload adoption: watches stamped on live sessions carry
// `chancery.watches` in durable metadata, so an activation that starts
// late re-adopts them from a cross-directory walk instead of losing
// their verdicts. The walk retries with backoff — a host that is not
// answering at this daemon's boot (a deploy wave restarting both, the
// daemon first) must not leave the registry silently empty for the
// process's lifetime (the 2026-12-04 incident's shape) — and the walk
// reads the host's session list until it is exhausted, not a fixed
// first slice of it: this host holds far more sessions than ten pages
// held, and a watch-bearing session beyond the bound would sit
// unadopted for the process's lifetime (the per-attempt page bound
// below is a safety net that pauses and resumes, never a silent stop).
// The adoption backfills the durable store: a row the stamps hold but
// the store lost is re-armed across restarts.
const ADOPTION_RETRY_MS_START = 2_000;
const ADOPTION_RETRY_MS_CAP = 30_000;
// The per-attempt page bound: pacing, not termination — an attempt
// that hits it says so, pauses, and resumes from the last cursor,
// repeating until the host's list is exhausted.
const ADOPTION_PAGE_BOUND = 50;

// The list answer's next cursor: the enveloped shape's cursor.next,
// absent (exhausted) for a bare array or an answer without one.
const nextCursorOf = (listed: unknown): unknown => {
  if (Array.isArray(listed)) return undefined;
  return (listed as { cursor?: { next?: unknown } })?.cursor?.next;
};

// One walk attempt: pages from progress.cursor until the host's list
// is exhausted (answers true) or the page bound is hit (answers
// false). progress.cursor holds the cursor the next read continues
// from — a failed attempt resumes from the last completed page, never
// from page one.
const adoptPages = async (
  state: KernelState,
  progress: { cursor: unknown },
): Promise<boolean> => {
  for (let page = 0; page < ADOPTION_PAGE_BOUND; page += 1) {
    const cursor = progress.cursor;
    const listed = await state.ctx.session.list(
      cursor ? { cursor } : undefined,
    );
    const rows = Array.isArray(listed)
      ? listed
      : ((listed as { data?: unknown[] })?.data ?? []);
    for (const row of rows) {
      const record = row as { id?: unknown; metadata?: unknown };
      if (record && typeof record.id === "string") {
        adoptInto(state, record.id, record.metadata);
      }
    }
    const next = nextCursorOf(listed);
    progress.cursor = next;
    if (!next) return true;
  }
  return false;
};

const sleepMs = (ms: number) =>
  new Promise((resolve) => setTimeout(resolve, ms));

export function startReloadAdoption(state: KernelState): void {
  void (async () => {
    let delay = ADOPTION_RETRY_MS_START;
    let failures = 0;
    const progress = { cursor: undefined as unknown };
    while (!state.stopped) {
      try {
        const exhausted = await adoptPages(state, progress);
        if (exhausted) return;
        // Progress happened, so the next pause starts at the base wait
        // again; the bound is a pause, not a stop.
        delay = ADOPTION_RETRY_MS_START;
        failures = 0;
        console.error(
          `[forgejo-watcher] the reload walk paused at its ${ADOPTION_PAGE_BOUND}-page bound with more sessions unread; resuming from the last cursor`,
        );
        await sleepMs(delay);
        continue;
      } catch (error) {
        failures += 1;
        if (failures === 1 || failures % 10 === 0) {
          console.error(
            `[forgejo-watcher] reload adoption failed (attempt ${failures}, retrying in ${Math.round(delay / 1000)}s): ${error}`,
          );
        }
        await sleepMs(delay);
        delay = Math.min(delay * 2, ADOPTION_RETRY_MS_CAP);
      }
    }
  })();
}

// The adoption's own read: the walk adopts a row the registry does not
// hold yet, and backfills the durable store with the row as its owner
// wrote it.
export const adoptInto = (
  state: KernelState,
  sessionID: string,
  metadata: unknown,
): void => {
  const rows = stampOf(metadata);
  if (!rows) return;
  for (const row of rows) {
    if (!isRecord(row) || typeof row.id !== "string" || !row.id) continue;
    const source = state.sourceOfKind.get(String(row.kind));
    if (!source) continue;
    if (state.registry.has(row.id)) continue;
    const watch = adoptedWatchOf(sessionID, source, row);
    if (!watch) continue;
    state.registry.set(watch.id, watch);
    if (state.store) {
      try {
        state.store.put(row);
      } catch (error) {
        console.error(
          `[forgejo-watcher] the registry store adoption write for ${watch.id} failed: ${error}`,
        );
      }
    }
    state.debug("watch.adopted", {
      id: watch.id,
      session: watch.session,
      kind: watch.kind,
    });
  }
};

// The session's list answer: the registry's rows for the session laid
// over its stamp rows, the registry winning by id — the answer reflects
// the watches that will poll, not only what a host metadata write
// survived. Degraded throws the named reason, never an empty list.
export const listOf = async (
  state: KernelState,
  session: string,
): Promise<StampRow[]> => {
  if (state.degraded) degradedThrow(state, "watcher_list");
  const merged = new Map<string, StampRow>();
  for (const row of (await readStamps(state.ctx, state.debug, session)) ?? []) {
    if (isRecord(row) && typeof row.id === "string") {
      merged.set(row.id, row);
    }
  }
  for (const watch of state.registry.values()) {
    if (watch.session === session) merged.set(watch.id, stampRowOf(watch));
  }
  return [...merged.values()];
};
