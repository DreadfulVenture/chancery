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
 * generation — a fire carries `sweep-pinned-<the request's row id>` as
 * its event id, and the journal records that acceptance carries, so the
 * next pass hears its own fire by identity and stands down whatever the
 * fork skew between the forge's clock and the bot's is. The stamp leg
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
 * whatever its stamp says. Fires ride the intake guard unchanged: the
 * event names its sweep identity, the deployment lists that identity in
 * its allowed logins when it wants the fires, and a refused fire
 * journals once per request generation and stands quiet.
 */

import type { Config } from "./config.js";
import type { ForgeAdapter, PendingReviewRequest } from "./contracts/forge.js";
import type { Clock, Logger } from "./ctx.js";
import { journalPath, walkJournal, type JournalLine } from "./journal.js";
import type { ReviewRequestedEvent } from "./pipeline.js";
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
 * The sweep event's requester, the identity the intake guard's allowed
 * logins list when the deployment wants sweep fires. The space is
 * deliberate: no real forge login can claim it.
 */
export const SWEEP_REQUESTER_LOGIN = "zenigata pending-sweep";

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

const heardOf = (lines: JournalLine[]): Hearings => {
  const heard: Hearings = new Map();
  for (const { value } of lines) {
    const probe = value as {
      type?: unknown;
      ts?: unknown;
      repo?: unknown;
      pr?: unknown;
      eventId?: unknown;
      outcome?: unknown;
    };
    if (probe?.type !== "review" && probe?.type !== "review-start") continue;
    const stamp =
      typeof probe.ts === "string" ? Date.parse(probe.ts) : Number.NaN;
    const repo = typeof probe.repo === "string" ? probe.repo : "";
    const pr = typeof probe.pr === "number" ? probe.pr : Number.NaN;
    if (Number.isNaN(stamp) || !repo || !Number.isInteger(pr) || pr <= 0) {
      continue;
    }
    const what = hearingTextOf(probe.type === "review-start", probe.outcome);
    const key = `${repo}#${pr}`;
    const held = heard.get(key) ?? {
      own: new Map<string, Hearing>(),
      stamp: null,
    };
    if (typeof probe.eventId === "string" && probe.eventId !== "") {
      const seen = held.own.get(probe.eventId);
      if (seen === undefined || stamp >= seen.ts) {
        held.own.set(probe.eventId, { ts: stamp, what });
      }
    }
    if (held.stamp === null || stamp >= held.stamp.ts) {
      held.stamp = { ts: stamp, what };
    }
    heard.set(key, held);
  }
  return heard;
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
  const base = {
    repo,
    pr,
    requestedBy: pending.requestedBy,
    requestRowId: pending.requestRowId,
    ...(pending.submittedAt !== undefined
      ? { submittedAt: pending.submittedAt }
      : {}),
  };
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
    event: sweepEventOf(base),
  };
};

const sweepEventOf = (row: {
  repo: string;
  pr: number;
  requestRowId: string;
}): ReviewRequestedEvent => ({
  kind: "review_requested",
  eventId: `sweep-pinned-${row.requestRowId}`,
  repo: row.repo,
  pr: row.pr,
  requesterLogin: SWEEP_REQUESTER_LOGIN,
  commentId: "",
  text: "",
});

/**
 * One read refusal's row: the detail redacted before it reaches the
 * status lane, the pull request named, no state guessed at.
 */
const unreadableAnswer = (
  repo: string,
  pr: number,
  error: unknown,
): { failure: string; row: PendingRow } => {
  const detail = redactSecrets(
    error instanceof Error ? error.message : String(error),
  );
  return {
    failure: detail,
    row: {
      repo,
      pr,
      requestedBy: [],
      requestRowId: "",
      status: "unreadable",
      detail,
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
    return unreadableAnswer(repo, pr, error);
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
      log.error(
        `pending sweep: the review-request read for ${repo}#${pr} failed: ${leg.failure}`,
      );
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
// the remainder carries unchanged. An empty scope is the idle pass: the
// summary answers row-free and the walk narrates so.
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
      "pending sweep: no repo scope rides the sweeps, so the walk rests",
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

export function createPendingSweeper(deps: {
  config: Config;
  forge: ForgeAdapter;
  /** The pass's trigger: the intake pipeline's own review fan-out. */
  fire: (event: ReviewRequestedEvent) => void;
  logger: Logger;
  clock: Clock;
}): PendingSweeper {
  const { config, forge, fire, logger, clock } = deps;
  let latest: PendingSweepSummary | null = null;
  // The stamp leg's per-generation pass counts: how many consecutive
  // passes each generation has sat stamp-blocked, keyed by the request's
  // stable row id. The identity leg retires a count by its answer.
  const stampBlocks = new Map<string, number>();

  return {
    async sweepOnce(lines?: JournalLine[]): Promise<PendingSweepSummary> {
      const summary: PendingSweepSummary = {
        syncedAt: new Date(clock.now()).toISOString(),
        repos: 0,
        failures: 0,
        rows: [],
      };
      const heard = heardOf(
        lines ?? (await walkJournal(journalPath(config.stateDir), logger)),
      );
      // The sweeps carry no repo scope: the retired allowlist fed them
      // none and no enumeration stands beside it — the adapter's webhook
      // registrations govern what a delivery can arrive for.
      await sweepAll(summary, [], forge, heard, stampBlocks, fire, logger);
      latest = summary;
      return summary;
    },
    lastSummary() {
      return latest;
    },
  };
}
