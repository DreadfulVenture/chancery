/**
 * The intake server's composition root: load the boot world (journals,
 * persona, projection, metrics, the live-session ledger, the sweeper),
 * wire the pipeline and the HTTP routes, and start the hono server.
 *
 * The endpoints' auth and exposure contract lives in the canonical table
 * at the top of docs/deployment.md: the bearer-token POST /v1/events
 * intake (202 + background processing), the /metrics and /healthz
 * probes, and the read-only status surface — /status as JSON (the pinned
 * machine contract), / as the human page, both rendered from
 * src/status.ts's one projection.
 *
 * The completion-signal hook: the pipeline stores one promise per
 * accepted event and exposes awaitSettled(eventId) through the handle. A
 * processed event resolves after the pipeline's journal record and
 * metrics are written; a skipped duplicate resolves immediately and
 * writes no journal record. Tests drive an event through
 * ForgeEventSource.postToIntake and await that promise.
 */

import { mkdir } from "node:fs/promises";
import {
  narratingLogger,
  consoleLogger,
  systemClock,
  type Ctx,
} from "./ctx.js";
import { LogRing } from "./log-ring.js";
import { Metrics } from "./metrics.js";
import { loadPersona } from "./persona.js";
import {
  indexFromJournal,
  journalPath,
  walkJournal,
  type JournalLine,
} from "./journal.js";
import { createStatusSource, LiveSessions } from "./status.js";
import type { ReviewIndex } from "./journal.js";
import type { Sweeper } from "./sweep.js";
import { StatusDb, statusDbPath } from "./status-db.js";
import {
  SWEEP_INTERVAL_MS,
  createSweeper,
  type SweepSummary,
} from "./sweep.js";
import {
  PENDING_SWEEP_INTERVAL_MS,
  createPendingSweeper,
  type PendingSweepSummary,
  type PendingSweeper,
} from "./pending-sweep.js";
import {
  REARM_DRAIN_MS,
  createRearmLedger,
  type RearmLedger,
} from "./rearm.js";
import { EventPipeline } from "./pipeline.js";
import { IntakeServer } from "./http/app.js";
import { SurfaceRoute } from "./http/surface.js";
import type { Server } from "node:http";
import type { Config } from "./config.js";
import type { ForgeAdapter } from "./contracts/forge.js";
import type { Clock, Logger } from "./ctx.js";
import type { SessionDriver } from "./contracts/session.js";
import { runReview } from "./review.js";
import { runReply } from "./replies.js";

export interface ServerDeps {
  forge: ForgeAdapter;
  sessions: SessionDriver;
  logger?: Logger;
  /**
   * Test seams for the two background chains: production callers leave
   * them unset and the imported pipelines run. A test forcing a pipeline
   * rejection exercises the intake's rejected-run surface — the
   * journaling catch on each chain — without staging a failure inside a
   * real pipeline run.
   */
  runReview?: typeof runReview;
  runReply?: typeof runReply;
  /**
   * Test seam for the retention sweep's window compare (PRJ-382):
   * production leaves it unset and the sweep reads the system clock. Only
   * the sweep binds to it — the run timing stays on the system clock — so
   * a frozen clock ahead of the runs' stamps ages finished work past the
   * window without moving anything else.
   */
  sweepClock?: Clock;
  sweepDisposeTimeoutMs?: number;
  /**
   * Test seam for the rearm ledger's hold compare (DV-703): production
   * leaves it unset and the ledger reads the system clock. Only the
   * ledger binds to it — the run timing stays on the system clock — so
   * a test clock past a scheduled hold fires the resume without waiting.
   */
  rearmClock?: Clock;
  /**
   * The narration ring the human page's log tail renders from (PRJ-461).
   * Production callers leave it unset and the server owns one; index.ts
   * passes the same ring the unit's console sink feeds, so a narration
   * line emitted outside the server still reaches the page. Every line
   * pushed through it is redacted at capture.
   */
  logRing?: LogRing;
}

export interface ServerHandle {
  server: Server;
  /** The bound port (config.listenPort 0 resolves to the OS-assigned port). */
  port: number;
  /** Resolve when the accepted event's processing fully settles. */
  awaitSettled(eventId: string): Promise<{ repo: string; pr: number }>;
  /**
   * One retention-sweep pass over the journal on demand (the hourly timer
   * calls the same pass for the same sweeper); a test seam as much as a
   * handle surface.
   */
  sweep(): Promise<SweepSummary>;
  /**
   * One pending-sweep pass over the allowed repos on demand (the hourly
   * timer calls the same pass for the same sweeper); a test seam as much
   * as a handle surface (DV-620).
   */
  pendingSweep(): Promise<PendingSweepSummary>;
  /**
   * One rearm drain over the live chains on demand (the interval timer
   * calls the same drain for the same ledger); a test seam as much as a
   * handle surface (DV-703).
   */
  rearmSweep(): number;
  /**
   * Awaits the fire-and-forget journal writes in flight — the ledger's
   * chain rows and the pipeline's trail — so a reader of the journal
   * file awaits this instead of polling it (DV-703).
   */
  journalSettled(): Promise<void>;
  close(): Promise<void>;
}

