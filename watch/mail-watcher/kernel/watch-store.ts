// The watch registry's durable store (DV-689 half one): the daemon's
// own sqlite copy of the kernel's registry — a table in the projection
// database (the operator's consolidation ruling: the registry lives
// beside the projection it already ships with, one file, one migration
// chain). The registry's survival no longer rides the host session
// metadata alone — the stamps are a whole-record read-modify-write on a
// record other writers touch, so a lost update can erase the
// `chancery.watches` subtree, and a boot whose adoption walk cannot run
// leaves the daemon answering an empty list. This store writes through
// every registry mutation (register, forget, mark, dissolve, adoption)
// and loads at boot; the kernel merges its rows with the adoption
// walk's and starts degraded, refusing named, when the store cannot
// open.
//
// The file's schema is the projection's migration chain
// (forgejo/projection/migrations/, generated from the projection's
// schema module): the chain runs on every open, so a fresh file is
// full-shape before its first write. Rows carry the stamp row verbatim
// as JSON, so the store's shape rides the stamp's and no column drifts
// against it. The store holds its own connection beside the
// projection's: sqlite serializes the writers at the file lock, and the
// busy timeout absorbs the brief overlap between a pass's projection
// transaction and a delivery's registry write — a timeout past that is
// a failed write, said and left to the next mutation, never a crashed
// poll.

import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { drizzle } from "drizzle-orm/node-sqlite";
import { migrate } from "drizzle-orm/node-sqlite/migrator";
import { eq } from "drizzle-orm/sql";
import { isRecord } from "./contract.ts";
import type { StampRow } from "./stamps.ts";
import { watchRegistry } from "../forgejo/projection/schema.ts";

// The projection's migrations folder, shipped beside its module in the
// built package: resolved from this module's own url, never the
// process's cwd.
const migrationsFolder = fileURLToPath(
  new URL("../forgejo/projection/migrations/", import.meta.url),
);

export type WatchStore = {
  /** The store's rows, the stamp rows verbatim, ordered by id. */
  loadAll(): StampRow[];
  /** One row in, upserted by id. A row without a usable id is refused. */
  put(row: StampRow): void;
  /** One row out, by id. Deleting an absent id is a no-op. */
  del(id: string): void;
  close(): void;
};

/**
 * Opens the registry's sqlite file — the projection database's file,
 * created when missing, parent directory included — and runs the
 * projection's migration chain. Throws to the caller when the file
 * cannot be opened or the chain cannot run — the kernel starts degraded
 * on that answer.
 */
export function openWatchRegistry(path: string): WatchStore {
  mkdirSync(dirname(path), { recursive: true });
  const file = new DatabaseSync(path);
  file.exec("PRAGMA busy_timeout = 1000");
  const db = drizzle({ client: file });
  migrate(db, { migrationsFolder });
  const loadAll = (): StampRow[] => {
    const rows = db.select().from(watchRegistry).all();
    const parsed: StampRow[] = [];
    for (const row of rows) {
      try {
        const value: unknown = JSON.parse(row.row);
        if (isRecord(value)) parsed.push(value as StampRow);
        else throw new Error("the row is not a JSON record");
      } catch (error) {
        console.error(
          `[forgejo-watcher] the watch registry row ${row.id} is unreadable: ${error}`,
        );
      }
    }
    return parsed;
  };
  const put = (row: StampRow): void => {
    const id = typeof row.id === "string" ? row.id : "";
    if (!id) return;
    const session = typeof row.session === "string" ? row.session : "";
    const now = new Date().toISOString();
    db.insert(watchRegistry)
      .values({ id, session, row: JSON.stringify(row), updatedAt: now })
      .onConflictDoUpdate({
        target: watchRegistry.id,
        set: { session, row: JSON.stringify(row), updatedAt: now },
      })
      .run();
  };
  const del = (id: string): void => {
    db.delete(watchRegistry).where(eq(watchRegistry.id, id)).run();
  };
  const close = (): void => {
    try {
      file.close();
    } catch {
      // The file dies with the process's handle either way.
    }
  };
  return { loadAll, put, del, close };
}
