// The projection composer (PRJ-406): the SQLite file the sync writes
// through the entities, opened on first use and retried each pass when
// the file cannot be opened — a projection write failure costs the
// sync, never the watches. The watch registry's table (watch_registry,
// DV-689 half one) shares this file, so a file that cannot OPEN or
// LOAD costs more than the sync: the kernel's store opens it first,
// and its failure starts the kernel degraded — the reason is named
// once, registration and the list refuse, and the projection's
// per-pass retry carries on beside it. The three entities (pr-state,
// review-log, ci-log), the event buffer, and the registry share the
// drizzle handle; the per-repo transaction wraps the entities' applies,
// while the buffer's eventAppend appends outside it on purpose — the
// row is durable before any sink runs, not anchored to a repo sync's
// transaction. The file's schema
// is the migration chain's (migrations/, generated from schema.ts):
// the chain runs on every open, so a fresh file is full-shape before
// its first write and a file born under the hand-rolled DDL is brought
// forward — the chain's initial migration is IF NOT EXISTS against its
// tables, and the repair leg adds the columns its flavor may lack.

import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { drizzle } from "drizzle-orm/node-sqlite";
import { migrate } from "drizzle-orm/node-sqlite/migrator";
import { CiLog } from "./ci-log.ts";
import { EventBuffer } from "./event-buffer.ts";
import { PrState } from "./pr-state.ts";
import { ReviewLog } from "./review-log.ts";

// The migrations folder, shipped beside this module in the built
// package: resolved from the module's own url, never the process's cwd.
const migrationsFolder = fileURLToPath(
  new URL("./migrations/", import.meta.url),
);

/**
 * Opens the projection's SQLite file (created when missing, parent
 * directory included), runs the migration chain and the repair leg,
 * and returns its sync, stale, board, events, eventAppend and close.
 * Throws to the caller
 * when the file cannot be opened — the sync treats that as a per-pass
 * failure and retries, the forgejo_state tool says the projection is
 * unavailable, and the watch registry's store (which opens the same
 * file, DV-689 half one) starts the kernel degraded on its own answer
 * at boot.
 */
export function openProjectionDb(path) {
  mkdirSync(dirname(path), { recursive: true });
  let file = new DatabaseSync(path);
  const db = drizzle({ client: file });
  migrate(db, { migrationsFolder });
  repairOf(file);
  return projectionOf(file, {
    prState: new PrState({ db }),
    reviewLog: new ReviewLog({ db }),
    ciLog: new CiLog({ db }),
    eventBuffer: new EventBuffer({ db }),
  });
}

// The repair leg: belt-and-braces for a projection file born under the
// hand-rolled DDL, before the chain existed. No deployment relies on
// this path — fresh-DB migrations are the requirement, and the old
// deployments' partial state dies with their next deploy — but the leg
// costs a pragma read per column and keeps the runner safe against any
// stray old file: the initial migration's IF NOT EXISTS no-ops against
// an existing table, so the columns born after its shape go missing
// again unless something adds them.
//
// The list holds migration 1's CREATE TABLE columns — the ones IF NOT
// EXISTS cannot add to a pre-migrator file — and nothing else: a column
// born in a later migration rides that migration on every file that
// carries the journal, so the list is closed at what migration 1
// creates. Pragma-guarded and additive only.
const PRE_MIGRATOR_COLUMNS = [
  { table: "pr_state", name: "merged_at", fragment: "TEXT" },
  { table: "pr_state", name: "closed_at", fragment: "TEXT" },
];

const repairOf = (file) => {
  for (const { table, name, fragment } of PRE_MIGRATOR_COLUMNS) {
    const have = file
      .prepare(`pragma table_info(${table})`)
      .all()
      .some((row) => row.name === name);
    if (!have) {
      file.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${fragment}`);
    }
  }
};

// The projection over an open file: the per-repo sync transaction, the
// sweep's candidates, the board, and the close.
function projectionOf(file, entities) {
  // The handle holder: the sync transaction and the rollback guard
  // share it, and a rollback that strands the handle nulls it here —
  // the composer turns unusable, and the next use opens a fresh one.
  const state = { handle: file };
  const sync = (write) => syncTransaction(state, entities, write);
  return {
    sync,
    // The sweep's candidates: the repo's open rows whose syncedAt
    // predates the pass's stamp — the rows the pass's open-PR list did
    // not name, each owed a direct word from Forgejo before it closes
    // or leaves. Rows already carrying a verified terminal state are
    // final and never re-swept.
    stale: (repo, before) => entities.prState.staleOpen(repo, before),
    // The board the forgejo_state tool serves: the entities' current rows,
    // one repo's or every repo's, each as stale as its syncedAt.
    board: (repo) => ({
      prs: entities.prState.board(repo),
      reviews: entities.reviewLog.board(repo),
      ci: entities.ciLog.board(repo),
    }),
    // The emitted-event buffer's read (the probe slice): the route's
    // GET /events answer, the entity's recent rows newest first.
    events: (query) => entities.eventBuffer.recent(query),
    // The buffer's write leg: the ingest arm's append, the one row in.
    eventAppend: (row) => entities.eventBuffer.append(row),
    close: () => {
      if (state.handle === null) return;
      try {
        state.handle.close();
      } catch {
        // The file dies with the process's handle either way.
      }
      state.handle = null;
    },
    // False once the file handle is gone (a failed rollback closed it):
    // the next use opens a fresh composer over the same file.
    get usable() {
      return state.handle !== null;
    },
  };
}

// One repo's write, one transaction: the three entities' applies, and
// the rollback guard on any throw. The entity args are explicit — each
// entity validates its own scope at the Forgejo boundary, and a page that
// fills cannot prove its scope complete, so it refuses too. Returns the
// reasons the sync is incomplete, for the pass's reason-change log; an
// empty list is a clean mirror.
const syncTransaction = (state, entities, write) => {
  const reasons = [];
  state.handle.exec("BEGIN");
  try {
    reasons.push(...entities.prState.apply(write));
    reasons.push(
      ...entities.reviewLog.apply({
        repo: write.repo,
        open: write.open,
        answers: write.reviewAnswers,
        now: write.now,
        limit: write.reviewLimit,
        sweep: write.sweep,
      }),
    );
    reasons.push(
      ...entities.ciLog.apply({
        repo: write.repo,
        open: write.open,
        answers: write.statusAnswers,
        now: write.now,
        limit: write.statusLimit,
        sweep: write.sweep,
      }),
    );
    state.handle.exec("COMMIT");
  } catch (error) {
    rollbackOf(state, write.repo);
    throw error;
  }
  return reasons;
};

// The rollback guard: a rollback that failed strands the handle inside
// its transaction — every later write would fail with it. The file
// closes (the stranded transaction rolls back with the handle) and the
// composer turns unusable: the next use opens a fresh one (review 279).
const rollbackOf = (state, why) => {
  try {
    state.handle.exec("ROLLBACK");
  } catch {
    try {
      state.handle.close();
    } catch (closeError) {
      console.error(
        `[forgejo-watcher] the projection write for ${why}: the close itself failed: ${closeError}`,
      );
    }
    state.handle = null;
    console.error(
      `[forgejo-watcher] the projection write for ${why}: the file is closed and the next pass reopens it`,
    );
  }
};