export async function startServer(
  config: Config,
  deps: ServerDeps,
): Promise<ServerHandle> {
  // One write path, two sinks (PRJ-461): every narration line the bot logs
  // goes to the console sink and the ring, redacted at capture.
  const logRing = deps.logRing ?? new LogRing();
  const logger = narratingLogger(logRing, deps.logger ?? consoleLogger);
  const startedAtMs = systemClock.now();
  const boot = await serverBoot(config, deps, logRing, logger);

  const server = new IntakeServer({
    config,
    pipeline: boot.pipeline,
    surface: boot.surface,
    logger,
  });

  const port = await server.listen(config.listenPort);
  boot.surface.assignStatus(
    statusSource(config, logger, {
      port,
      startedAtMs,
      boot,
      pipeline: boot.pipeline,
      pendingSweeper: boot.pendingSweeper,
    }),
  );
  // One boot retention pass settles before the handle is handed out:
  // pre-restart work is retired (or kept, inside the window) before the
  // first intake arrives. The hourly pass re-scans the journal; the timer
  // rides the server's lifetime and stops with close().
  await boot.bootSweep;
  const timers = startSweeperTimers(boot, logger);

  logger.info(
    `intake listening on port ${port} (state dir ${config.stateDir})`,
  );

  return serverHandle(server, port, boot, timers);
}

// The handle: the server's own pieces plus the on-demand sweep seams,
// the settled-map read, and the fire-and-forget journal drain.
function serverHandle(
  server: IntakeServer,
  port: number,
  boot: BootWorld,
  timers: NodeJS.Timeout[],
): ServerHandle {
  return {
    server: server.http,
    port,
    awaitSettled: (eventId) => boot.pipeline.awaitSettled(eventId),
    sweep: () => boot.sweeper.sweepOnce(),
    pendingSweep: () => boot.pendingSweeper.sweepOnce(),
    rearmSweep: () => boot.rearm.sweepOnce(),
    journalSettled: () =>
      Promise.all([
        boot.rearm.flush(),
        boot.pipeline.drainJournalWrites(),
      ]).then(() => undefined),
    close: serverClose(server, timers, boot.statusDb),
  };
}

// The server's boot composition: the directories and persona, the boot
// journal walk feeding the posted-comment index and the projection's
// backfill, the pipeline and its status surface, and the retention
// sweeper with the boot pass on this boot's own walk.

// The status source bound to the server's real pieces: the composed
// view's inputs (the live sessions, the projection, the boot walk, the
// accepted-event gate) and the uptime anchors.
function serverClose(
  server: IntakeServer,
  timers: NodeJS.Timeout[],
  statusDb: StatusDb,
): () => Promise<void> {
  return async () => {
    for (const timer of timers) {
      clearInterval(timer);
    }
    try {
      await server.close();
    } finally {
      // The projection's file handle goes with the server, even on a
      // failed server close: reads and writes after this log instead of
      // touching a closed database.
      statusDb.close();
    }
  };
}

function statusSource(
  config: Config,
  logger: Logger,
  io: {
    port: number;
    startedAtMs: number;
    boot: {
      pipeline: EventPipeline;
      liveSessions: LiveSessions;
      statusDb: StatusDb;
      bootLines: JournalLine[];
    };
    pipeline: EventPipeline;
    pendingSweeper: PendingSweeper;
  },
) {
  return createStatusSource({
    config,
    clock: systemClock,
    logger,
    port: io.port,
    startedAtMs: io.startedAtMs,
    live: io.boot.liveSessions,
    acceptedThisBoot: (eventId) => io.pipeline.accepted(eventId),
    statusDb: io.boot.statusDb,
    bootLines: io.boot.bootLines,
    pendingReviews: () => io.pendingSweeper.lastSummary(),
  });
}

// The rearm ledger's boot piece (DV-703): the ledger over the injected
// (or system) clock, its dispatch late-bound to the pipeline under
// construction.
function bootRearmLedger(
  config: Config,
  deps: ServerDeps,
  logger: Logger,
  pipeline: () => EventPipeline | undefined,
): RearmLedger {
  return createRearmLedger({
    stateDir: config.stateDir,
    clock: deps.rearmClock ?? systemClock,
    logger,
    dispatch: (entry) => pipeline()?.processResume(entry) ?? false,
    dispose: (sessionId) => pipeline()?.disposeParkedSession(sessionId),
  });
}

