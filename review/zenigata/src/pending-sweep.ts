/**
 * The pending sweep (DV-620): the forge reviews page answers whether the
 * deployment still owes zenigata a verdict — an unanswered review request
 * naming the bot's login, the marker's id newer than every verdict row's
 * (the comparison the mail-watcher's review-wait tool proved). The sweep
 * walks each allowed repo's open pull requests, classifies each through
 * the adapter, fires what it has never heard a review request for, and
 * hands the set to the status surface.
 *
 * Never heard is the trigger gate, and the clock it trusts is named: no
 * wall clock. The gate's identity leg closes on the request's own
 * generation — a fire carries the generation in its event id (the
 * hourly's `sweep-pinned-<the request's row id>`; the boot's first fire
 * rides the same row-only id, the boot's refires of a moved head pin
 * the head in theirs, `sweep-pinned-<row>@<head>`, DV-713), and the
 * journal records that acceptance carries, so the next pass hears its
 * own fire by identity and stands down whatever the fork skew between
 * the forge's clock and the bot's is. The stamp leg
 * remains, as the provisional quiesce for webhook-heard generations: the
 * forge's submission stamp orders against the journal record stamps,
 * which come from a second clock. Both directions are bounded — the
 * miss costs at most one fire per generation (the identity leg takes it
 * from there), and the block holds at most STAMP_LEG_BOUND_PASSES
 * passes per generation, so a late record from an older generation
 * cannot hold the fresh marker the sweep exists for any longer than
 * that one fire costs. A request with no comparable stamp never fires,
 * for the same reason in the other direction. A newer request (a fresh
 * marker, a new row id) is a new generation the gate has never heard,
 * whatever its stamp says. A fire is the bot's own fire (DV-784): the
 * intake guard exempts it from the external-requester gate, the guard's
 * fork check still applies to it, and a fire skipped for another reason
 * — the queue's bound, a fork — journals once per request generation
 * and stands quiet, the refusal's record carrying the fire's head when
 * the event named one (DV-713): a record with no head is no evidence
 * about the head.
 *
 * The boot reconcile (DV-713): the boot's own pass answers the forge's
 * truth directly — every PR whose pending request still stands is
 * measured against the journal at the PR's current head. The fire's
 * key is the HEAD, not the request row alone: the journal records the
 * fire's head sha beside the generation (the acceptance's start record,
 * the run's own review record, and the refusal a queue-bound skip or a
 * dispatch failure journals), and the pass holds when the journal owns
 * a fire at the current head — match-any, whichever record is newest;
 * a revisited head stands on the fire its verdict owns. A head move is
 * a fresh answer owed: the refire pins the head in its event id
 * (`sweep-pinned-<row>@<head>`), a fresh identity the retry gate has
 * never counted; a first fire carries the row-only id the hourly fires
 * do. A run that failed at one head retries per the retry policy (the
 * rearm chain), not the reconcile; the forge's stale flag on the old
 * review is corroboration, never the trigger — the head sha is the
 * pipeline's own fact, the stale flag the forge's display state. No
 * stamp leg: its clock-mistrust quiesce is the hourly pass's business.
 * A failed attempt left the request outstanding, and at a moved head
 * the restart's whole point is to answer it — the pass fires, and a
 * failing run answers through the rearm chain (DV-703) exactly as any
 * review run does; at the same head the chain owns the retry, and the
 * boot's hold stands. The identity leg stays: per row for the hourly
 * passes, per (row, head) for the boot — one fire is the whole dedup
 * memory, and the journal's own acceptance stands the hourly sweep
 * down. No pass cap: a restart-drained backlog enqueues whole, bounded
 * by the review limiter and the intake's queue bound.
 *
 * The walk's repo scope is the bot's own audited set (DV-713 review):
 * the repos the journal carries records for, and nothing else — the
 * sweeps read no allowlist of the deployment's; the audited history is
 * the set the bot serves.
 */

