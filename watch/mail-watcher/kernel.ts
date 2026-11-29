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
//   on the stamp — the first pass spends its page and wakes nobody. A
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
// - A not-yet-migrated source (PagerDuty this slice) rides as a legacy
//   leg: it may write its own row family through the kernel's stamp
//   machinery, exactly as it does today. The kernel never resets or
//   rewrites the rows it does not adopt — a patch touches only the row
//   it matched by id — so a legacy row's delivered markers stay its
//   owner's, and nothing re-wakes.
//
// The stamp is host-opaque and written back whole: a fresh read, the
// watches subtree patched, the full record sent back — setMetadata
// replaces the record, so writing the subtree alone would drop the rest
// of the record. A session that no longer answers is a stamp that left
// with it: reads come back undefined and callers keep the watch unmarked.

const CLEANUP_POLL_WAIT_MS = 2_000;

// The kernel's contract (the types the sources and the composer import)
// lives in kernel-contract.ts; the durable stamp I/O lives in stamps.ts.
// The kernel is the only writer of the registry, so every stamp mutation
// rides the stamps.ts helpers, and every importer keeps its kernel.ts
// import path.
import {
  isRecord,
  type AdoptedWatch,
  type Debug,
  type DeliverCheckpoint,
  type KernelContext,
  type KernelOptions,
  type PassMemo,
  type RegisterOutcome,
  type RegisterRequest,
  type WatcherKernel,
  type WatchEvent,
  type WatchLeg,
  type WatchRowSeed,
  type WatchSource,
} from "./kernel-contract.ts";
export {
  isRecord,
  type AdoptedWatch,
  type Debug,
  type DeliverCheckpoint,
  type KernelContext,
  type KernelOptions,
  type PassContext,
  type PassMemo,
  type ReadyResult,
  type RegisterOutcome,
  type RegisterRequest,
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
  stampRowOf,
  writeStamps,
  type StampRow,
} from "./stamps.ts";
export { patchStamps, readStamps, stampOf, writeStamps };
export type { StampRow };

// The privacy contract's field kinds: the only
// fields a source event may carry. Enforced at the kernel's boundary on
// every event, so a source author has nowhere to put a comment body.
const FIELD_KINDS = new Set(["id", "ref", "url", "status", "measure"]);

// The event's and the field's full key sets: a key outside them is
// refused like a bad kind — the event is the contract, exactly, and
// nothing rides in under an unnamed key.
const EVENT_KEYS = new Set(["id", "type", "fields", "baseline", "terminal"]);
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

// The delivered map's reads go through the object's own keys only: an
// event id that shadows a prototype member ("toString", "__proto__")
// must neither read as spent (a silent drop) nor write into the
// prototype. The writes are computed-key defines — own properties, safe
// for any id.
const ownedDelivered = (delivered: unknown, id: string): boolean =>
  isRecord(delivered) && Object.prototype.hasOwnProperty.call(delivered, id);

// The kernel's shared mutable state: the fields the factory's closures
// held, on one object so the pass machinery below reads and writes the
// same state the returned kernel exposes.
type KernelState = {
  ctx: KernelContext;
  debug: Debug;
  sources: WatchSource[];
  legs: WatchLeg[];
  // Adopted watches, keyed by id: the in-memory mirror of the stamps the
  // poller walks. The stamp is the durable record — a reload rebuilds this
  // map from a walk over the live session list, and the delivered markers
  // ride the same stamp, so a restart cannot re-deliver a spent verdict.
  registry: Map<string, AdoptedWatch>;
  // `${watch.id} ${event.id}` for each verdict whose stamp write threw: the
  // write may still have been applied, so a marker found next pass is
  // this instance's, and its mail is still owed.
  failedWrites: Set<string>;
  // kind → source, first registration wins on a shared kind.
  sourceOfKind: Map<string, WatchSource>;
  polling: boolean;
  stopped: boolean;
  pass: Promise<unknown>;
  wakeQueued: boolean;
  wakeScheduled: boolean;
  afterPass?: (memo: PassMemo) => Promise<void> | void;
};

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