// The boot's whole world, as the handle and the timers read it.
interface BootWorld {
  pipeline: EventPipeline;
  surface: SurfaceRoute;
  liveSessions: LiveSessions;
  statusDb: StatusDb;
  bootLines: JournalLine[];
  sweeper: Sweeper;
  bootSweep: Promise<SweepSummary>;
  pendingSweeper: PendingSweeper;
  rearm: RearmLedger;
}

async function serverBoot(
  config: Config,
  deps: ServerDeps,
  logRing: LogRing,
  logger: Logger,
): Promise<BootWorld> {
  await mkdir(config.stateDir, { recursive: true });
  await mkdir(config.worktreesDir, { recursive: true });
  // One walk feeds both consumers of the boot journal: the posted-comment
  // index and the status surface's dropped-start view.
  const bootLines = await walkJournal(journalPath(config.stateDir), logger);
  const index = indexFromJournal(bootLines, logger);
  const statusDb = bootProjection(config, logger, bootLines);
  // The rearm ledger (DV-703) restores the failed runs' live resume
  // chains from this boot's own walk, before any resume can dispatch;
  // the drain timer takes the restored entries from here.
  let pipeline: EventPipeline | undefined;
  const rearm = bootRearmLedger(config, deps, logger, () => pipeline);
  rearm.restore(bootLines);
  const runtime = await runtimeAssembly(
    config,
    deps,
    logRing,
    logger,
    index,
    statusDb,
    rearm,
  );
  pipeline = runtime.pipeline;
  const { pipeline: wiredPipeline, surface, liveSessions } = runtime;
  const { sweeper, pendingSweeper } = bootSweeps(
    config,
    deps,
    logger,
    runtime.pipeline,
    surface,
  );
  return {
    pipeline: wiredPipeline,
    surface,
    liveSessions,
    statusDb,
    bootLines,
    sweeper,
    bootSweep: bootSweepOnce(sweeper, bootLines, logger),
    pendingSweeper,
    rearm,
  };
}

// The two sweeps over the booted world (PRJ-382 and DV-620): the
// retention sweeper (its window compare on the injected-or-system
// clock, its transcript invalidation on a session gone) and the pending
// sweeper (its fires riding the pipeline's own review fan-out).
function bootSweeps(
  config: Config,
  deps: ServerDeps,
  logger: Logger,
  pipeline: EventPipeline,
  surface: SurfaceRoute,
): { sweeper: Sweeper; pendingSweeper: PendingSweeper } {
  return {
    sweeper: createSweeper({
      config,
      sessions: deps.sessions,
      logger,
      clock: deps.sweepClock ?? systemClock,
      disposeTimeoutMs: deps.sweepDisposeTimeoutMs,
      onSessionGone: (sessionId) => {
        surface.invalidateTranscript(sessionId);
      },
    }),
    pendingSweeper: createPendingSweeper({
      config,
      forge: deps.forge,
      fire: (event) => pipeline.processReview(event),
      logger,
      clock: systemClock,
    }),
  };
}

// The status projection, opened before the server can accept an event so
// every write-through site finds it ready. An empty projection (a missing
// or fresh status.db) syncs from the boot walk once; afterwards the
// write-through keeps it current and the journal is audit only.

// The runtime assembly: the pipeline over the boot ctx, the status
// surface route, and the live-session tracker.
async function runtimeAssembly(
  config: Config,
  deps: ServerDeps,
  logRing: LogRing,
  logger: Logger,
  index: ReviewIndex,
  statusDb: StatusDb,
  rearm: RearmLedger,
): Promise<{
  pipeline: EventPipeline;
  surface: SurfaceRoute;
  liveSessions: LiveSessions;
}> {
  const persona = await loadPersona(config);
  const metrics = new Metrics();
  const liveSessions = new LiveSessions(systemClock);
  const ctx: Ctx = {
    config,
    forge: deps.forge,
    sessions: deps.sessions,
    persona,
    metrics,
    logger,
    clock: systemClock,
    index,
    tracker: liveSessions,
    statusDb,
    rearm,
  };
  return {
    pipeline: new EventPipeline(
      ctx,
      liveSessions,
      logger,
      deps.runReview,
      deps.runReply,
      rearm,
    ),
    surface: new SurfaceRoute({
      statusDb,
      live: liveSessions,
      sessions: deps.sessions,
      metrics,
      logRing,
      forgeUrl: config.forgeUrl,
      adapterUrl: config.adapterUrl,
    }),
    liveSessions,
  };
}

function bootProjection(
  config: Config,
  logger: Logger,
  bootLines: JournalLine[],
): StatusDb {
  const statusDb = new StatusDb({
    path: statusDbPath(config.stateDir),
    logger,
    clock: systemClock,
  });
  const backfilled = statusDb.backfill(bootLines);
  if (backfilled > 0) {
    logger.info(
      `the status db was empty; the boot backfill landed ${backfilled} rows from the journal`,
    );
  }
  return statusDb;
}