import type { Config } from "./config.js";
import { REPO_PATTERN } from "./contracts/forge.js";
import type {
  ForgeAdapter,
  PendingReviewRequest,
  ReviewRequestedEvent,
} from "./contracts/forge.js";
import type { Clock, Logger } from "./ctx.js";
import { journalPath, walkJournal, type JournalLine } from "./journal.js";
import { redactSecrets } from "./redact.js";

/** The sweep timer's cadence: one pass an hour, plus one at boot. */
export const PENDING_SWEEP_INTERVAL_MS = 60 * 60 * 1000;

/**
 * The pass's fire cap: a backlog drains at this size per pass instead of
 * detonating the review queue, with the remainder visible as pending on
 * the status surface.
 */
export const PENDING_SWEEP_PER_PASS_FIRES = 5;

/**
 * The sweep event's requester. The space is deliberate: no real forge
 * login can claim it.
 */
export const SWEEP_REQUESTER_LOGIN = "zenigata pending-sweep";

const SWEEP_EVENT_PREFIX = "sweep-pinned-";

export const createSweepEvent = (
  row: SweepEventRow,
  headSha?: string,
): ReviewRequestedEvent => ({
  kind: "review_requested",
  eventId: `${SWEEP_EVENT_PREFIX}${row.requestRowId}`,
  repo: row.repo,
  pr: row.pr,
  requesterLogin: SWEEP_REQUESTER_LOGIN,
  commentId: "",
  text: "",
  origin: "internal",
  ...(headSha === undefined ? {} : { headSha }),
});

/**
 * The boot reconcile's refire for a moved head (DV-713): the head rides
 * the event id beside the row — a fresh identity the retry gate has
 * never counted, so the fire for new content runs while a replay of a
 * spent generation stays refused — and the event records the head it
 * fired for, the acceptance's journal line beside the generation.
 */
const createHeadPinnedSweepEvent = (
  row: SweepEventRow,
  headSha: string,
): ReviewRequestedEvent => ({
  kind: "review_requested",
  eventId: `${SWEEP_EVENT_PREFIX}${row.requestRowId}@${headSha}`,
  repo: row.repo,
  pr: row.pr,
  requesterLogin: SWEEP_REQUESTER_LOGIN,
  commentId: "",
  text: "",
  origin: "internal",
  headSha,
});

export const isSweepFire = (eventId: string): boolean =>
  eventId.startsWith(SWEEP_EVENT_PREFIX);

/** One pending request's row on the sweep's answer and the status surface. */
export interface PendingRow {
  repo: string;
  pr: number;
  /** The adapter's own login, when the unanswered request names it. */
  requestedBy: string[];
  /** The request's row id, stable while it stays unanswered. */
  requestRowId: string;
  /** When the request was made, when the forge named it. */
  submittedAt?: string;
  /**
   * fired — the pass triggered the run; blocked — the journal shows the
   * bot already heard this generation; pending — known pending but not
   * fired (the pass's cap, or no comparable submission stamp); unreadable
   * — the classification read refused and answers nothing.
   */
  status: "fired" | "blocked" | "pending" | "unreadable";
  /** Why the row stands blocked, pending, or unreadable. */
  detail?: string;
}

export interface SweepEventRow {
  repo: string;
  pr: number;
  requestRowId: string;
}

export interface PendingSweepSummary {
  /** The pass's clock stamp — every row is as stale as this says. */
  syncedAt: string;
  /** The repos the pass walked. */
  repos: number;
  /** Repos or reads that refused; the log names each. */
  failures: number;
  rows: PendingRow[];
}

export interface PendingSweeper {
  /**
   * One pass over the allowed repos. The boot pass is fed the server's
   * own boot walk so the boot pays for one journal read; later passes
   * re-scan the file, as the retention sweep does.
   */
  sweepOnce(lines?: JournalLine[]): Promise<PendingSweepSummary>;
  /**
   * The boot reconcile (DV-713): the restart's own reconciliation. The
   * same walk, the forge's truth alone: every pending request the
   * journal does not already own a fire for at the pull request's
   * current head is enqueued — a head move since the journaled fire is
   * a fresh answer owed — whatever a past run's stamp says. The boot
   * pass is fed the server's own boot walk, as sweepOnce's boot trip
   * is.
   */
  reconcileBoot(lines?: JournalLine[]): Promise<PendingSweepSummary>;
  /** The latest pass's answer, for the status surface. */
  lastSummary(): PendingSweepSummary | null;
}

