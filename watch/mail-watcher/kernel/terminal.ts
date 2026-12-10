// The terminal path's machinery, moved whole from kernel.ts (the
// poll-walk module hit the size gate's cap, access.ts's precedent):
// the close's stamp write, its answers, the silent tail, the one
// mail, and the dissolve legs — the stamp discipline staged mark,
// mail, remove. The kernel's delivery front (deliver, deliverEvents)
// imports the settle, the debug-op shim, and the mail leg from here;
// this module imports only leaves (contract types, the stamp I/O, the
// lane's dedup, the registry store's write legs) — no cycle.

import {
  archivedOf,
  isRecord,
  type AdoptedWatch,
  type DeliverCheckpoint,
  type KernelState,
  type WatchEvent,
  type WatchSource,
} from "./contract.ts";
import { patchStamps } from "./stamps.ts";
import {
  laneSettledEvent,
  ownedDelivered,
  recordLaneSettled,
  twinDelivered,
} from "./lane.ts";
import { setWatchParked, storeDel } from "./registry.ts";

export const opsOf = (
  state: KernelState,
  source: WatchSource,
  watch: AdoptedWatch,
  event: WatchEvent,
  checkpoint: DeliverCheckpoint,
) => {
  const named = source.debugOp?.(checkpoint, watch, event);
  state.debug(
    named?.op ?? `event.${checkpoint}`,
    named?.attrs ?? {
      id: watch.id,
      event: event.id,
    },
  );
};

// The verdict's mail leg: the stamp write has committed, so the mail is
// sent, stopped or not — a miss is said, never retried (the module's
// mail rule). DV-806: a parked watch's target is archived, so the wake
// is suppressed here — the marker already spent, so an unarchive never
// replays the parked window. The parked flag is only as good as event
// capture (the pump exits permanently on a subscription failure), so
// the leg reads the target's archive state fresh and treats the flag as
// a fast path: a missed session.archived parks the row here, a missed
// session.unarchived re-arms it before the mail. A failed probe decides
// on the flag alone and never loses the mail.
export const sendVerdictMail = async (
  state: KernelState,
  watch: AdoptedWatch,
  mail: string,
) => {
  let archived: number | undefined;
  try {
    const info = await state.ctx.session.get({ sessionID: watch.session });
    archived = archivedOf(info);
  } catch (error) {
    console.error(
      `[forgejo-watcher] the archive probe for ${watch.session} failed: ${error} — the mail decides on the flag alone`,
    );
  }
  if (archived !== undefined) {
    if (!watch.parked) {
      const held = await setWatchParked(state, watch, true);
      if (held)
        console.error(
          `[forgejo-watcher] watch ${watch.id} (${watch.kind} ${watch.repo}#${watch.ref}) parked at the mail leg — its target ${watch.session} is archived (a missed session.archived healed here); events are consumed, not held`,
        );
    }
    state.debug("mail.parked", { id: watch.id, session: watch.session });
    return;
  }
  if (watch.parked) await setWatchParked(state, watch, false);
  try {
    await state.ctx.session.synthetic({ sessionID: watch.session, text: mail });
  } catch (error) {
    console.error(
      `[forgejo-watcher] mail delivery to ${watch.session} failed: ${error}`,
    );
  }
};

// Remove the watch's row from its session's stamp: the poller's answer
// to the close, so no forget follows. A removal that cannot commit
// retries on the next pass — the delivered marker already stops any
// second event meanwhile.
const dissolveWatch = async (state: KernelState, watch: AdoptedWatch) => {
  const next = await patchStamps(
    state.ctx,
    state.debug,
    watch.session,
    (rows) => rows.filter((candidate) => candidate?.id !== watch.id),
  );
  if (next === false) {
    state.debug("watch.undissolved", { id: watch.id });
    return;
  }
  state.registry.delete(watch.id);
  storeDel(state, watch.id);
  state.debug("watch.dissolved", { id: watch.id });
};

// The close's stamp write: mark the terminal event, and when the row
// was already marked, remove it on the same write — the mail decision
// reads failedWrites after it commits.
const markTerminal = async (
  state: KernelState,
  watch: AdoptedWatch,
  event: WatchEvent,
): Promise<{ spentOrOwed: boolean; next: unknown }> => {
  let spentOrOwed = false;
  const next = await patchStamps(
    state.ctx,
    state.debug,
    watch.session,
    (rows) => {
      const row = rows.find((candidate) => candidate?.id === watch.id);
      if (!row) return null;
      if (ownedDelivered(row.delivered, event.id)) {
        // Marked before — by this instance's failed write, or by another
        // pass or instance. Either way the removal rides this write; the
        // mail decision is made against failedWrites after it commits.
        spentOrOwed = true;
        return rows.filter((candidate) => candidate?.id !== watch.id);
      }
      row.delivered = {
        ...(isRecord(row.delivered) ? row.delivered : {}),
        [event.id]: true,
      };
      return rows;
    },
  );
  return { spentOrOwed, next };
};

