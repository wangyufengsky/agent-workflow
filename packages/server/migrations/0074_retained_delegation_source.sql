PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_assistant_delegations` (
	`id` text PRIMARY KEY NOT NULL,
	`source_seq` integer,
	`parent_id` text NOT NULL,
	`child_id` text NOT NULL,
	`goal` text NOT NULL,
	`expected` text NOT NULL,
	`directory` text NOT NULL,
	`role` text NOT NULL,
	`agent` text NOT NULL,
	`mode` text NOT NULL,
	`created_at` integer NOT NULL,
	`finished_at` integer,
	`outcome` text,
	`result` text,
	`problem` text
);
--> statement-breakpoint
INSERT INTO `__new_assistant_delegations`("id", "source_seq", "parent_id", "child_id", "goal", "expected", "directory", "role", "agent", "mode", "created_at", "finished_at", "outcome", "result", "problem") SELECT "id", "source_seq", "parent_id", "child_id", "goal", "expected", "directory", "role", "agent", "mode", "created_at", "finished_at", "outcome", "result", "problem" FROM `assistant_delegations`;--> statement-breakpoint
DROP TABLE `assistant_delegations`;--> statement-breakpoint
ALTER TABLE `__new_assistant_delegations` RENAME TO `assistant_delegations`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE UNIQUE INDEX `assistant_delegations_child_id_unique` ON `assistant_delegations` (`child_id`);--> statement-breakpoint
CREATE INDEX `assistant_delegations_parent_idx` ON `assistant_delegations` (`parent_id`,`created_at`);