// The pass's first read: what the journal hears, per repo#pr. Two legs:
// the sweep's own fires, keyed by the event id it carries (the newest
// record each id carries, review-start records included), and the
// newest review-record stamp any record leaves — the webhook-hearings
// pool. A reply record is a different lane — it never answers a review
// request and cannot block one.
type Hearing = { ts: number; what: string };
type Hearings = Map<
  string,
  { own: Map<string, Hearing>; stamp: Hearing | null }
>;

/**
 * The boot reconcile's per-row hearing (DV-713): every sweep-fire record
 * the journal carries for each request row. A head-keyed fire id
 * (`sweep-pinned-<row>@<head>`) groups under the row before the `@`; the
 * head itself reads from the record's own headSha field. A record with
 * no head is no evidence about the head — it joins neither the heads
 * map nor the move comparison — so the heads map keeps every head a
 * fire actually named (the newest record at each), and the newest
 * HEADED record is the move check's word.
 */
type RowFires = {
  /** Every head a fire record named, the newest record at each. */
  heads: Map<string, { ts: number; what: string }>;
  /** The newest record whatever it names: the hold detail's word. */
  newest?: { ts: number; what: string };
  /** The newest record that carries a head: the move check's word. */
  newestHeaded?: { ts: number; what: string; head: string };
};
type SweepFireHearings = Map<string, Map<string, RowFires>>;

// The request row a sweep-fire event id carries: the id's own tail, the
// head-keyed refire's row before the `@`. The split trusts the row id
// to never carry `@` itself — today's adapter mints numeric ids — so a
// row id spelling that admitted `@` would group a row-only fire's
// records under the truncated row and the boot would miss them; bind a
// new adapter to the alphabet at its id mint. The alphabet is
// documented here, not enforced — no test drives an id carrying `@`
// through the split.
const sweepFireRowOf = (eventId: string): string => {
  const rest = eventId.slice(SWEEP_EVENT_PREFIX.length);
  const at = rest.indexOf("@");
  return at === -1 ? rest : rest.slice(0, at);
};

// One sweep-fire record's hearing (DV-713): the boot's per-row map
// folds the record into the row's heads map and newest words, a
// headless record joining the newest word alone.
const hearSweepFire = (
  sweepFires: SweepFireHearings,
  key: string,
  eventId: string,
  headSha: unknown,
  stamp: number,
  what: string,
): void => {
  const row = sweepFireRowOf(eventId);
  if (row === "") return;
  const rows = sweepFires.get(key) ?? new Map<string, RowFires>();
  const fires = rows.get(row) ?? {
    heads: new Map<string, { ts: number; what: string }>(),
  };
  fires.newest =
    fires.newest === undefined || stamp >= fires.newest.ts
      ? { ts: stamp, what }
      : fires.newest;
  const head =
    typeof headSha === "string" && headSha !== "" ? headSha : undefined;
  if (head !== undefined) {
    const atHead = fires.heads.get(head);
    if (atHead === undefined || stamp >= atHead.ts) {
      fires.heads.set(head, { ts: stamp, what });
    }
    if (fires.newestHeaded === undefined || stamp >= fires.newestHeaded.ts) {
      fires.newestHeaded = { ts: stamp, what, head };
    }
  }
  rows.set(row, fires);
  sweepFires.set(key, rows);
};

// One journal line's hearing fields, or null when the line is no
// review-run record the legs read. The event id is null when the record
// carries no identity: the per-id and per-row hearings skip it, the
// stamp pool never does.
type HearingProbe = {
  stamp: number;
  key: string;
  what: string;
  eventId: string | null;
  headSha: unknown;
};

