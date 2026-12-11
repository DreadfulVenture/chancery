// The watcher kernel: one poll
// pass, the adoption walk, the registry, and the stamp machinery —
// everything the watcher sources have in common. A source is an adapter
// that reads its external system and answers normalized events; it never
// writes stamps and never delivers. The kernel is the sole writer of the
// watch registry — the `chancery.watches` rows it adopts — and the sole
// caller of the wake leg (this slice, the mailEnvelope push the family
// already uses; the delivery cutover to the director package's pull transport is a
// later slice, and the kernel is the only site that changes).
//
// The contract's exact method shapes were judged against the code:
//
// - Baseline-on-register is stamp-carried, not cursor-inferred. Register
//   spends the backlog itself (the source's baseline read), and a watch
//   whose register-time read could not run carries `baseline: "pending"`
//   and the register time on the stamp — the first successful pass
//   spends the events its source marks baseline and wakes nobody for
//   them; the rest of that page delivers once the spend commits. A
//   pending row with no register time is held instead — with no split
//   point it neither spends nor wakes, said once, until the watch is
//   re-registered. A
//   watch whose first event is terminal must DELIVER on that first pass
//   (a watch created after a fast pipeline reports the finished result),
//   so "first pass" alone can never mean "spend silently".
// - The event is the privacy contract: its fields are id, ref, url,
//   status, measure — pointer data and machine status, values whose
//   provenance is the source's API. No free-text field exists; the
//   daemon-log adapter relies on it. The kernel validates every event at
//   its boundary — no field kind outside the union, no keys outside the
//   contract's key sets, the baseline spend included — and an event
//   outside it is refused, never marked, never delivered, said on its
//   line. Detail a verdict carries today (the failing job's log tail)
//   is the source's own read, taken in prepare() BEFORE the stamp write
//   — today's read-before-mark order, kept — and handed to render()
//   opaque to the kernel.
// - A source not yet on the contract (the Linear source this slice)
//   rides as a legacy leg: it may write its own row family through the
//   kernel's stamp machinery, exactly as it does today. The kernel never
//   resets or rewrites the rows it does not adopt — a patch touches only
//   the row it matched by id — so a legacy row's delivered markers stay
//   its owner's, and nothing re-wakes. The PagerDuty source (DV-676)
//   moved onto the contract; the rows its earlier config-mapped shape
//   stamped adopt like any registration below, markers intact.
//
// The stamp is host-opaque and written back whole: a fresh read, the
// watches subtree patched, the full record sent back — setMetadata
// replaces the record, so writing the subtree alone would drop the rest
// of the record. A session that no longer answers is a stamp that left
// with it: reads come back undefined and callers keep the watch unmarked.

const CLEANUP_POLL_WAIT_MS = 2_000;

// The kernel's contract (the types the sources and the composer import)
// lives in kernel/contract.ts; the durable stamp I/O lives in
// kernel/stamps.ts. The kernel is the only writer of the registry, so
// every stamp mutation rides the stamps.ts helpers, and every importer
// keeps its kernel/kernel.ts import path.
import {
  isRecord,
  RegisterRefusalError,
  type AdoptedWatch,
  type BaselineAnswer,
  type Debug,
  type DeliverCheckpoint,
  type KernelContext,
  type KernelOptions,
  type KernelState,
  type PassMemo,
  type RegisterOutcome,
  type RegisterRequest,
  type WatcherKernel,
  type WatchEvent,
  type WatchLeg,
  type WatchRowSeed,
  type WatchSource,
} from "./contract.ts";
export {
  isRecord,
  RegisterRefusalError,
  type AdoptedWatch,
  type BaselineAnswer,
  type Debug,
  type DeliverCheckpoint,
  type KernelContext,
  type KernelOptions,
  type KernelState,
  type PassContext,
  type PassMemo,
  type ReadyResult,
  type RegisterOutcome,
  type RegisterRequest,
  type WaitBatchRequest,
  type WaitEntryOutcome,
  type WaitProbe,
  type WatchCursor,
  type WatcherKernel,
  type WatchEvent,
  type WatchField,
  type WatchLeg,
  type WatchRowSeed,
  type WatchSource,
};
// The durable stamp I/O lives in stamps.ts; the kernel is the only
// writer of the registry, so every stamp mutation rides these helpers.
import {
  patchStamps,
  readStamps,
  stampOf,
  writeStamps,
  type StampRow,
} from "./stamps.ts";
// The registration arms: the generic register and the forget (the
// registration's access module) and the batched wait arm (wait.ts).
// The kernel factory binds all three to its state.
import { forgetOf, registerOf } from "./access.ts";
import { waitReviewsOf } from "./wait.ts";
// The lane dedup (DV-674, review 23627): the per-session event match
// across the families' two id forms.
import {
  laneSettledEvent,
  ownedDelivered,
  recordLaneSettled,
  twinDelivered,
} from "./lane.ts";
// The terminal path's machinery (the settle, the debug-op shim, the
// mail leg) lives in terminal.ts beside this module's other arms.
import { opsOf, sendVerdictMail, settleTerminal } from "./terminal.ts";
// The registry's durable store and its kernel-side machinery (DV-689
// half one): the write legs, the degraded refusal, the adoption walk,
// and the list merge — the kernel is the sole writer, and these are the
// pieces of that writing.
import {
  adoptInto,
  listOf,
  loadStoreRows,
  openRegistryStore,
  setWatchParked,
  startReloadAdoption,
  storeDel,
  storePut,
} from "./registry.ts";
export { patchStamps, readStamps, stampOf, writeStamps };
export type { StampRow };

