CREATE TABLE `assistant_session_rule_commands` (
	`owner_id` text NOT NULL,
	`client_key` text NOT NULL,
	`rule_id` text NOT NULL,
	`intent_hash` text NOT NULL,
	PRIMARY KEY(`owner_id`, `client_key`),
	FOREIGN KEY (`owner_id`) REFERENCES `assistant_conversations`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`rule_id`) REFERENCES `assistant_session_rules`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `assistant_session_rule_runs` (
	`ordinal` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`id` text NOT NULL,
	`rule_id` text NOT NULL,
	`revision` integer NOT NULL,
	`spec` text NOT NULL,
	`status` text NOT NULL,
	`run_trigger` text NOT NULL,
	`due_at` integer NOT NULL,
	`missed` integer NOT NULL,
	`started_at` integer,
	`finished_at` integer,
	`turn_id` integer,
	`problem` text,
	`report` text,
	`report_key` text,
	FOREIGN KEY (`rule_id`) REFERENCES `assistant_session_rules`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `assistant_session_rule_runs_id_unique` ON `assistant_session_rule_runs` (`id`);--> statement-breakpoint
CREATE INDEX `session_rule_runs_history_idx` ON `assistant_session_rule_runs` (`rule_id`,`ordinal`);--> statement-breakpoint
CREATE UNIQUE INDEX `session_rule_runs_open_idx` ON `assistant_session_rule_runs` (`rule_id`) WHERE finished_at IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `session_rule_runs_tick_idx` ON `assistant_session_rule_runs` (`rule_id`,`revision`,`due_at`) WHERE run_trigger <> 'manual';--> statement-breakpoint
CREATE TABLE `assistant_session_rules` (
	`ordinal` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`id` text NOT NULL,
	`owner_id` text NOT NULL,
	`project_id` text,
	`scope_hash` text NOT NULL,
	`revision` integer NOT NULL,
	`status` text NOT NULL,
	`spec` text NOT NULL,
	`used` integer NOT NULL,
	`next_run_at` integer,
	`wake_at` integer,
	`problem` text,
	`zone` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`owner_id`) REFERENCES `assistant_conversations`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `assistant_session_rules_id_unique` ON `assistant_session_rules` (`id`);--> statement-breakpoint
CREATE INDEX `session_rules_owner_idx` ON `assistant_session_rules` (`owner_id`,`ordinal`);--> statement-breakpoint
CREATE INDEX `session_rules_due_idx` ON `assistant_session_rules` (`wake_at`);