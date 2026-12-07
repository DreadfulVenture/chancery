// The watcher projection's tables, in one drizzle module: the single
// source the migrations generate from and the entity classes read
// through. The tables live in the projection's SQLite file
// (projection.ts), one row per mirrored fact, every row stamped with
// its syncedAt.
import {
  integer,
  primaryKey,
  sqliteTable,
  text,
} from "drizzle-orm/sqlite-core";

export const prState = sqliteTable(
  "pr_state",
  {
    repo: text("repo").notNull(),
    pr: integer("pr").notNull(),
    headSha: text("head_sha").notNull(),
    headRef: text("head_ref"),
    baseRef: text("base_ref").notNull(),
    baseSha: text("base_sha"),
    title: text("title").notNull(),
    state: text("state").notNull(),
    draft: integer("draft", { mode: "boolean" }).notNull().default(false),
    mergedAt: text("merged_at"),
    closedAt: text("closed_at"),
    syncedAt: text("synced_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.repo, t.pr] })],
);

export const reviewLog = sqliteTable(
  "review_log",
  {
    repo: text("repo").notNull(),
    pr: integer("pr").notNull(),
    reviewId: integer("review_id").notNull(),
    reviewer: text("reviewer").notNull(),
    state: text("state").notNull(),
    body: text("body"),
    submittedAt: text("submitted_at").notNull(),
    syncedAt: text("synced_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.repo, t.pr, t.reviewId] })],
);

export const ciLog = sqliteTable(
  "ci_log",
  {
    repo: text("repo").notNull(),
    pr: integer("pr").notNull(),
    sha: text("sha").notNull(),
    context: text("context").notNull(),
    state: text("state").notNull(),
    description: text("description"),
    loggedAt: text("logged_at").notNull(),
    syncedAt: text("synced_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.repo, t.sha, t.context] })],
);

// The kernel's watch registry (DV-689 half one), consolidated into the
// projection's database on the operator's ruling: the daemon's own
// durable copy of the watch table, one row per registered watch keyed
// by the watch's id, the stamp row verbatim as JSON — the row's shape
// rides the stamp's, so no column drifts against it. The watch-store
// entity reads and writes it beside the projection's own tables.
export const watchRegistry = sqliteTable("watch_registry", {
  id: text("id").primaryKey(),
  session: text("session").notNull(),
  row: text("row").notNull(),
  updatedAt: text("updated_at").notNull(),
});

// The emitted-event buffer (the probe slice, 2026-12-07): one row per
// event an agent's watcher_emit delivered, the always-sink — every
// event lands here whatever sinks it names, and the future UI reads
// these rows through the route. A deliberately cheap shape (the
// operator's probe ruling: rearchitect on what we learn): append-only
// and unbounded — the projection's other tables do no time-aging
// either, and retention machinery waits for the UI slice's read
// patterns. The subject columns are nullable because their
// requiredness is per type, enforced at the ingest arm, not in the
// table; today's single type (review-ready) requires all three.
// Generated migrations apply by name (the chain's journal records
// them): a shipped migration's directory name never changes — a
// rename re-runs its DDL against every projection file that applied
// the old name.
export const eventBuffer = sqliteTable("event_buffer", {
  id: text("id").notNull().primaryKey(),
  type: text("type").notNull(),
  repo: text("repo"),
  pr: integer("pr"),
  url: text("url"),
  emitter: text("emitter").notNull(),
  emittedAt: text("emitted_at").notNull(),
});