// The privacy contract's field kinds: the only
// fields a source event may carry. Enforced at the kernel's boundary on
// every event, so a source author has nowhere to put a comment body.
const FIELD_KINDS = new Set(["id", "ref", "url", "status", "measure"]);

// The event's and the field's full key sets: a key outside them is
// refused like a bad kind — the event is the contract, exactly, and
// nothing rides in under an unnamed key.
const EVENT_KEYS = new Set([
  "id",
  "type",
  "fields",
  "baseline",
  "terminal",
  "silent",
]);
const FIELD_KEYS = new Set(["kind", "name", "value"]);

// The event's shape at the kernel's boundary: an id, a type, and fields
// inside the privacy contract — no extra keys, no kind outside the
// union, no non-string values. Anything else is refused — never marked,
// never delivered.
const eventWhy = (event: unknown): string | null => {
  if (!isRecord(event)) return "the event is not a record";
  for (const key of Object.keys(event)) {
    if (!EVENT_KEYS.has(key)) {
      return `the event carries a key outside the contract: ${JSON.stringify(key)}`;
    }
  }
  if (typeof event.id !== "string" || !event.id) return "the event has no id";
  if (typeof event.type !== "string" || !event.type) {
    return "the event has no type";
  }
  if (!Array.isArray(event.fields)) return "the event has no fields";
  for (const field of event.fields) {
    if (!isRecord(field)) return "a field is not a record";
    for (const key of Object.keys(field)) {
      if (!FIELD_KEYS.has(key)) {
        return `a field carries a key outside the contract: ${JSON.stringify(key)}`;
      }
    }
    if (typeof field.kind !== "string" || !FIELD_KINDS.has(field.kind)) {
      return `field kind ${JSON.stringify(field.kind ?? null)} is outside the contract (id, ref, url, status, measure)`;
    }
    if (typeof field.name !== "string" || !field.name) {
      return `field ${field.kind} carries no name`;
    }
    if (typeof field.value !== "string") {
      return `field ${field.kind} carries a non-string value`;
    }
  }
  return null;
};

// The kernel's shared mutable state (the type lives with the contract,
// kernel-contract.ts — the registration arms beside the poll walk all
// take the same state object): the fields the factory's closures held,
// on one object so the pass machinery below reads and writes the same
// state the returned kernel exposes.

// A source that cannot run disables itself: ready() is called once,
// here, with the shared config surface — ok is in, ok:false is said
// once on its own named line and the family carries on without it.
function readySources(options: KernelOptions): {
  sources: WatchSource[];
  legs: WatchLeg[];
} {
  const sources: WatchSource[] = [];
  for (const source of options.sources) {
    if (options.config === undefined) {
      sources.push(source);
      continue;
    }
    const verdict = source.ready(options.config);
    if (verdict.ok) {
      sources.push(source);
    } else {
      console.error(
        `[forgejo-watcher] the ${source.id} source is off: ${verdict.reason}`,
      );
    }
  }
  return { sources, legs: options.legs ?? [] };
}

// kind → source, first registration wins on a shared kind.
function sourceKindMap(sources: WatchSource[]): Map<string, WatchSource> {
  const sourceOfKind = new Map<string, WatchSource>();
  for (const source of sources) {
    for (const kind of source.kinds()) {
      if (!sourceOfKind.has(kind)) sourceOfKind.set(kind, source);
    }
  }
  return sourceOfKind;
}

