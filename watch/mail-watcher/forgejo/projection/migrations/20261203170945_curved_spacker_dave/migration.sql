CREATE TABLE IF NOT EXISTS `ci_log` (
	`repo` text NOT NULL,
	`pr` integer NOT NULL,
	`sha` text NOT NULL,
	`context` text NOT NULL,
	`state` text NOT NULL,
	`description` text,
	`logged_at` text NOT NULL,
	`synced_at` text NOT NULL,
	CONSTRAINT `ci_log_pk` PRIMARY KEY(`repo`, `sha`, `context`)
);
--> statement-breakpoint
-- The watcher projection's initial migration, marked IF NOT EXISTS for the
-- pre-migrator files: the tables already exist under the hand-rolled DDL
-- they were born with, so this statement no-ops against them and the
-- chain's journal records it applied; the columns such a file may still
-- lack ride the repair leg in projection.ts, never here. A fresh file
-- takes the full shape from this statement alone.
CREATE TABLE IF NOT EXISTS `pr_state` (
	`repo` text NOT NULL,
	`pr` integer NOT NULL,
	`head_sha` text NOT NULL,
	`base_ref` text NOT NULL,
	`title` text NOT NULL,
	`state` text NOT NULL,
	`draft` integer DEFAULT false NOT NULL,
	`merged_at` text,
	`closed_at` text,
	`synced_at` text NOT NULL,
	CONSTRAINT `pr_state_pk` PRIMARY KEY(`repo`, `pr`)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `review_log` (
	`repo` text NOT NULL,
	`pr` integer NOT NULL,
	`review_id` integer NOT NULL,
	`reviewer` text NOT NULL,
	`state` text NOT NULL,
	`body` text,
	`submitted_at` text NOT NULL,
	`synced_at` text NOT NULL,
	CONSTRAINT `review_log_pk` PRIMARY KEY(`repo`, `pr`, `review_id`)
);