const hearingProbeOf = (value: unknown): HearingProbe | null => {
  const probe = value as {
    type?: unknown;
    ts?: unknown;
    repo?: unknown;
    pr?: unknown;
    eventId?: unknown;
    outcome?: unknown;
    headSha?: unknown;
  };
  if (probe?.type !== "review" && probe?.type !== "review-start") return null;
  const stamp =
    typeof probe.ts === "string" ? Date.parse(probe.ts) : Number.NaN;
  const repo = typeof probe.repo === "string" ? probe.repo : "";
  const pr = typeof probe.pr === "number" ? probe.pr : Number.NaN;
  if (Number.isNaN(stamp) || !repo || !Number.isInteger(pr) || pr <= 0) {
    return null;
  }
  return {
    stamp,
    key: `${repo}#${pr}`,
    what: hearingTextOf(probe.type === "review-start", probe.outcome),
    eventId:
      typeof probe.eventId === "string" && probe.eventId !== ""
        ? probe.eventId
        : null,
    headSha: probe.headSha,
  };
};

const heardOf = (
  lines: JournalLine[],
): {
  heard: Hearings;
  sweepFires: SweepFireHearings;
} => {
  const heard: Hearings = new Map();
  const sweepFires: SweepFireHearings = new Map();
  for (const { value } of lines) {
    const probe = hearingProbeOf(value);
    if (probe === null) continue;
    const held = heard.get(probe.key) ?? {
      own: new Map<string, Hearing>(),
      stamp: null,
    };
    if (probe.eventId !== null) {
      const seen = held.own.get(probe.eventId);
      if (seen === undefined || probe.stamp >= seen.ts) {
        held.own.set(probe.eventId, { ts: probe.stamp, what: probe.what });
      }
      if (isSweepFire(probe.eventId)) {
        hearSweepFire(
          sweepFires,
          probe.key,
          probe.eventId,
          probe.headSha,
          probe.stamp,
          probe.what,
        );
      }
    }
    if (held.stamp === null || probe.stamp >= held.stamp.ts) {
      held.stamp = { ts: probe.stamp, what: probe.what };
    }
    heard.set(probe.key, held);
  }
  return { heard, sweepFires };
};

const hearingTextOf = (started: boolean, outcome: unknown): string => {
  if (started) return "the review run started";
  if (typeof outcome === "string") return `the review run ${outcome}`;
  return "the review run";
};

/**
 * How many consecutive passes the stamp leg may hold one generation
 * blocked before its word loses to the sweep's own action (DV-620
 * review thread 21925). The bound is what keeps the leg's block from
 * coming back unbounded: a late record from an older generation can sit
 * at or after a fresh marker's forge stamp, and without this count it
 * would block the generation the sweep exists for, every pass, forever.
 */
export const STAMP_LEG_BOUND_PASSES = 3;

/**
 * What the stamp leg says about one generation: the row it holds back
 * (its block, provisional by the pass count), or null when its word is
 * out. A request with no comparable submission stamp answers here too —
 * pending, never fired, for the same clock-mistrust reason.
 */
const stampsAnswer = (
  base: {
    repo: string;
    pr: number;
    requestedBy: string[];
    requestRowId: string;
    submittedAt?: string;
  },
  pending: PendingReviewRequest,
  heard: Hearings,
  stampedPasses: number,
): { row: PendingRow; stampBlocked?: boolean } | null => {
  const markerStamp =
    pending.submittedAt !== undefined
      ? Date.parse(pending.submittedAt)
      : Number.NaN;
  if (Number.isNaN(markerStamp)) {
    return {
      row: {
        ...base,
        status: "pending",
        detail: "the request carries no comparable submission stamp",
      },
    };
  }
  const stamp = heard.get(`${base.repo}#${base.pr}`)?.stamp;
  if (
    stampedPasses < STAMP_LEG_BOUND_PASSES &&
    stamp !== null &&
    stamp !== undefined &&
    stamp.ts >= markerStamp
  ) {
    return {
      row: { ...base, status: "blocked", detail: stamp.what },
      stampBlocked: true,
    };
  }
  return null;
};