// Reload adoption: watches stamped on live sessions carry
// `chancery.watches` in durable metadata, so an activation that starts
// late re-adopts them from a cross-directory walk instead of losing
// their verdicts. The walk retries with backoff — a host that is not
// answering at this daemon's boot (a deploy wave restarting both, the
// daemon first) must not leave the registry silently empty for the
// process's lifetime (the 2026-12-04 incident's shape) — and it reads
// the host's session list until the list is exhausted; its per-attempt
// page bound is a pause-and-resume safety net, never a silent stop
// (registry.ts).

// The baseline-pending row whose register time is missing: a row stamped
// by a build before the time rode the stamp. Without the time there is
// no honest split point — spending the page would eat real post-register
// events (the silent spend a wake pipeline must not do: this exact
// mechanism ate a pair of review wakes in the field, 2026-12-03), and
// waking the page would flood the backlog the baseline exists to spend.
// The row holds: it neither spends nor wakes, said once per watch, until
// the watch is forgotten and registered again.
const holdBaselineless = (state: KernelState, watch: AdoptedWatch): void => {
  if (!state.baselineHolds.has(watch.id)) {
    state.baselineHolds.add(watch.id);
    console.error(
      `[forgejo-watcher] watch ${watch.id} (${watch.kind} ${watch.repo}#${watch.ref}) is baseline-pending with no register time, so its backlog cannot be split from what arrived after the register: it neither spends nor wakes. Forget the watch and register it again to restore wakes.`,
    );
  }
  state.debug("watch.baseline.held", { id: watch.id });
};

// A source event outside the contract: said on its own line, never
// marked, never delivered. Its id is free to return well-formed on a
// later pass.
const refuseEvent = (
  state: KernelState,
  source: WatchSource,
  watch: AdoptedWatch,
  event: unknown,
  why: string,
) => {
  console.error(
    `[forgejo-watcher] the ${source.id} source returned a bad event ${JSON.stringify(
      isRecord(event) && typeof event.id === "string" ? event.id : null,
    )} on watch ${watch.id}: ${why}`,
  );
};

// Mark first, deliver second: a verdict is delivered once, ever — the
// stamp write makes the event's verdict spent even if the mail leg then
// fails, and that miss is said, not retried (the module's mail rule).
// Once a stamp is written the mail is sent, stopped or not; a pass
// stopped before its stamp write leaves the verdict unspent for the
// next load. The detail reads happened in prepare, before the mark —
// nothing but the mail follows the write. The stopped flag reports the
// stop between prepare and the write: no stamp write starts, and the
// caller says the unstamped op instead of the write's own outcomes.
// The mark's answer: whether the event was already spent, the write's
// own outcome, the prepared detail, the row the patch's annotate
// shaped — the caller adopts it into the in-memory watch only after
// the write commits — and the found row, the committed state the
// delivery moves onto the watch after the write commits.
type MarkAnswer = {
  spent: boolean;
  next: unknown;
  detail: unknown;
  stopped: boolean;
  row: StampRow | null;
  shaped?: StampRow;
};

const markDelivered = async (
  state: KernelState,
  source: WatchSource,
  watch: AdoptedWatch,
  event: WatchEvent,
): Promise<MarkAnswer> => {
  const detail = source.prepare
    ? await source.prepare(watch, event)
    : undefined;
  if (state.stopped) {
    return { spent: false, next: undefined, detail, stopped: true, row: null };
  }
  // A fresh stamp already marking this event was written either by this
  // instance, in a write that threw after it was applied (this instance
  // mails it now), or by another instance (one cleaned up mid-verdict)
  // after this one adopted the watch (that instance mails it).
  const attempt = `${watch.id} ${event.id}`;
  let spent = false;
  let markRow: StampRow | null = null;
  let shaped: StampRow | undefined;
  const next = await patchStamps(
    state.ctx,
    state.debug,
    watch.session,
    (rows) => {
      const row = rows.find((candidate) => candidate?.id === watch.id);
      if (!row) return null;
      markRow = row;
      if (ownedDelivered(row.delivered, event.id)) {
        if (state.failedWrites.has(attempt)) return rows;
        spent = true;
        return null;
      }
      row.delivered = {
        ...(isRecord(row.delivered) ? row.delivered : {}),
        [event.id]: true,
      };
      // The source's own row hygiene, inside this patch: the write
      // stays the kernel's, the source only shapes its row (the
      // PagerDuty source's marker ages and their window prune). The
      // shape commits only when the write commits — a failed write
      // leaves the row exactly as it was — and the shaped row rides
      // back out for the caller's post-write adoption.
      source.annotate?.(watch, event, row);
      shaped = row;
      return rows;
    },
  );
  return { spent, next, detail, stopped: false, row: markRow, shaped };
};