// Adoption reads without writing: a row whose kind sits outside the
// registered kinds (a legacy leg's own row family) keeps its delivered
// markers exactly as its owner wrote them; nothing rebuilds it.
function adoptInto(
  state: KernelState,
  sessionID: string,
  metadata: unknown,
): void {
  const rows = stampOf(metadata);
  if (!rows) return;
  for (const row of rows) {
    if (!isRecord(row) || typeof row.id !== "string" || !row.id) continue;
    const source = state.sourceOfKind.get(String(row.kind));
    if (!source) continue;
    if (state.registry.has(row.id)) continue;
    const session =
      typeof row.session === "string" && row.session ? row.session : sessionID;
    const watch: AdoptedWatch = {
      source: source.id,
      id: row.id,
      session,
      kind: String(row.kind),
      repo: typeof row.repo === "string" ? row.repo : "",
      ref: typeof row.ref === "string" ? row.ref : "",
      delivered: isRecord(row.delivered)
        ? ({ ...row.delivered } as Record<string, boolean>)
        : {},
      // A register whose own baseline read could not run leaves the
      // baseline to the first poll pass; the marker rides the stamp so
      // a reload does not turn it back into a backlog wake.
      ...(row.baseline === "pending" ? { baseline: "pending" as const } : {}),
      ...(row.claimedBy && typeof row.claimedBy === "string"
        ? { claimedBy: row.claimedBy }
        : {}),
      ...(row.note && typeof row.note === "string" ? { note: row.note } : {}),
    };
    state.registry.set(row.id, watch);
    state.debug("watch.adopted", {
      id: watch.id,
      session: watch.session,
      kind: watch.kind,
    });
  }
}

// Reload adoption: watches stamped on live sessions carry
// `chancery.watches` in durable metadata, so an activation that starts
// late re-adopts them from a cross-directory walk instead of losing
// their verdicts. The paging cap keeps a pathological session list from
// spinning the loop (the module's walk shape).
function startReloadAdoption(state: KernelState): void {
  void (async () => {
    try {
      let cursor: unknown;
      for (let page = 0; page < 10; page += 1) {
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
        cursor = Array.isArray(listed)
          ? undefined
          : (listed as { cursor?: { next?: unknown } })?.cursor?.next;
        if (!cursor) break;
      }
    } catch (error) {
      console.error(`[forgejo-watcher] reload adoption failed: ${error}`);
    }
  })();
}

const opsOf = (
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
  state.debug("watch.dissolved", { id: watch.id });
};

