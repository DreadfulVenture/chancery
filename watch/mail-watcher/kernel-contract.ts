// The watcher kernel's contract: the types the sources and the composer
// import — the kernel context, the event and its privacy contract, the
// source and leg adapters, and the kernel surface the tool definitions
// call.

export type Debug = (op: string, attrs?: Record<string, unknown>) => void;

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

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
};

// The cursor a poll reads: the watch's progress, kernel-persisted on the
// stamp (the delivered markers are the cursor's store) and interpreted
// by the source. `baselinePending` is the stamp-carried register-baseline
// flag, not a first-pass inference — see the header comment.
export type WatchCursor = {
  delivered: Record<string, boolean>;
  baselinePending: boolean;
};

// The per-pass read memo: one read per (source, surface) key, shared by
// every consumer in the pass — the wakes and whatever the composer wires
// after them (the projection this slice).
export type PassMemo = Map<string, unknown>;
export type PassContext = { memo: PassMemo };

export type RegisterRequest = {
  kind?: unknown;
  repo?: unknown;
  ref?: unknown;
  note?: unknown;
  [key: string]: unknown;
};

// The canonical register request, validated by the source's normalize.
export type WatchRowSeed = {
  kind: string;
  repo: string;
  ref: string;
  note: string | null;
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
  claimedBy?: string;
  note?: string;
};

export type ReadyResult<C> =
  | { ok: true; config: C }
  | { ok: false; reason: string };

// The debug ops the kernel emits at the delivery discipline's
// checkpoints. The ops are the source's to name (the id namespaces the
// log lines); a source that says nothing gets generic ones.
export type DeliverCheckpoint = "unstamped" | "already" | "delivered";

// A source adapter. ready() receives the watcher's options block and
// reads its own namespace within it (the forge source's keys are the
// block's own — today's surface; a new source reads config[id]).
export interface WatchSource {
  readonly id: string;
  ready(config: unknown): ReadyResult<unknown>;
  /** The watch kinds the source polls; feeds the registry's adoption. */
  kinds(): readonly string[];
  /**
   * The claim group a kind belongs to, when a second register on the
   * same repo+ref must return the claimed watch instead of a second
   * owner (the forge source's pr and branch share one group). Null when
   * the kind is never claimed.
   */
  claimGroupOf(kind: string): string | null;
  /**
   * Validate and canonicalize one register request. Bad arguments throw
   * for the tool to surface — the error strings are the source's.
   */
  normalize(req: RegisterRequest): WatchRowSeed;
  /**
   * The register-time baseline read, when the kind has one (the
   * forge source's pr-reviews): the events the source already carries
   * at register are the spent backlog. Answers the spent ids; null
   * means the read could not run — the row is stamped baseline-pending
   * and the first poll pass spends its page instead. A throw reads the
   * same.
   */
  baseline?(seed: WatchRowSeed): Promise<Record<string, boolean> | null>;
  /**
   * The pure read: one watch's pass, answering normalized events.
   * cursor === null semantics live in the cursor's fields, not in
   * null — see WatchCursor. Null answers "the read gave nothing usable"
   * (the pass skips; a baseline-pending row keeps its flag); an array
   * answers a successful read (a baseline-pending row spends it, empty
   * or not). Never writes stamps, never delivers.
   */
  poll(
    watch: AdoptedWatch,
    cursor: WatchCursor,
    pass: PassContext,
  ): Promise<WatchEvent[] | null>;
  /**
   * The verdict's detail reads, taken BEFORE the stamp write so that
   * nothing but the mail follows it (today's verdictDetail order). The
   * answer is opaque to the kernel and handed to render. Absent for
   * sources whose events carry no detail.
   */
  prepare?(watch: AdoptedWatch, event: WatchEvent): Promise<unknown>;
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
};