// The stamp write's four answers, the delivery's shared front half:
// the forgotten row (the forget is verified, the store row goes), the
// gone session (the runtime drops the watch, and the store row goes
// with it — a session-gone watch must not ride boot adoption as a
// zombie), and the failed write (the marker may not have landed, the
// mail waits for the next pass's re-attempt).
const stampAnswerOf = (
  state: KernelState,
  source: WatchSource,
  watch: AdoptedWatch,
  event: WatchEvent,
  next: unknown,
): boolean => {
  if (next === null) {
    state.registry.delete(watch.id);
    storeDel(state, watch.id);
    state.debug("watch.forgotten", { id: watch.id, [event.type]: event.id });
    return true;
  }
  if (next === undefined) {
    state.registry.delete(watch.id);
    storeDel(state, watch.id);
    state.debug("watch.inert", { id: watch.id, [event.type]: event.id });
    return true;
  }
  if (next === false) {
    // The stamp write failed: the verdict may not be marked, and the
    // next pass re-attempts and mails. Sending the mail now would
    // double-deliver on the next pass.
    state.failedWrites.add(`${watch.id} ${event.id}`);
    return true;
  }
  return false;
};

// Mark first, deliver second: a verdict is delivered once, ever — the
// stamp write makes the event's verdict spent even if the mail leg then
// fails, and that miss is said, not retried (the module's mail rule).
// The answer: true when the delivery's stamp answer ended this watch's
// tail — a failed write, a forgotten or inert row — so the caller stops
// the burst. A later successful write in the same pass could otherwise
// shape its row past an event this pass failed to mark, and a source
// whose annotate moves a cursor (the scheduled-merge read's floor)
// would commit that cursor past the undelivered row — the retry's
// re-derivation gone, the wake buried. The unmarked tail re-reads and
// re-derives next pass.
const deliver = async (
  state: KernelState,
  source: WatchSource,
  watch: AdoptedWatch,
  event: WatchEvent,
): Promise<boolean> => {
  if (state.stopped) return false;
  const { spent, next, detail, stopped, row, shaped } = await markDelivered(
    state,
    source,
    watch,
    event,
  );
  if (stopped) {
    opsOf(state, source, watch, event, "unstamped");
    return false;
  }
  if (spent) {
    watch.delivered[event.id] = true;
    // The committed row's own state moves onto the watch here, after
    // the write it rode has committed (the mergeable leg's last seen
    // value — the mark's patch shaped the row copy, this moves the
    // memory side, and a spent path that skipped the patch reconciles
    // from the row that already carries the word).
    if (row) source.committed?.(watch, event, row);
    storePut(state, watch);
    opsOf(state, source, watch, event, "already");
    return false;
  }
  if (stampAnswerOf(state, source, watch, event, next)) return true;
  state.failedWrites.delete(`${watch.id} ${event.id}`);
  commitAfterWrite(state, source, watch, event, row, shaped);
  storePut(state, watch);
  // A baseline event's commit is the whole delivery: the marker write
  // above is its mail — the read watermark's floor ride wakes nobody,
  // records no lane word, and the twin's own floor marker is the
  // twin's own state, never deduped away.
  if (event.baseline === true) {
    opsOf(state, source, watch, event, "delivered");
    return false;
  }
  await deliverMail(state, source, watch, event, detail);
  return false;
};

// The shaped row's adoption: the in-memory watch takes the durable
// row's markers in place, so the poll's floor read and every
// cursor's alias see exactly what the write committed. A row whose
// delivered map is not a record adopts nothing — the same guard the
// file's other stamp reads hold.
const adoptShaped = (watch: AdoptedWatch, shaped: StampRow): void => {
  if (!isRecord(shaped.delivered)) return;
  const durable = shaped.delivered;
  for (const key of Object.keys(watch.delivered)) {
    if (!Object.prototype.hasOwnProperty.call(durable, key)) {
      delete watch.delivered[key];
    }
  }
  for (const key of Object.keys(durable)) watch.delivered[key] = true;
};