// The verdict's mail leg: the stamp write has committed, so the mail is
// sent, stopped or not — a miss is said, never retried (the module's
// mail rule).
const sendVerdictMail = async (
  state: KernelState,
  watch: AdoptedWatch,
  mail: string,
) => {
  try {
    await state.ctx.session.synthetic({ sessionID: watch.session, text: mail });
  } catch (error) {
    console.error(
      `[forgejo-watcher] mail delivery to ${watch.session} failed: ${error}`,
    );
  }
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
const markDelivered = async (
  state: KernelState,
  source: WatchSource,
  watch: AdoptedWatch,
  event: WatchEvent,
): Promise<{
  spent: boolean;
  next: unknown;
  detail: unknown;
  stopped: boolean;
}> => {
  const detail = source.prepare
    ? await source.prepare(watch, event)
    : undefined;
  if (state.stopped) {
    return { spent: false, next: undefined, detail, stopped: true };
  }
  // A fresh stamp already marking this event was written either by this
  // instance, in a write that threw after it was applied (this instance
  // mails it now), or by another instance (one cleaned up mid-verdict)
  // after this one adopted the watch (that instance mails it).
  const attempt = `${watch.id} ${event.id}`;
  let spent = false;
  const next = await patchStamps(
    state.ctx,
    state.debug,
    watch.session,
    (rows) => {
      const row = rows.find((candidate) => candidate?.id === watch.id);
      if (!row) return null;
      if (ownedDelivered(row.delivered, event.id)) {
        if (state.failedWrites.has(attempt)) return rows;
        spent = true;
        return null;
      }
      row.delivered = {
        ...(isRecord(row.delivered) ? row.delivered : {}),
        [event.id]: true,
      };
      return rows;
    },
  );
  return { spent, next, detail, stopped: false };
};

// Mark first, deliver second: a verdict is delivered once, ever — the
// stamp write makes the event's verdict spent even if the mail leg then
// fails, and that miss is said, not retried (the module's mail rule).
const deliver = async (
  state: KernelState,
  source: WatchSource,
  watch: AdoptedWatch,
  event: WatchEvent,
) => {
  if (state.stopped) return;
  const { spent, next, detail, stopped } = await markDelivered(
    state,
    source,
    watch,
    event,
  );
  if (stopped) {
    opsOf(state, source, watch, event, "unstamped");
    return;
  }
  if (spent) {
    watch.delivered[event.id] = true;
    opsOf(state, source, watch, event, "already");
    return;
  }
  if (next === null) {
    state.registry.delete(watch.id);
    state.debug("watch.forgotten", { id: watch.id, [event.type]: event.id });
    return;
  }
  if (next === undefined) {
    state.registry.delete(watch.id);
    state.debug("watch.inert", { id: watch.id, [event.type]: event.id });
    return;
  }
  if (next === false) {
    // The stamp write failed: the verdict may not be marked, and the
    // next pass re-attempts and mails. Sending the mail now would
    // double-deliver on the next pass.
    state.failedWrites.add(`${watch.id} ${event.id}`);
    return;
  }
  state.failedWrites.delete(`${watch.id} ${event.id}`);
  watch.delivered[event.id] = true;
  const mail = source.render(watch, event, detail);
  await sendVerdictMail(state, watch, mail);
  opsOf(state, source, watch, event, "delivered");
};

// The close's stamp write: mark the terminal event, and when the row
// was already marked, remove it on the same write — the mail decision
// is made against failedWrites after it commits.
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

// A terminal event's one mail, before the watch dissolves: the stamp
// discipline is the verdict's, staged — mark the close on the row,
// mail, then remove the row. The marker is the once-only record, so a
// mail miss is said and never retried, and the dissolve is only ever
// attempted after this pass's marker write committed.
const settleTerminal = async (
  state: KernelState,
  source: WatchSource,
  watch: AdoptedWatch,
  event: WatchEvent,
) => {
  if (state.stopped) return;
  const attempt = `${watch.id} ${event.id}`;
  const { spentOrOwed, next } = await markTerminal(state, watch, event);
  if (next === undefined) {
    state.registry.delete(watch.id);
    state.debug("watch.inert", { id: watch.id });
    return;
  }
  if (next === null) {
    state.registry.delete(watch.id);
    state.debug("watch.forgotten", { id: watch.id });
    return;
  }
  if (next === false) {
    if (spentOrOwed) return;
    // The mark may have applied: the next pass re-reads, finds the
    // marker, and mails it as its own failed write.
    state.failedWrites.add(attempt);
    opsOf(state, source, watch, event, "unstamped");
    return;
  }
  if (spentOrOwed && !state.failedWrites.has(attempt)) {
    // Another pass or instance marked the close and holds the mail:
    // the removal (committed above) is this pass's whole job.
    state.registry.delete(watch.id);
    opsOf(state, source, watch, event, "already");
    return;
  }
  // This pass's write committed: any attempt it retired is spent, and a
  // fresh mark carries the mail.
  state.failedWrites.delete(attempt);
  if (!spentOrOwed) watch.delivered[event.id] = true;
  const mail = source.render(watch, event, undefined);
  await sendVerdictMail(state, watch, mail);
  opsOf(state, source, watch, event, "delivered");
  if (!spentOrOwed) {
    await dissolveWatch(state, watch);
    return;
  }
  // Owed mail, retired above: the removal rode the same committed write.
  state.registry.delete(watch.id);
  state.debug("watch.dissolved", { id: watch.id });
};

// The baseline spend: a register whose own baseline read could not run
// (the source was down, the entry unusable) left the baseline to this
// pass — the page as it stands is the backlog, spent whole, waking
// nobody. The spend sends no mail, so a write that failed after
// applying needs no failedWrites record — the next pass reads the
// taken marker and wakes nothing either way.
const spendBaseline = async (
  state: KernelState,
  source: WatchSource,
  watch: AdoptedWatch,
  events: WatchEvent[],
) => {
  const ids = events
    .filter((event) => event.baseline === true)
    .map((event) => event.id);
  const spent = await patchStamps(
    state.ctx,
    state.debug,
    watch.session,
    (rows) => {
      const row = rows.find((candidate) => candidate?.id === watch.id);
      if (!row) return null;
      row.delivered = {
        ...(isRecord(row.delivered) ? row.delivered : {}),
        ...Object.fromEntries(ids.map((id) => [id, true])),
      };
      delete row.baseline;
      return rows;
    },
  );
  if (spent === null) {
    state.registry.delete(watch.id);
    state.debug("watch.forgotten", { id: watch.id });
    return;
  }
  if (spent === undefined) {
    state.registry.delete(watch.id);
    state.debug("watch.inert", { id: watch.id });
    return;
  }
  if (spent === false) return;
  watch.baseline = undefined;
  for (const id of ids) watch.delivered[id] = true;
  // The family's historical op name for the spend — the forge source's
  // pr-reviews is the spender this slice — kept so the MEMORY_SPAN_LOG
  // debug surface reads exactly as before.
  state.debug("review.baseline.spent", { id: watch.id, count: ids.length });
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
    await deliver(state, source, watch, event);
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
  };
  const events = await source.poll(watch, cursor, { memo });
  if (events === null) return;
  if (cursor.baselinePending) {
    // The privacy contract holds on the spend path too: a baseline
    // event outside the union is refused exactly as a deliverable one
    // — said once, never marked.
    const spendable: WatchEvent[] = [];
    for (const event of events) {
      const why = eventWhy(event);
      if (why) {
        refuseEvent(state, source, watch, event, why);
        continue;
      }
      spendable.push(event);
    }
    await spendBaseline(state, source, watch, spendable);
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

// One reviewer-owner per claim group: a second register on the same
// repo+ref returns the claimed watch instead of creating a second
// owner.
const claimedOutcome = (
  state: KernelState,
  source: WatchSource,
  seed: WatchRowSeed,
): RegisterOutcome | undefined => {
  const claimGroup = source.claimGroupOf(seed.kind);
  if (claimGroup === null) return undefined;
  const claimed = [...state.registry.values()].find(
    (watch) =>
      source.claimGroupOf(watch.kind) === claimGroup &&
      watch.repo === seed.repo &&
      watch.ref === seed.ref,
  );
  if (!claimed) return undefined;
  state.debug("watch.claimed", { id: claimed.id, ref: seed.ref });
  return {
    outcome: "claimed",
    id: claimed.id,
    claimedBy: claimed.session,
  };
};

// The register-time baseline: the source's own read. A read that
// cannot run leaves the row baseline-pending — the first poll pass
// spends its page instead, so the backlog never wakes, whatever the
// timing.
const baselineOf = async (
  source: WatchSource,
  seed: WatchRowSeed,
): Promise<{ spentMap: Record<string, boolean>; pending: boolean }> => {
  let spentMap: Record<string, boolean> = {};
  let pending = false;
  if (source.baseline) {
    try {
      const spent = await source.baseline(seed);
      if (spent === null) pending = true;
      else spentMap = spent;
    } catch {
      pending = true;
    }
  }
  return { spentMap, pending };
};

// The register's stamp write: the new watch rides its session's stamp,
// and a write that cannot commit refuses the register named.
const stampRegister = async (
  state: KernelState,
  source: WatchSource,
  seed: WatchRowSeed,
  claimGroup: string | null,
  spentMap: Record<string, boolean>,
  pending: boolean,
  caller: string,
): Promise<RegisterOutcome> => {
  const watch: AdoptedWatch = {
    source: source.id,
    id: `w-${crypto.randomUUID().slice(0, 8)}`,
    session: caller,
    kind: seed.kind,
    repo: seed.repo,
    ref: seed.ref,
    ...(claimGroup !== null ? { claimedBy: caller } : {}),
    ...(pending ? { baseline: "pending" as const } : {}),
    ...(seed.note ? { note: seed.note } : {}),
    delivered: spentMap,
  };
  const stamped = await patchStamps(state.ctx, state.debug, caller, (rows) => [
    ...rows,
    stampRowOf(watch),
  ]);
  if (stamped === false || stamped === undefined) {
    throw new Error(
      `[forgejo-watcher] watcher_register: the stamp write to ${caller} failed; try again`,
    );
  }
  state.registry.set(watch.id, { ...watch });
  state.debug("watch.registered", { id: watch.id, ref: seed.ref });
  return {
    outcome: "registered",
    id: watch.id,
    kind: seed.kind,
    repo: seed.repo,
    ref: seed.ref,
  };
};

// The family tool surface calls these; the tool definitions and their
// schemas stay with the composer.
const registerOf = (state: KernelState) => {
  return async (
    rawReq: RegisterRequest,
    caller: string,
  ): Promise<RegisterOutcome> => {
    const req: RegisterRequest = rawReq ?? {};
    const kind = String(req.kind || "").trim();
    const source = state.sources.find((candidate) =>
      candidate.kinds().includes(kind),
    );
    if (!source) {
      throw new Error(
        `watcher_register: kind must be one of ${state.sources
          .flatMap((candidate) => candidate.kinds())
          .join(", ")} (got ${JSON.stringify(req.kind)})`,
      );
    }
    const seed = source.normalize(req);
    const claimed = claimedOutcome(state, source, seed);
    if (claimed) return claimed;
    const own = [...state.registry.values()].find(
      (watch) =>
        watch.session === caller &&
        watch.kind === seed.kind &&
        watch.repo === seed.repo &&
        watch.ref === seed.ref,
    );
    if (own) return { outcome: "existing", id: own.id };
    const { spentMap, pending } = await baselineOf(source, seed);
    const claimGroup = source.claimGroupOf(seed.kind);
    return stampRegister(
      state,
      source,
      seed,
      claimGroup,
      spentMap,
      pending,
      caller,
    );
  };
};

const forgetOf = (state: KernelState) => {
  return async (id: string, caller: string) => {
    const held = state.registry.get(id);
    if (!held) throw new Error(`watcher_forget: no such watch ${id}`);
    if (held.session !== caller) {
      throw new Error(
        `watcher_forget: watch ${id} is claimed by ${held.session}; only its owner can forget it`,
      );
    }
    const rows = await readStamps(state.ctx, state.debug, caller);
    const remaining = (rows ?? []).filter((row) => row?.id !== id);
    const written = await writeStamps(state.ctx, caller, remaining);
    if (!written) {
      throw new Error(
        `watcher_forget: the stamp write failed; the watch ${id} stays until a later forget`,
      );
    }
    state.registry.delete(id);
    state.debug("watch.forgotten", { id });
  };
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
                if (watch.session === data.sessionID)
                  state.registry.delete(watch.id);
              }
              break;
            }
          }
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