/**
 * One classification answer's disposition. The trust boundary is
 * identity, not wall clocks: the sweep's own fires hear by their event
 * id, whose journal records close the gate with no clock involved. The
 * stamp leg orders webhook-heard generations, whose records come from
 * the bot's clock against the forge's stamp — and its block is
 * provisional, bounded at STAMP_LEG_BOUND_PASSES passes per generation:
 * a stuck record holds a fresh marker that long, then the sweep acts,
 * the identity leg owns the generation from its own acceptance, and the
 * leg's lift has cost at most one fire — the only price it can carry. A
 * cap-leftover waits for the next pass. The fire event rides the
 * answer, the caller's fan-out beside it.
 */
const disposition = (
  repo: string,
  pr: number,
  pending: PendingReviewRequest,
  heard: Hearings,
  firesLeft: number,
  stampedPasses: number,
): {
  row: PendingRow;
  event?: ReviewRequestedEvent;
  stampBlocked?: boolean;
} => {
  const base = baseOf(repo, pr, pending);
  const own = heard
    .get(`${repo}#${pr}`)
    ?.own.get(`sweep-pinned-${pending.requestRowId}`);
  if (own !== undefined) {
    return { row: { ...base, status: "blocked", detail: own.what } };
  }
  const stamped = stampsAnswer(base, pending, heard, stampedPasses);
  if (stamped !== null) {
    return stamped;
  }
  if (firesLeft <= 0) {
    return {
      row: { ...base, status: "pending", detail: "the pass's fire cap" },
    };
  }
  return {
    row: { ...base, status: "fired" },
    event: createSweepEvent(base),
  };
};

/** The request's base fields both dispositions' rows render from. */
const baseOf = (
  repo: string,
  pr: number,
  pending: PendingReviewRequest,
): {
  repo: string;
  pr: number;
  requestedBy: string[];
  requestRowId: string;
  submittedAt?: string;
} => ({
  repo,
  pr,
  requestedBy: pending.requestedBy,
  requestRowId: pending.requestRowId,
  ...(pending.submittedAt !== undefined
    ? { submittedAt: pending.submittedAt }
    : {}),
});

/**
 * The boot reconcile's disposition (DV-713): the identity leg, keyed on
 * the head. The forge's truth is the trigger — a pending request the
 * journal does not already own a fire for at the pull request's current
 * head is enqueued, whatever a past attempt's stamp says. The hold is
 * match-any: one fire record naming the current head holds, whichever
 * record is newest, so a revisited head stands on the fire its verdict
 * owns. The move check compares the newest record that CARRIES a head —
 * a record with no head is no evidence about the head, and a row with
 * no headed record holds (the comparison cannot prove a move). A move
 * between the newest headed word and the current head is a fresh answer
 * owed, the refire pinning the new head in its event id. A run that
 * failed at its head retries per the retry policy, not here. No stamp
 * leg (its clock-mistrust quiesce is the hourly pass's business), no
 * cap (a restart-drained backlog enqueues whole).
 */
const bootDisposition = (
  base: ReturnType<typeof baseOf>,
  pending: PendingReviewRequest,
  repo: string,
  pr: number,
  sweepFires: SweepFireHearings,
  currentHead: string,
): { row: PendingRow; event?: ReviewRequestedEvent } => {
  const fires = sweepFires.get(`${repo}#${pr}`)?.get(pending.requestRowId);
  if (fires !== undefined) {
    const atHead = fires.heads.get(currentHead);
    if (atHead !== undefined) {
      return { row: { ...base, status: "blocked", detail: atHead.what } };
    }
    if (fires.newestHeaded === undefined) {
      return {
        row: {
          ...base,
          status: "blocked",
          detail: fires.newest?.what ?? "the review run",
        },
      };
    }
    return {
      row: { ...base, status: "fired" },
      event: createHeadPinnedSweepEvent(base, currentHead),
    };
  }
  return {
    row: { ...base, status: "fired" },
    event: createSweepEvent(base, currentHead),
  };
};