// The post-write commit: the in-memory side moves only after the write
// commits, never before — the shaped row's markers adopt (the floor's
// drops included), and the found row's committed state moves onto the
// watch (the mergeable leg's last seen value). A failed write reaches
// neither: the caller returns at the stamp answer.
const commitAfterWrite = (
  state: KernelState,
  source: WatchSource,
  watch: AdoptedWatch,
  event: WatchEvent,
  row: StampRow | null,
  shaped?: StampRow,
): void => {
  if (shaped) {
    // The in-memory commit rides the write's success: the row the
    // patch shaped is what the write persisted, and the in-memory
    // watch adopts it — additions and the annotate's drops alike.
    // State advances after the write commits, never before: an
    // advance made inside the patch would survive a failed write,
    // and a floor marker is a read bound — the retry's re-attempt
    // re-derives its event from the read, which the advanced floor
    // would exclude, and the next successful stamp bakes the advance
    // in by reference.
    adoptShaped(watch, shaped);
  } else {
    watch.delivered[event.id] = true;
  }
  if (row) source.committed?.(watch, event, row);
};

// The mail leg, after the marker write commits. One wake per event per
// session: a same-session watch that already carried this event's mail
// ends the delivery here, its own marker spent (the dedup's mark, never
// a second mail). The lane's settled record answers for the events
// whose lane-mate may dissolve with its markers before this watch
// polls — the close's own rule, and the scheduled merge rides it
// (DV-787): the close ends both watches of the lane, and whichever took
// the scheduled merge's mail first leaves the record the other reads
// silent.
const deliverMail = async (
  state: KernelState,
  source: WatchSource,
  watch: AdoptedWatch,
  event: WatchEvent,
  detail: unknown,
) => {
  const laneSettles = source.laneSettles?.(event) === true;
  if (
    twinDelivered(state, watch, event) ||
    (laneSettles && laneSettledEvent(state, watch, event))
  ) {
    opsOf(state, source, watch, event, "deduped");
    return;
  }
  const mail = source.render(watch, event, detail);
  await sendVerdictMail(state, watch, mail);
  if (laneSettles) recordLaneSettled(state, watch, event);
  opsOf(state, source, watch, event, "delivered");
};

// The spent events' row fields ride the same patch (the mergeable
// leg's pending-row word, DV-812): the sources whose baseline events
// must stay row-blind guard on the event's baseline flag.
const spendAnnotates = (
  source: WatchSource,
  watch: AdoptedWatch,
  events: WatchEvent[],
  row: StampRow,
): void => {
  for (const event of events) source.annotate?.(watch, event, row);
};

// The spend's failure answers: the forgotten row and the inert stamp
// dissolve the watch here; a write that failed keeps the row and the
// pending word for the next pass. Answers whether the spend stops
// before its commit side.
const spendFailedOf = (
  state: KernelState,
  watch: AdoptedWatch,
  spent: StampRow[] | null | false | undefined,
): boolean => {
  if (spent === null) {
    state.registry.delete(watch.id);
    storeDel(state, watch.id);
    state.debug("watch.forgotten", { id: watch.id });
    return true;
  }
  if (spent === undefined) {
    state.registry.delete(watch.id);
    storeDel(state, watch.id);
    state.debug("watch.inert", { id: watch.id });
    return true;
  }
  return spent === false;
};

// The baseline spend: a register whose own baseline read could not run
// (the source was down, the entry unusable) left the baseline to this
// pass — the page's baseline events are the backlog, spent, waking
// nobody. The spend sends no mail, so a write that failed after
// applying needs no failedWrites record — the next pass reads the
// taken marker and wakes nothing either way. Answers whether the spend
// committed and the watch is still adopted.
const spendBaseline = async (
  state: KernelState,
  source: WatchSource,
  watch: AdoptedWatch,
  events: WatchEvent[],
): Promise<boolean> => {
  // The list the helper shapes carries its own invariant: only the
  // events the spend marks are baseline events.
  const spendable = events.filter((event) => event.baseline === true);
  const ids = spendable.map((event) => event.id);
  let spendRow: StampRow | null = null;
  const spent = await patchStamps(
    state.ctx,
    state.debug,
    watch.session,
    (rows) => {
      const row = rows.find((candidate) => candidate?.id === watch.id);
      if (!row) return null;
      spendRow = row;
      row.delivered = {
        ...(isRecord(row.delivered) ? row.delivered : {}),
        ...Object.fromEntries(ids.map((id) => [id, true])),
      };
      spendAnnotates(source, watch, spendable, row);
      delete row.baseline;
      delete row.baselineAt;
      return rows;
    },
  );
  if (spendFailedOf(state, watch, spent)) return false;
  watch.baseline = undefined;
  watch.baselineAt = undefined;
  for (const id of ids) watch.delivered[id] = true;
  // The word the spend's patch shaped onto the row copy has committed:
  // the memory side moves now (the mergeable leg's pending-row word),
  // and a failed write left both stale for the next pass.
  if (spendRow) {
    for (const event of spendable) source.committed?.(watch, event, spendRow);
  }
  storePut(state, watch);
  // The family's historical op name for this spend — the Forgejo
  // source's pr-reviews is the spender, and the pending pass's baseline
  // spend is this function's one route. A settled pass's baseline
  // events ride deliver instead and carry their own op names.
  state.debug("review.baseline.spent", { id: watch.id, count: ids.length });
  return true;
};