export function createWatcherKernel(options: KernelOptions): WatcherKernel {
  const { sources, legs } = readySources(options);
  const state: KernelState = {
    ctx: options.ctx,
    debug: options.debug,
    sources,
    legs,
    registry: new Map(),
    failedWrites: new Set(),
    sourceOfKind: sourceKindMap(sources),
    polling: false,
    stopped: false,
    pass: Promise.resolve(),
    wakeQueued: false,
    wakeScheduled: false,
    afterPass: options.afterPass,
  };
  startReloadAdoption(state);
  const timer = setInterval(() => {
    if (!state.polling) state.pass = pollOnce(state);
  }, options.pollMs);
  const controller = startEventPump(state);
  return {
    register: registerOf(state),
    forget: forgetOf(state),
    watches: () => [...state.registry.values()],
    isStopped: () => state.stopped,
    failedWrites: state.failedWrites,
    wake: wakeOf(state),
    // OpenCode awaits the returned cleanup (packages/plugin/src/promise/
    // adapter.ts, v2.0.29). Each step runs even when the one before
    // throws; the composer appends its own steps after these.
    cleanup: async () => {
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
    },
  };
}

const step = async (name: string, fn: () => unknown) => {
  try {
    await fn();
  } catch (error) {
    console.error(`[forgejo-watcher] cleanup: ${name} failed: ${error}`);
  }
};