/**
 * One read refusal's row: the detail redacted before it reaches the
 * status lane, the pull request named, the refusing read named with it
 * (a pending read and a head read refuse into different words — the
 * row and the log must tell them apart), and no state guessed at.
 */
const unreadableAnswer = (
  repo: string,
  pr: number,
  error: unknown,
  read: string,
): { failure: string; row: PendingRow } => {
  const detail = redactSecrets(
    error instanceof Error ? error.message : String(error),
  );
  return {
    failure: `${read} for ${repo}#${pr} failed: ${detail}`,
    row: {
      repo,
      pr,
      requestedBy: [],
      requestRowId: "",
      status: "unreadable",
      detail: `${read} failed: ${detail}`,
    },
  };
};

/**
 * One pull request's leg: the pending read, its refusal named, and the
 * disposition's answer. An undefined row means nothing is pending.
 */
const sweepPull = async (
  repo: string,
  pr: number,
  forge: ForgeAdapter,
  heard: Hearings,
  stampBlocks: Map<string, number>,
  firesLeft: number,
): Promise<{
  row?: PendingRow;
  event?: ReviewRequestedEvent;
  failure?: string;
  stampBlocked?: boolean;
}> => {
  let pending: PendingReviewRequest | null;
  try {
    pending = await forge.getReviewRequest(repo, pr);
  } catch (error) {
    return unreadableAnswer(repo, pr, error, "the review-request read");
  }
  // Nothing pending: the latest interaction is a verdict, or the pull
  // request carries no reviews at all.
  if (pending === null) return {};
  const key = `${repo}#${pr}@${pending.requestRowId}`;
  const answer = disposition(
    repo,
    pr,
    pending,
    heard,
    firesLeft,
    stampBlocks.get(key) ?? 0,
  );
  // The stamp count rides the generation: a stamp-blocked row counts a
  // pass, and any other answer — a fire, the identity leg, the cap, a
  // settled pull request — retires the count with it.
  if (answer.stampBlocked) {
    stampBlocks.set(key, (stampBlocks.get(key) ?? 0) + 1);
  } else {
    stampBlocks.delete(key);
  }
  return answer;
};

/**
 * One repo's walk: the open-pull list, the pending read per pull
 * request, and the fires the dispositions claim against the pass's
 * carried budget. Every repo reports the fires IT consumed, never a
 * figure derived from the caller's carried budget — the pass then
 * carries the remainder unchanged. An unreadable read rides the rows as
 * unreadable — the debt stays visible, never guessed at — and each
 * refusal is named on the log.
 */