// The delivered events, under the privacy contract: an event carrying a
// field or key outside the contract is refused at the boundary — never
// marked, never delivered, said on its line. A terminal event settles
// even when this pass's copy of the row already carries the marker — a
// dissolve whose write failed last pass heals here, the removal riding
// the marked write (the old settleLifecycle's heal).
const deliverEvents = async (
  state: KernelState,
  source: WatchSource,
  watch: AdoptedWatch,
  events: WatchEvent[],
) => {
  for (const event of events) {
    if (state.stopped) break;
    const why = eventWhy(event);
    if (why) {
      refuseEvent(state, source, watch, event, why);
      continue;
    }
    // The spent pre-check guards only the plain delivery: a terminal
    // event's settle must run even when this pass's copy of the row
    // already carries the marker — a dissolve whose write failed last
    // pass heals here, the removal riding the marked write (the old
    // settleLifecycle's heal).
    if (event.terminal) {
      await settleTerminal(state, source, watch, event);
      continue;
    }
    if (ownedDelivered(watch.delivered, event.id)) continue;
    // A stamp answer that stops the delivery ends the burst here: the
    // unmarked tail stays unspent for the next pass's re-read, never
    // delivered behind a write the pass failed (a later write's
    // annotate could plant a cursor past the failed row — the
    // scheduled-merge read's floor — and bury the wake).
    const halted = await deliver(state, source, watch, event);
    if (halted) break;
  }
};

const pollWatch = async (
  state: KernelState,
  source: WatchSource,
  watch: AdoptedWatch,
  memo: PassMemo,
) => {
  const cursor: WatchCursor = {
    delivered: watch.delivered,
    baselinePending: watch.baseline === "pending",
    baselineAt:
      watch.baseline === "pending" && watch.baselineAt !== undefined
        ? watch.baselineAt
        : null,
  };
  // No register time, no honest split point: the row holds, said once
  // (holdBaselineless), and neither spends nor wakes — it never even
  // polls, since no read can act on a page it cannot split.
  if (cursor.baselinePending && cursor.baselineAt === null) {
    holdBaselineless(state, watch);
    return;
  }
  const events = await source.poll(watch, cursor, { memo });
  if (events === null) return;
  if (cursor.baselinePending) {
    // The privacy contract holds on the spend path too: a baseline
    // event outside the union is refused exactly as a deliverable one
    // — said once, never marked.
    const spendable: WatchEvent[] = [];
    const arrived: WatchEvent[] = [];
    for (const event of events) {
      if (event?.baseline === true) {
        const why = eventWhy(event);
        if (why) {
          refuseEvent(state, source, watch, event, why);
          continue;
        }
        spendable.push(event);
      } else {
        arrived.push(event);
      }
    }
    // The events the source left unmarked arrived after the register:
    // they deliver only once the spend commits, so a failed spend leaves
    // the row pending and the next pass splits the same page again.
    const committed = await spendBaseline(state, source, watch, spendable);
    if (committed) await deliverEvents(state, source, watch, arrived);
    return;
  }
  await deliverEvents(state, source, watch, events);
};

