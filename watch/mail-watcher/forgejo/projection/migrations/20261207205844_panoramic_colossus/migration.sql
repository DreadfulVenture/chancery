CREATE TABLE `event_buffer` (
	`id` text PRIMARY KEY,
	`type` text NOT NULL,
	`repo` text,
	`pr` integer,
	`url` text,
	`emitter` text NOT NULL,
	`emitted_at` text NOT NULL
);