// The boot retention pass: the per-record work above never throws; only
// the walk can. The empty summary keeps the boot's await trivially
// settled and the hourly pass retries the whole file.
async function bootSweepOnce(
  sweeper: Sweeper,
  bootLines: JournalLine[],
  logger: Logger,
): Promise<SweepSummary> {
  return sweeper.sweepOnce(bootLines).catch((error) => {
    logger.error(
      `the boot retention sweep failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    const empty: SweepSummary = {
      disposed: 0,
      removed: 0,
      kept: 0,
      noops: 0,
      failed: 0,
    };
    return empty;
  });
}

// The hourly sweep timer: a pass with retirement narrates the counts; a
// failure is said and the timer rides the server's lifetime.
function startSweepTimer(sweeper: Sweeper, logger: Logger): NodeJS.Timeout {
  const timer = setInterval(() => {
    void sweeper
      .sweepOnce()
      .then((summary) => {
        if (summary.disposed > 0 || summary.removed > 0) {
          logger.info(
            `the retention sweep retired ${summary.disposed} session(s) and ${summary.removed} worktree(s)`,
          );
        }
      })
      .catch((error) => {
        logger.error(
          `the retention sweep failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      });
  }, SWEEP_INTERVAL_MS);
  timer.unref();
  return timer;
}

// The pending sweep's hourly timer (DV-620): narrated fires and failures;
// rows ride the status surface.
function startPendingSweepTimer(
  sweeper: PendingSweeper,
  logger: Logger,
): NodeJS.Timeout {
  const timer = setInterval(() => {
    void sweeper
      .sweepOnce()
      .then((summary) => {
        if (summary.rows.length > 0 || summary.failures > 0) {
          logger.info(
            `the pending sweep answered: ${summary.rows.length} row(s), ${summary.failures} read failure(s)`,
          );
        }
      })
      .catch((error) => {
        logger.error(
          `the pending sweep failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      });
  }, PENDING_SWEEP_INTERVAL_MS);
  timer.unref();
  return timer;
}

// The pending sweep's boot pass (DV-620), reconciled as the boot
// reconcile (DV-713): at boot, the forge's truth governs — every PR the
// bot is a requested-but-not-yet-submitted reviewer on is measured
// against the journal's fires at the pull request's current head, the
// HEAD being the key: a moved head enqueues a run, the same head holds
// for the rearm chain to answer, and the stamp leg and the pass cap
// stand aside (their quiesce is the hourly pass's business; a failing
// boot run rides the rearm chain like any run). Rows and failures
// said, the failure logged, and the boot not delayed. The boot pass
// reuses this boot's walk, as the retention pass does; later passes
// re-walk.
function bootPendingSweepPass(
  bootLines: JournalLine[],
  sweeper: PendingSweeper,
  logger: Logger,
): void {
  void sweeper
    .reconcileBoot(bootLines)
    .then((summary) => {
      if (summary.rows.length > 0 || summary.failures > 0) {
        logger.info(
          `the boot reconcile answered: ${summary.rows.length} row(s), ${summary.failures} read failure(s)`,
        );
      }
    })
    .catch((error) => {
      logger.error(
        `the boot reconcile failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    });
}

// The rearm drain (DV-703): due resumes dispatch into the pipeline the
// way the pending sweep's fires do — no run holds a slot while it waits.
// The drain is sync over the ledger (its journal writes carry their own
// catch), and the timer rides the server's lifetime.
function startRearmDrain(ledger: RearmLedger, logger: Logger): NodeJS.Timeout {
  const timer = setInterval(() => {
    try {
      ledger.sweepOnce();
    } catch (error) {
      logger.error(
        `the rearm drain failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }, REARM_DRAIN_MS);
  timer.unref();
  return timer;
}

// Both sweeps' background wiring: the pending boot pass rides unawaited
// (its forge reads are bounded per read, and an outage at boot must not
// delay the intake's readiness; the in-flight guard and the journal gate
// make a racing intake safe), and the two hourly timers return for close.
function startSweeperTimers(
  boot: {
    bootLines: JournalLine[];
    sweeper: Sweeper;
    pendingSweeper: PendingSweeper;
    rearm: RearmLedger;
  },
  logger: Logger,
): NodeJS.Timeout[] {
  bootPendingSweepPass(boot.bootLines, boot.pendingSweeper, logger);
  return [
    startSweepTimer(boot.sweeper, logger),
    startPendingSweepTimer(boot.pendingSweeper, logger),
    startRearmDrain(boot.rearm, logger),
  ];
}