// One pass at a time; a pass that fails anywhere is said and left to the
// next tick — no throw ever escapes the loop. Once stopped, a pass in
// flight starts no stamp write; one already inside its stamp write
// finishes it and sends that verdict's mail. (The pass's own state —
// polling, stopped, the pass promise — lives in the kernel state; the
// timer below drives the passes.)
const pollOnce = async (state: KernelState) => {
  if (state.polling || state.stopped) return;
  state.polling = true;
  try {
    // The pass's read memo: one read per source surface, shared by every
    // consumer in this pass — the wakes and the composer's after-stage.
    const memo: PassMemo = new Map();
    for (const source of state.sources) {
      for (const watch of state.registry.values()) {
        if (state.stopped) break;
        if (watch.source !== source.id) continue;
        try {
          await pollWatch(state, source, watch, memo);
        } catch (error) {
          console.error(
            `[forgejo-watcher] watch ${watch.id} poll failed: ${error}`,
          );
        }
      }
    }
    // The legacy legs (the not-yet-migrated sources): each one's
    // failure says and moves on; the pass carries on.
    for (const leg of state.legs) {
      try {
        await leg.poll();
      } catch (error) {
        console.error(`[forgejo-watcher] the ${leg.id} pass failed: ${error}`);
      }
    }
    // The composer's after-stage (the projection sync this slice),
    // sharing the pass's memo; it isolates its own failures.
    if (state.afterPass) {
      await state.afterPass(memo);
    }
  } finally {
    state.polling = false;
  }
  state.debug("poll.pass", { watches: state.registry.size });
  // A delivery that landed mid-pass re-armed here: one more pass now,
  // still one at a time, until the queue's entries are consumed.
  if (state.wakeQueued && !state.stopped) {
    state.wakeQueued = false;
    if (!state.polling) state.pass = pollOnce(state);
  }
};

// The ingest's wake (PRJ-542): a verified webhook delivery asks for a
// pass now. The ask is a flag and one deferred schedule — the
// receiver's 200 answers before the pass starts — and a delivery
// landing mid-pass re-arms one more pass at the pass's end, so a burst
// never waits behind pollMs. Nothing here writes stamps or delivers; it
// only starts the same pass the timer starts.
const wakeOf = (state: KernelState): (() => void) => {
  return () => {
    if (state.stopped) return;
    state.wakeQueued = true;
    if (state.polling || state.wakeScheduled) return;
    state.wakeScheduled = true;
    setTimeout(() => {
      state.wakeScheduled = false;
      if (state.wakeQueued && !state.polling && !state.stopped) {
        state.wakeQueued = false;
        state.pass = pollOnce(state);
      }
    }, 0);
  };
};

// DV-806: the archive park. The host publishes session.archived /
// session.unarchived (durable, v2.4.1) and admits synthetic mail into an
// archived session without a guard, so the park sits here: the rows of
// the named session flip their parked flag — in memory, on the stamp,
// and in the durable store — and the mail leg (terminal.ts) suppresses
// their wakes while it holds. A verdict arriving during the park is
// consumed, never replayed after an unarchive. The events' payload is
// { sessionID }.
const setParked = async (
  state: KernelState,
  sessionID: string,
  parked: boolean,
): Promise<void> => {
  let touched = 0;
  for (const watch of state.registry.values()) {
    if (watch.session !== sessionID) continue;
    if (parked === Boolean(watch.parked)) continue;
    if (await setWatchParked(state, watch, parked)) touched += 1;
  }
  if (touched === 0) return;
  state.debug("watch.parked.set", {
    session: sessionID,
    parked,
    count: touched,
  });
  console.error(
    parked
      ? `[forgejo-watcher] session ${sessionID} archived — its ${touched} watch(es) stop waking until it unarchives; events are consumed, not held`
      : `[forgejo-watcher] session ${sessionID} unarchived — its ${touched} watch(es) resume waking for new events`,
  );
};

// The session events the pump serves: adoption, deletion, and the
// archive park (DV-806). One arm per event type; the payload the host
// publishes for all of them is { sessionID } (metadata on created).
const sessionEventOf = async (
  state: KernelState,
  event: { type: string; data?: unknown },
): Promise<void> => {
  const data = (event.data ?? {}) as {
    sessionID?: unknown;
    metadata?: unknown;
  };
  switch (event.type) {
    case "session.created":
      if (typeof data.sessionID === "string") {
        adoptInto(state, data.sessionID, data.metadata);
      }
      break;
    case "session.deleted": {
      for (const watch of state.registry.values()) {
        if (watch.session === data.sessionID) {
          state.registry.delete(watch.id);
          storeDel(state, watch.id);
        }
      }
      break;
    }
    case "session.archived": {
      if (typeof data.sessionID === "string")
        await setParked(state, data.sessionID, true);
      break;
    }
    case "session.unarchived": {
      if (typeof data.sessionID === "string")
        await setParked(state, data.sessionID, false);
      break;
    }
  }
};

