// The projection composer (PRJ-406): the SQLite file the sync writes
// through the entities, opened on first use and retried each pass when
// the file cannot be opened — a projection failure costs the sync,
// never the watches. The three entities (pr-state, review-log, ci-log)
// share the drizzle handle; the per-repo transaction wraps their
// applies.

import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { drizzle } from "drizzle-orm/node-sqlite";
import { CiLog, DDL as ciLogDdl } from "./ci-log.ts";
import { PrState, DDL as prStateDdl } from "./pr-state.ts";
import { ReviewLog, DDL as reviewLogDdl } from "./review-log.ts";

/**
 * Opens the projection's SQLite file (created when missing, parent
 * directory included) and returns its sync, stale, board and close.
 * Throws to the caller when the file cannot be opened — the watcher
 * treats that as a per-pass failure and retries, and the forgejo_state
 * tool says the projection is unavailable.
 */
export function openProjectionDb(path) {
  mkdirSync(dirname(path), { recursive: true });
  let file = new DatabaseSync(path);
  file.exec([prStateDdl, reviewLogDdl, ciLogDdl].join("\n"));
  const db = drizzle({ client: file });
  return projectionOf(file, {
    prState: new PrState({ db }),
    reviewLog: new ReviewLog({ db }),
    ciLog: new CiLog({ db }),
  });
}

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
