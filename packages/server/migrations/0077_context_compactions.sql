CREATE TABLE `context_compactions` (
	`id` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`conversation_id` text,
	`task_id` text,
	`boundary_message_id` text NOT NULL,
	`summary_text` text NOT NULL,
	`model` text NOT NULL,
	`trigger` text NOT NULL,
	`tokens_before` integer,
	`tokens_after` integer,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`conversation_id`) REFERENCES `assistant_conversations`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`task_id`) REFERENCES `tasks`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `context_compactions_session_idx` ON `context_compactions` (`session_id`);--> statement-breakpoint
DROP TABLE `context_summaries`;