// The event handler's errors are said and swallowed: one session's
// metadata drift never takes the pass down.
function startEventPump(state: KernelState): AbortController {
  const controller = new AbortController();
  void (async () => {
    try {
      for await (const event of state.ctx.event.subscribe({
        signal: controller.signal,
      })) {
        try {
          await sessionEventOf(state, event);
        } catch (handlerError) {
          console.error(
            `[forgejo-watcher] event handler failed (${event.type}): ${handlerError}`,
          );
        }
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        console.error(`[forgejo-watcher] event subscription failed: ${error}`);
      }
    }
  })();
  return controller;
}

// The kernel's state over a ready source set: the registry, the pass's
// flags, and the durable store the boot opened (null without a
// dbPath, or after a failed one — the degraded reason rides).
const kernelStateOf = (
  options: KernelOptions,
  sources: WatchSource[],
  legs: WatchLeg[],
  store: WatchStore | null,
  degraded: string | null,
): KernelState => ({
  ctx: options.ctx,
  debug: options.debug,
  sources,
  legs,
  registry: new Map(),
  failedWrites: new Set(),
  baselineHolds: new Set(),
  sourceOfKind: sourceKindMap(sources),
  polling: false,
  stopped: false,
  pass: Promise.resolve(),
  wakeQueued: false,
  wakeScheduled: false,
  afterPass: options.afterPass,
  store,
  degraded,
  laneSettled: new Map(),
});

export function createWatcherKernel(options: KernelOptions): WatcherKernel {
  const { sources, legs } = readySources(options);
  // The registry's durable store (DV-689 half one): opened once, its
  // rows loaded into the registry before the first poll. An open that
  // fails starts the kernel degraded: the reason is named once, and
  // every registration and the list refuse with it — the daemon serves,
  // but nothing answers an empty list as if nothing was ever registered.
  const { store, degraded } = openRegistryStore(options);
  const state = kernelStateOf(options, sources, legs, store, degraded);
  // The store's rows into the registry, before the adoption walk and
  // the first poll: a restart re-arms what the last process registered,
  // markers intact. A row the stamps have since rewritten (adoption)
  // keeps its registry presence — first one wins, the walk merges
  // nothing into an existing row.
  loadStoreRows(state, options.dbPath ?? "");
  startReloadAdoption(state);
  const timer = setInterval(() => {
    // The lane's settled record spans one delivery burst: cleared when a
    // timer pass starts, so every wake-chained pass of the burst shares
    // the record and a later burst reads none of it.
    if (!state.polling) {
      state.laneSettled.clear();
      state.pass = pollOnce(state);
    }
  }, options.pollMs);
  const controller = startEventPump(state);
  const cleanup = kernelCleanupOf(state, timer, controller);
  return {
    register: registerOf(state),
    forget: forgetOf(state),
    waitReviews: waitReviewsOf(state),
    watches: () => [...state.registry.values()],
    isStopped: () => state.stopped,
    failedWrites: state.failedWrites,
    wake: wakeOf(state),
    // The session's list answer, the registry's rows laid over the
    // session's stamps (DV-689 half one); degraded throws the named
    // reason, never an empty list.
    list: (session: string): Promise<StampRow[]> => listOf(state, session),
    // OpenCode awaits the returned cleanup (packages/plugin/src/promise/
    // adapter.ts, v2.0.29). Each step runs even when the one before
    // throws; the composer appends its own steps after these.
    cleanup,
  };
}

// The kernel's shutdown, in the pre-split step order: the timer, the
// event subscription, the poll-pass wait — each step even when the one
// before throws — then the stopped flag, then the registry's store
// file. The store's rows are already durable; the close just frees the
// handle.
const kernelCleanupOf =
  (
    state: KernelState,
    timer: ReturnType<typeof setInterval>,
    controller: { abort: () => void },
  ): (() => Promise<void>) =>
  async () => {
    await step("timer", () => clearInterval(timer));
    await step("event subscription", () => controller.abort());
    await step("poll pass", () => {
      let waited: ReturnType<typeof setTimeout>;
      return Promise.race([
        state.pass,
        new Promise((resolve) => {
          waited = setTimeout(resolve, CLEANUP_POLL_WAIT_MS);
        }),
      ]).finally(() => clearTimeout(waited));
    });
    state.stopped = true;
    if (state.store) state.store.close();
  };

const step = async (name: string, fn: () => unknown) => {
  try {
    await fn();
  } catch (error) {
    console.error(`[forgejo-watcher] cleanup: ${name} failed: ${error}`);
  }
};
