// The watcher kernel's contract: the types the sources and the composer
// import — the kernel context, the event and its privacy contract, the
// source and leg adapters, and the kernel surface the tool definitions
// call.

import type { StampRow } from "./stamps.ts";

export type Debug = (op: string, attrs?: Record<string, unknown>) => void;

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

// The host's archive stamp (v2.4.1): an epoch-millis number on the
// session info's time.archived, absent on a live session. The string
// branch keeps a datetime-formatted row from misreading as a tiny
// epoch.
export const archivedOf = (info: unknown): number | undefined => {
  const time = isRecord(info) && isRecord(info.time) ? info.time : {};
  const value = time.archived;
  if (typeof value === "number") return value;
  if (typeof value === "string" && value !== "") {
    const numeric = Number(value);
    if (Number.isFinite(numeric)) return numeric;
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
};

// A register-time refusal: the source's baseline read answered a
// terminal "not servable" — a 404, the watched thing absent for the
// credential — not a transient failure. The register refuses named
// instead of stamping a baseline-pending row that can never read.
export class RegisterRefusalError extends Error {}

// The host surface the kernel touches directly: the session reads and
// writes the stamps ride, the synthetic mail leg, and the event bus the
// adoption walk subscribes to.
export type KernelContext = {
  session: {
    get: (input: { sessionID: string }) => Promise<unknown>;
    list: (input?: { cursor?: unknown }) => Promise<unknown>;
    update: (input: {
      sessionID: string;
      metadata: Record<string, unknown>;
    }) => Promise<unknown>;
    synthetic: (input: { sessionID: string; text: string }) => Promise<unknown>;
  };
  event: {
    subscribe: (input: {
      signal: AbortSignal;
    }) => AsyncIterable<{ type: string; data?: unknown }>;
  };
};

// The privacy contract: the only fields an event may carry. `name` is
// the source's own label for the field (structural, not content); the
// kinds are the contract — pointer data and machine status only.
export type WatchField =
  | { kind: "id"; name: string; value: string }
  | { kind: "ref"; name: string; value: string }
  | { kind: "url"; name: string; value: string }
  | { kind: "status"; name: string; value: string }
  | { kind: "measure"; name: string; value: string };

export type WatchEvent = {
  /** The event's once-only identity — the delivered marker's key. */
  id: string;
  /** Source-namespaced structural tag; render and prepare dispatch on it. */
  type: string;
  fields: WatchField[];
  /** Spend-only: the kernel marks the id and never delivers it. */
  baseline?: boolean;
  /** The watch dissolves after this event's one terminal delivery. */
  terminal?: boolean;
  /**
   * Terminal-only: the dissolve is the whole delivery — no mail is
   * rendered or sent, and the settle neither consults nor records the
   * lane's dedup (a silent exit steals no lane-mate's mail). The
   * reviewer watch's close rides this: the PR closed or merged
   * dissolves the watch silently.
   */
  silent?: boolean;
};

// The cursor a poll reads: the watch's progress, kernel-persisted on the
// stamp (the delivered markers are the cursor's store) and interpreted
// by the source. `baselinePending` is the stamp-carried register-baseline
// flag, not a first-pass inference — see the header comment.
// `baselineAt` is the register time (epoch ms) a pending row carries, so
// a source can tell the backlog from what arrived after the register;
// null on a row that is not pending or that carries no time. A pending
// row with no time is never polled: the kernel holds it — there is no
// honest split point, and spending its page would eat real post-register
// events (the kernel's hold).
export type WatchCursor = {
  delivered: Record<string, boolean>;
  baselinePending: boolean;
  baselineAt: number | null;
};

// The per-pass read memo: one read per (source, surface) key, shared by
// every consumer in the pass — the wakes and whatever the composer wires
// after them (the projection this slice).
export type PassMemo = Map<string, unknown>;
export type PassContext = { memo: PassMemo };

// The register-time baseline's answer beside the spent map (DV-812): a
// read that answers row fields too returns this shape; a plain map stays
// the template's own answer. The pr watch's mergeable word rides it —
// the state the register read answered, spent onto the row at creation.
export type BaselineAnswer = {
  spent: Record<string, boolean>;
  mergeableLast?: boolean;
};

export type RegisterRequest = {
  kind?: unknown;
  repo?: unknown;
  ref?: unknown;
  note?: unknown;
  [key: string]: unknown;
};

// The canonical register request, validated by the source's normalize.
// The login and teams fields ride only the reviewer watch's seed: the
// register-time resolve of the token user's identity (the login) and
// the team memberships the kind matches requests against, frozen on
// the row at register. stampRegister spreads them onto the new row.
export type WatchRowSeed = {
  kind: string;
  repo: string;
  ref: string;
  note: string | null;
  login?: string;
  teams?: string[];
};

// The batched wait's probe (PRJ-403): one reviews read at arm time,
// classified. "pending" carries the still-unanswered review requests'
// reviewers and the page's ids as the spent backlog; "nothing" answers
// nothing-pending — no row is created — naming the latest verdict (or
// none) so the caller sees why.
export type WaitLatestVerdict = {
  reviewer: string;
  state: string;
  id: number;
};
export type WaitProbe =
  | { kind: "pending"; reviewers: string[]; spentMap: Record<string, boolean> }
  | { kind: "nothing"; latest: WaitLatestVerdict | null };

// One batch entry's answer (PRJ-403): the tool pairs each with its
// request by index; an entry's failure never takes the batch down.
export type WaitEntryOutcome =
  | { ok: true; pending: true; existing: boolean; id: string }
  | { ok: true; pending: false; latest: WaitLatestVerdict | null }
  | { ok: false; error: string };

// The wait tool's call shape: one kind (the tool's own) and the batch of
// {repo, pr} entries.
export type WaitBatchRequest = {
  kind?: unknown;
  prs?: unknown;
  [key: string]: unknown;
};

// The kernel's in-memory watch: the adopted row plus the source that
// owns it (in-memory only — never stamped).
export type AdoptedWatch = {
  source: string;
  id: string;
  session: string;
  kind: string;
  repo: string;
  ref: string;
  delivered: Record<string, boolean>;
  baseline?: "pending";
  /** The register time (epoch ms) of a baseline-pending row. */
  baselineAt?: number;
  /**
   * The mail target's archive state (DV-806): the host published
   * session.archived for the row's session. A parked row consumes
   * events but wakes nothing — one park per session event, and
   * session.unarchived clears it. Stamped on the row and restored on
   * adoption.
   */
  parked?: true;
  claimedBy?: string;
  note?: string;
  /**
   * The requested reviewers a wait row wakes on (PRJ-403, the
   * pr-review-wait kind): the users named by the unanswered review
   * requests the arm read. Stamped on the row and restored on adoption.
   */
  reviewers?: string[];
  /**
   * The reviewer watch's token-user identity (the github-reviewer
   * kind): the login the aim filter matches requests and mentions
   * against, and the team match keys (prefixed t:/s:/n:) built from
   * GET /user/teams at register — frozen there, by design. Stamped on
   * the row and restored on adoption; a row without them re-resolves
   * lazily in the source (an absent field means the register-time
   * resolve never ran or never succeeded, not an empty set).
   */
  login?: string;
  teams?: string[];
  /**
   * The repo watch's head record (DV-796): the last head sha each
   * PR's wake named, keyed by the PR's index as a string. The before-
   * value the next push's mail reads. The source's annotate hook
   * writes it inside the same stamp patch as the event's marker, so
   * the map and the markers cannot drift; restored on adoption. A PR
   * the watch met at register carries no entry until its first wake —
   * the delivered markers answer for it until then.
   */
  heads?: Record<string, string>;
  /**
   * The pr watch's mergeable word, last seen (DV-812): the boolean the
   * watch last observed on the record read, the value the next pass's
   * fresh word is compared against. The register read spends the state
   * it answered here; the source's annotate hook rewrites it inside
   * the same stamp patch as the wake's marker (and the pending row's
   * baseline spend carries it the same way). Undefined: the field is
   * unknown — the register read answered null, and no trusted word has
   * been read since. Null itself is never written as a value and
   * never wakes. Restored on adoption.
   */
  mergeableLast?: boolean;
};

// The kernel's shared mutable state: the fields the factory's closures
// hold, on one object so the poll machinery and the registration
// surfaces read and write the same state the kernel exposes. The
// registration arms (register, forget, the batched wait) and the pass
// walk all take this by value of reference through kernel.ts's factory.
export type KernelState = {
  ctx: KernelContext;
  debug: Debug;
  sources: WatchSource[];
  legs: WatchLeg[];
  // Adopted watches, keyed by id: the in-memory mirror of the stamps the
  // poller walks. The stamp is the durable record — a reload rebuilds this
  // map from a walk over the live session list, and the delivered markers
  // ride the same stamp, so a restart cannot re-deliver a spent verdict.
  registry: Map<string, AdoptedWatch>;
  // kind → source, first registration wins on a shared kind.
  sourceOfKind: Map<string, WatchSource>;
  // `${watch.id} ${event.id}` for each verdict whose stamp write threw: the
  // write may still have been applied, so a marker found next pass is
  // this instance's, and its mail is still owed.
  failedWrites: Set<string>;
  // The watch ids already complained about for holding: a baseline-
  // pending row with no register time neither spends nor wakes, and its
  // named line — the remedy is re-registering — is said once per watch,
  // not once per pass.
  baselineHolds: Set<string>;
  polling: boolean;
  stopped: boolean;
  pass: Promise<unknown>;
  wakeQueued: boolean;
  wakeScheduled: boolean;
  afterPass?: (memo: PassMemo) => Promise<void> | void;
  /** The durable store (DV-689 half one); null without a dbPath. */
  store: WatchStore | null;
  /**
   * The named reason a degraded kernel refuses registration and the
   * list with — the registry's store failed to open. Null serves.
   */
  degraded: string | null;
  /**
   * The lane's terminal events settled this burst (review 23627): a
   * close whose lane-mate dissolved with its markers still owes the
   * lane one wake, and the second watch's REST word must read the
   * first's webhook-form settle. The map lives from a settle until the
   * next timer tick starts a pass — every wake-chained pass of the
   * burst shares it — and its key is the lane.
   */
  laneSettled: Map<string, Record<string, boolean>>;
};

// The durable store the kernel writes the registry through (DV-689 half
// one): the daemon's own sqlite copy of the stamp rows, opened over
// dbPath. Null when no path was handed in (an in-process composer
// without one) — the stamps alone are today's record — or as a failed
// open, when `degraded` carries the named reason and every registry
// mutation refuses instead of serving a half-tracked registry.
export type WatchStore = {
  loadAll(): StampRow[];
  put(row: StampRow): void;
  del(id: string): void;
  close(): void;
};

export type ReadyResult<C> =
  | { ok: true; config: C }
  | { ok: false; reason: string };

// The checkpoints' debug ops the kernel emits at the delivery discipline's
// checkpoints. The ops are the source's to name (the id namespaces the
// log lines); a source that says nothing gets generic ones. "deduped"
// marks the one wake per event a session's watches answer: another
// watch of the same session already carried the event's mail, so this
// watch marks it spent silently (DV-674's dedup).
export type DeliverCheckpoint =
  | "unstamped"
  | "already"
  | "delivered"
  | "deduped";

// A source adapter. ready() receives the watcher's options block and
// reads its own namespace within it (the Forgejo source's keys are the
// block's own — today's surface; a new source reads config[id]).
export interface WatchSource {
  readonly id: string;
  ready(config: unknown): ReadyResult<unknown>;
  /** The watch kinds the source polls; feeds the registry's adoption. */
  kinds(): readonly string[];
  /**
   * The claim group a kind belongs to, when a second register on the
   * same repo+ref must return the claimed watch instead of a second
   * owner (the Forgejo source's pr and branch share one group). Null when
   * the kind is never claimed.
   */
  claimGroupOf(kind: string): string | null;
  /**
   * Validate and canonicalize one register request. Bad arguments throw
   * for the tool to surface — the error strings are the source's. A
   * source that validates against its external system at register (the
   * PagerDuty service probe) may answer a promise; the kernel awaits it,
   * and a throw reads the same.
   */
  normalize(req: RegisterRequest): WatchRowSeed | Promise<WatchRowSeed>;
  /**
   * The register-time baseline read, when the kind has one (the
   * Forgejo source's pr-reviews): the events the source already carries
   * at register are the spent backlog. Answers the spent ids; null
   * means the read could not run — the row is stamped baseline-pending
   * with the register time, and the first successful poll pass spends
   * the backlog instead. A throw reads the same.
   */
  baseline?(
    seed: WatchRowSeed,
  ): Promise<Record<string, boolean> | BaselineAnswer | null>;
  /**
   * The pure read: one watch's pass, answering normalized events.
   * cursor === null semantics live in the cursor's fields, not in
   * null — see WatchCursor. Null answers "the read gave nothing usable"
   * (the pass skips; a baseline-pending row keeps its flag); an array
   * answers a successful read. On a baseline-pending row the kernel
   * spends the array's baseline events, empty or not, and clears the
   * flag; once that spend commits, any event not marked baseline is
   * delivered the normal way. A pending row with no register time never
   * reaches the source — the kernel holds it (see WatchCursor). Never
   * writes stamps, never delivers.
   */
  poll(
    watch: AdoptedWatch,
    cursor: WatchCursor,
    pass: PassContext,
  ): Promise<WatchEvent[] | null>;
  /**
   * The wait kinds the source arms (PRJ-403): kinds watcher_wait_reviews
   * arms through waitNormalize/waitProbe — and the generic
   * watcher_register refuses, because a blind register would spend its
   * baseline across a currently-pending review, the exact miss the
   * batched wait exists to arm on. Empty by default.
   */
  waitKinds?(): readonly string[];
  /**
   * The wait arm's validation, per batch entry: a {repo, pr} record to
   * the canonical row seed. Bad arguments throw for the per-PR error
   * entry — the messages carry the wait tool's own prefix.
   */
  waitNormalize?(req: { repo?: unknown; pr?: unknown }): WatchRowSeed;
  /**
   * The wait arm's read: one reviews page per seed, the pending
   * classification. A read that cannot run throws the same way — an
   * unreadable arm refuses its entry named and arms nothing, never a
   * baseline-pending row (a first-pass spend is the miss this arm
   * exists to avoid).
   */
  waitProbe?(seed: WatchRowSeed): Promise<WaitProbe>;
  /**
   * The verdict's detail reads, taken BEFORE the stamp write so that
   * nothing but the mail follows it (today's verdictDetail order). The
   * answer is opaque to the kernel and handed to render. Absent for
   * sources whose events carry no detail.
   */
  prepare?(watch: AdoptedWatch, event: WatchEvent): Promise<unknown>;
  /**
   * The event family's second id form (DV-689 review 23627): the
   * families whose events two watch kinds share in one lane carry ids
   * in two forms — the REST read's plain id and the webhook delivery's
   * content-derived id name the same event. The kernel's lane dedup
   * asks the source whether a lane-mate's delivered map already holds
   * this event under either form; the exact-form match is the kernel's
   * own check. Absent for sources whose ids have one form.
   */
  laneSpent?(
    watch: AdoptedWatch,
    event: WatchEvent,
    delivered: Record<string, boolean>,
  ): boolean;
  /**
   * Whether the event's lane dedup consults and writes the lane's
   * settled record (DV-787): an event whose lane-mate may dissolve with
   * its delivered markers — the close settles the record today; the
   * scheduled merge joins it, since the same close can end the lane-mate that
   * carried the scheduled merge's marker before the other watch of the lane polls.
   * Absent for events whose lane dedup needs only the lane-mate's own
   * row (the run and review families).
   */
  laneSettles?(event: WatchEvent): boolean;
  /**
   * The source's row hygiene, run inside the mark's stamp patch, after
   * the event's delivered marker is set and before the write commits.
   * The kernel owns every stamp write; the hook shapes the source's own
   * row — the PagerDuty source writes each marker's age (the key its
   * prune reads) and drops the markers its read window has aged out,
   * inside the very patch that grows the map — and may keep the
   * source's own in-memory watch record current in the same call (the
   * repo watch's heads map, the before-value the next push's mail
   * reads) — the mergeable word's memory side rides the committed hook
   * instead, never the patch (DV-812). The baseline spend's patch calls
   * the hook for the events it spends too (the mergeable leg's
   * pending-row word rides it), so a baseline event can reach the hook
   * where none did before; sources whose baseline events must stay
   * row-blind guard on the event's baseline flag. Absent for sources
   * whose rows carry nothing beyond the markers.
   */
  annotate?(watch: AdoptedWatch, event: WatchEvent, row: StampRow): void;
  /**
   * The delivered event's committed state (DV-812): run once the mark's
   * stamp write has committed, with the row the write carried, before
   * the store row is put. The mark's in-patch annotate shapes only the
   * row copy — a failed write leaves it discarded and the row exactly
   * as it was — and this hook moves the memory side, so the source's
   * in-memory watch record agrees with the committed row on every path
   * through the mark (the mergeable leg's last seen value; the spent
   * path reconciles from the row that already carries the word). A
   * failed write never reaches it, and the stale word rides the next
   * pass's re-attempt. Absent for sources whose watches carry nothing
   * to reconcile.
   */
  committed?(watch: AdoptedWatch, event: WatchEvent, row: StampRow): void;
  /** The verdict: the wake text the kernel delivers verbatim. */
  render(watch: AdoptedWatch, event: WatchEvent, detail: unknown): string;
  /** The checkpoints' debug ops, source-named. Optional. */
  debugOp?(
    checkpoint: DeliverCheckpoint,
    watch: AdoptedWatch,
    event: WatchEvent,
  ): { op: string; attrs?: Record<string, unknown> };
}

// A legacy leg: a not-yet-migrated source's pass, run inside the kernel's
// pass with the same isolation. It may write its own row family through
// the kernel's stamp machinery; the kernel never adopts its rows.
export type WatchLeg = {
  id: string;
  poll: () => Promise<void>;
};

export type KernelOptions = {
  ctx: KernelContext;
  debug: Debug;
  pollMs: number;
  /**
   * The sources' shared config surface (the watcher's options block),
   * handed to each source's ready() once at construction; each source
   * reads its own namespace within it. Omitted: every source stands.
   */
  config?: unknown;
  sources: WatchSource[];
  legs?: WatchLeg[];
  /** The composer's own after-stage (the projection sync this slice). */
  afterPass?: (memo: PassMemo) => Promise<void>;
  /**
   * The watch registry's durable store's home (DV-689 half one): the
   * projection database's sqlite file, whose watch_registry table the
   * kernel opens, loads at boot, and writes every registry mutation
   * through. Omitted: the stamps alone are the record, today's shape.
   * Present but unopenable: the kernel starts degraded (the `degraded`
   * reason) and registration refuses named.
   */
  dbPath?: string;
};

export type RegisterOutcome =
  | { outcome: "claimed"; id: string; claimedBy: string }
  | { outcome: "existing"; id: string }
  | {
      outcome: "registered";
      id: string;
      kind: string;
      repo: string;
      ref: string;
    };

export type WatcherKernel = {
  register(req: RegisterRequest, caller: string): Promise<RegisterOutcome>;
  forget(id: string, caller: string): Promise<void>;
  /**
   * The batched wait arm (PRJ-403): one batch of {repo, pr} entries,
   * each fanned into its own registry row when its probe reads pending,
   * and each answered immediately in the request's order — armed (row
   * id), nothing-pending (the latest verdict or none), or the entry's
   * own named error. Never blocks and never delivers here; the wake is
   * the row's own poll pass, one terminal mail then the row dissolves.
   */
  waitReviews(
    req: WaitBatchRequest,
    caller: string,
  ): Promise<WaitEntryOutcome[]>;
  watches(): AdoptedWatch[];
  isStopped(): boolean;
  failedWrites: Set<string>;
  cleanup(): Promise<void>;
  /**
   * The ingest's wake (PRJ-542): a verified webhook delivery asks for a
   * pass now, not at the next timer tick. The ask re-arms one more pass
   * when a pass is already in flight — one pass at a time, the same
   * rule the timer runs under, and no new stamp write or delivery path.
   */
  wake(): void;
  /**
   * The session's watches, the registry's rows for the session laid over
   * its stamp rows (DV-689 half one): the registry wins by id, the
   * stamp-only rows (a legacy leg's own family) ride as-is. The route's
   * list serves this, so an answer reflects the watches that will poll,
   * not only what a host metadata write survived. A degraded kernel
   * throws the named reason instead of answering an empty list.
   */
  list(session: string): Promise<StampRow[]>;
};
