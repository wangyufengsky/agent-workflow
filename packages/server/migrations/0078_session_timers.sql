CREATE TABLE `assistant_session_schedules` (
	`id` text PRIMARY KEY NOT NULL,
	`conversation_id` text NOT NULL,
	`title` text NOT NULL,
	`prompt` text NOT NULL,
	`kind` text NOT NULL,
	`spec` text NOT NULL,
	`status` text NOT NULL,
	`next_run_at` integer,
	`last_run_at` integer,
	`run_count` integer DEFAULT 0 NOT NULL,
	`max_runs` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`conversation_id`) REFERENCES `assistant_conversations`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `assistant_session_schedules_conversation_idx` ON `assistant_session_schedules` (`conversation_id`);--> statement-breakpoint
CREATE INDEX `assistant_session_schedules_due_idx` ON `assistant_session_schedules` (`status`,`next_run_at`);--> statement-breakpoint
CREATE TABLE `assistant_waits` (
	`id` text PRIMARY KEY NOT NULL,
	`conversation_id` text NOT NULL,
	`wake_at` integer NOT NULL,
	`reason` text NOT NULL,
	`status` text NOT NULL,
	`created_at` integer NOT NULL,
	`settled_at` integer,
	FOREIGN KEY (`conversation_id`) REFERENCES `assistant_conversations`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `assistant_waits_conversation_idx` ON `assistant_waits` (`conversation_id`);--> statement-breakpoint
CREATE INDEX `assistant_waits_due_idx` ON `assistant_waits` (`status`,`wake_at`);