const sweepRepo = async (
  repo: string,
  forge: ForgeAdapter,
  heard: Hearings,
  fire: (event: ReviewRequestedEvent) => void,
  log: { error: (message: string) => void },
  stampBlocks: Map<string, number>,
  firesLeft: number,
): Promise<{ summary: PendingSweepSummary; fired: number }> => {
  const firesAtEntry = firesLeft;
  const summary: PendingSweepSummary = {
    syncedAt: "",
    repos: 1,
    failures: 0,
    rows: [],
  };
  let open: Array<{ pr: number }>;
  try {
    open = await forge.listOpenPullRequests(repo);
  } catch (error) {
    summary.failures += 1;
    log.error(
      `pending sweep: the open-pull walk for ${repo} failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return { summary, fired: firesAtEntry - firesLeft };
  }
  for (const { pr } of open) {
    const leg = await sweepPull(repo, pr, forge, heard, stampBlocks, firesLeft);
    if (leg.failure !== undefined) {
      summary.failures += 1;
      log.error(`pending sweep: ${leg.failure}`);
    }
    if (leg.row !== undefined) {
      summary.rows.push(leg.row);
    }
    if (leg.event !== undefined) {
      firesLeft -= 1;
      fire(leg.event);
    }
  }
  return { summary, fired: firesAtEntry - firesLeft };
};

// The pass's repo walk, one carried fire budget: a backlog drains at
// this size per sweep, across every repo in the walk — the same bound
// the review limiter is pass-wide by. Each repo reports its own spend;
// the remainder carries unchanged. An empty audited set is the idle
// pass: the summary answers row-free and the walk narrates so.
const sweepAll = async (
  summary: PendingSweepSummary,
  repos: string[],
  forge: ForgeAdapter,
  heard: Hearings,
  stampBlocks: Map<string, number>,
  fire: (event: ReviewRequestedEvent) => void,
  logger: Logger,
): Promise<void> => {
  if (repos.length === 0) {
    logger.info(
      "pending sweep: the journal's audit history names no repos yet, so the sweep walks nothing",
    );
    return;
  }
  let firesLeft = PENDING_SWEEP_PER_PASS_FIRES;
  for (const repo of repos) {
    const walked = await sweepRepo(
      repo,
      forge,
      heard,
      fire,
      logger,
      stampBlocks,
      firesLeft,
    );
    firesLeft -= walked.fired;
    summary.repos += walked.summary.repos;
    summary.failures += walked.summary.failures;
    summary.rows.push(...walked.summary.rows);
  }
};

/**
 * One boot pull's leg (DV-713): the pending read, its refusal named, the
 * pull request's current head for the fire's comparison, and the
 * disposition's answer. An undefined row means nothing is pending; a
 * refused head read stands as its row, never a guessed state.
 */
const bootPull = async (
  repo: string,
  pr: number,
  forge: ForgeAdapter,
  sweepFires: SweepFireHearings,
): Promise<{
  row?: PendingRow;
  event?: ReviewRequestedEvent;
  failure?: string;
}> => {
  let pending: PendingReviewRequest | null;
  try {
    pending = await forge.getReviewRequest(repo, pr);
  } catch (error) {
    return unreadableAnswer(repo, pr, error, "the review-request read");
  }
  // Nothing pending: the latest interaction is a verdict, or the pull
  // request carries no reviews at all.
  if (pending === null) return {};
  let head: string;
  try {
    head = (await forge.getPullRequest(repo, pr)).headSha;
  } catch (error) {
    return unreadableAnswer(repo, pr, error, "the pull-request head read");
  }
  const leg = bootDisposition(
    baseOf(repo, pr, pending),
    pending,
    repo,
    pr,
    sweepFires,
    head,
  );
  return { row: leg.row, event: leg.event };
};

/**
 * The boot reconcile's repo walk (DV-713): the same open-pull walk and
 * per-pull classification the hourly pass makes, dispositions riding the
 * head-keyed identity leg alone. A refused read stands as its row, said
 * loud on the log, and the walk never caps: what the forge still owes
 * enqueues whole, past the boot's own walk.
 */
const bootRepo = async (
  repo: string,
  forge: ForgeAdapter,
  sweepFires: SweepFireHearings,
  fire: (event: ReviewRequestedEvent) => void,
  log: { error: (message: string) => void },
): Promise<{ summary: PendingSweepSummary }> => {
  const summary: PendingSweepSummary = {
    syncedAt: "",
    repos: 1,
    failures: 0,
    rows: [],
  };
  let open: Array<{ pr: number }>;
  try {
    open = await forge.listOpenPullRequests(repo);
  } catch (error) {
    summary.failures += 1;
    log.error(
      `boot reconcile: the open-pull walk for ${repo} failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return { summary };
  }
  for (const { pr } of open) {
    const leg = await bootPull(repo, pr, forge, sweepFires);
    if (leg.failure !== undefined) {
      summary.failures += 1;
      log.error(`boot reconcile: ${leg.failure}`);
    }
    if (leg.row !== undefined) {
      summary.rows.push(leg.row);
    }
    if (leg.event !== undefined) {
      fire(leg.event);
    }
  }
  return { summary };
};

/** The pass's syncedAt-stamped empty summary: the walk fills the rest. */
const emptySummary = (clock: Clock): PendingSweepSummary => ({
  syncedAt: new Date(clock.now()).toISOString(),
  repos: 0,
  failures: 0,
  rows: [],
});

/**
 * The walk's repo scope (DV-713 review): the bot's own audited set —
 * every repository the journal carries a record for, whatever lane the
 * record rode. The adapter's webhook registrations govern what a
 * delivery can arrive for, so a repo the journal names is a repo the bot
 * serves, and the sweeps walk nothing past that history: no repo list of
 * the deployment's own.
 */
const auditedRepos = (lines: JournalLine[]): string[] => {
  const audited = new Set<string>();
  for (const { value } of lines) {
    const probe = value as { repo?: unknown };
    if (typeof probe.repo === "string" && REPO_PATTERN.test(probe.repo)) {
      audited.add(probe.repo);
    }
  }
  return [...audited].sort();
};

/**
 * A pass's hearing: the journaled records the disposition legs read —
 * the hourly pass's per-id hearings and the boot pass's per-row
 * sweep-fire hearing — and the audited repo set the walk's scope comes
 * from. A boot trip reuses the caller's own walk (the boot walk, as the
 * retention pass does); later passes re-scan the file.
 */
interface PassScope {
  heard: Hearings;
  sweepFires: SweepFireHearings;
  repos: string[];
}

const readHearing = async (
  stateDir: string,
  logger: Logger,
  lines?: JournalLine[],
): Promise<PassScope> => {
  const walked = lines ?? (await walkJournal(journalPath(stateDir), logger));
  const { heard, sweepFires } = heardOf(walked);
  return { heard, sweepFires, repos: auditedRepos(walked) };
};

/**
 * The hourly pass over the audited repos (DV-620): each repo's walk
 * reports the fires IT consumed and the pass carries the remainder
 * unchanged.
 */
const hourlyPass = async (
  deps: PendingSweeperDeps,
  stampBlocks: Map<string, number>,
  scope: PassScope,
): Promise<PendingSweepSummary> => {
  const { forge, fire, logger, clock } = deps;
  const summary = emptySummary(clock);
  await sweepAll(
    summary,
    scope.repos,
    forge,
    scope.heard,
    stampBlocks,
    fire,
    logger,
  );
  return summary;
};

/**
 * The boot reconcile's own pass over the audited repos (DV-713): what
 * the forge still owes at the current heads enqueues whole, the repos
 * counted whatever they carry, and the summary answers for the status
 * surface.
 */
const bootPass = async (
  deps: PendingSweeperDeps,
  scope: PassScope,
): Promise<PendingSweepSummary> => {
  const { forge, fire, logger, clock } = deps;
  const summary = emptySummary(clock);
  for (const repo of scope.repos) {
    const walked = await bootRepo(repo, forge, scope.sweepFires, fire, logger);
    summary.repos += walked.summary.repos;
    summary.failures += walked.summary.failures;
    summary.rows.push(...walked.summary.rows);
  }
  return summary;
};

/**
 * The bound dependencies the sweep factory carries: the config, the
 * forge, the pipeline's review fan-out, the log, and the clock.
 */
export interface PendingSweeperDeps {
  config: Config;
  forge: ForgeAdapter;
  /** The pass's trigger: the intake pipeline's own review fan-out. */
  fire: (event: ReviewRequestedEvent) => void;
  logger: Logger;
  clock: Clock;
}

export function createPendingSweeper(deps: PendingSweeperDeps): PendingSweeper {
  let latest: PendingSweepSummary | null = null;
  // The stamp leg's per-generation pass counts: how many consecutive
  // passes each generation has sat stamp-blocked, keyed by the request's
  // stable row id. The identity leg retires a count by its answer.
  const stampBlocks = new Map<string, number>();
  return {
    async sweepOnce(lines?: JournalLine[]): Promise<PendingSweepSummary> {
      const scope = await readHearing(deps.config.stateDir, deps.logger, lines);
      latest = await hourlyPass(deps, stampBlocks, scope);
      return latest;
    },
    async reconcileBoot(lines?: JournalLine[]): Promise<PendingSweepSummary> {
      const scope = await readHearing(deps.config.stateDir, deps.logger, lines);
      latest = await bootPass(deps, scope);
      return latest;
    },
    lastSummary() {
      return latest;
    },
  };
}
