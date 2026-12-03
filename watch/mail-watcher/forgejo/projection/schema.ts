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