// The dissolved row's legs: the registry drops it, the store's row goes
// with it — the removal's one word, named once.
const dropDissolvedRow = (state: KernelState, watch: AdoptedWatch): void => {
  state.registry.delete(watch.id);
  storeDel(state, watch.id);
  state.debug("watch.dissolved", { id: watch.id });
};

// The forgotten row's legs: a verified forget (the fresh stamp read
// succeeded and lacked the row) drops the registry entry and the store
// row — the same legs the gone-session exit runs, because a
// session-gone watch must not ride boot adoption as a zombie.
const dropForgottenRow = (state: KernelState, watch: AdoptedWatch): void => {
  state.registry.delete(watch.id);
  storeDel(state, watch.id);
  state.debug("watch.forgotten", { id: watch.id });
};

// The stamp write's answers on the terminal path: the gone session
// (the runtime drops the watch), the verified forget, and the failed
// write (the marker may have applied — the next pass re-reads it and
// mails it as its own failed write).
const terminalAnswerOf = (
  state: KernelState,
  source: WatchSource,
  watch: AdoptedWatch,
  event: WatchEvent,
  spentOrOwed: boolean,
  next: unknown,
): boolean => {
  if (next === undefined) {
    state.registry.delete(watch.id);
    storeDel(state, watch.id);
    state.debug("watch.inert", { id: watch.id });
    return true;
  }
  if (next === null) {
    dropForgottenRow(state, watch);
    return true;
  }
  if (next === false) {
    if (spentOrOwed) return true;
    state.failedWrites.add(`${watch.id} ${event.id}`);
    opsOf(state, source, watch, event, "unstamped");
    return true;
  }
  return false;
};

// A terminal event's one mail, before the watch dissolves: mark the
// close on the row, mail, then remove the row. The marker is the
// once-only record — a mail miss is said, never retried — and the
// dissolve only ever after this pass's marker write committed.
export const settleTerminal = async (
  state: KernelState,
  source: WatchSource,
  watch: AdoptedWatch,
  event: WatchEvent,
) => {
  if (state.stopped) return;
  const attempt = `${watch.id} ${event.id}`;
  const { spentOrOwed, next } = await markTerminal(state, watch, event);
  if (terminalAnswerOf(state, source, watch, event, spentOrOwed, next)) {
    return;
  }
  if (spentOrOwed && !state.failedWrites.has(attempt)) {
    // Another pass or instance marked the close: the removal (committed
    // above) is this pass's whole job.
    state.registry.delete(watch.id);
    storeDel(state, watch.id);
    opsOf(state, source, watch, event, "already");
    return;
  }
  // A silent terminal: the dissolve is the whole delivery (settleSilent).
  if (event.silent === true) {
    return settleSilent(state, source, watch, event, attempt, spentOrOwed);
  }
  // This pass's write committed: any attempt it retired is spent, and a
  // fresh mark carries the mail.
  state.failedWrites.delete(attempt);
  if (!spentOrOwed) watch.delivered[event.id] = true;
  // One wake per event per session: a same-session watch that already
  // carried this close's mail ends the delivery here — no second mail,
  // the row still dissolving. The settled record answers where the
  // lane-mate dissolved with its markers: whichever watch took the
  // close delivery mails it, the other stays silent (review 23627).
  if (
    twinDelivered(state, watch, event) ||
    laneSettledEvent(state, watch, event)
  ) {
    if (spentOrOwed) dropDissolvedRow(state, watch);
    else await dissolveWatch(state, watch);
    recordLaneSettled(state, watch, event);
    opsOf(state, source, watch, event, "deduped");
    return;
  }
  await settleMailOf(state, source, watch, event, spentOrOwed);
};

// The silent terminal's tail (the reviewer watch's close): no mail is
// rendered or sent, and the lane's settled record is neither consulted
// nor written — a silent exit steals no lane-mate's close mail. The
// dissolve is the whole delivery.
const settleSilent = async (
  state: KernelState,
  source: WatchSource,
  watch: AdoptedWatch,
  event: WatchEvent,
  attempt: string,
  spentOrOwed: boolean,
) => {
  state.failedWrites.delete(attempt);
  if (spentOrOwed) dropDissolvedRow(state, watch);
  else await dissolveWatch(state, watch);
  opsOf(state, source, watch, event, "delivered");
};

// The settle's tail: the close's mail, the lane record (the next watch
// of the lane reads it silent), and the dissolved row — the stamps
// removal riding the mark's write or the dissolve's own.
const settleMailOf = async (
  state: KernelState,
  source: WatchSource,
  watch: AdoptedWatch,
  event: WatchEvent,
  spentOrOwed: boolean,
) => {
  const mail = source.render(watch, event, undefined);
  await sendVerdictMail(state, watch, mail);
  opsOf(state, source, watch, event, "delivered");
  recordLaneSettled(state, watch, event);
  if (!spentOrOwed) {
    await dissolveWatch(state, watch);
    return;
  }
  // Owed mail, retired above: the removal rode the same committed write.
  dropDissolvedRow(state, watch);
};
