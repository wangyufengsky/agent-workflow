CREATE TABLE `context_summary_events` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`conversation_id` text NOT NULL,
	`session_id` text NOT NULL,
	`event` text NOT NULL,
	FOREIGN KEY (`conversation_id`) REFERENCES `assistant_conversations`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `context_summary_event_idx` ON `context_summary_events` (`conversation_id`,`id`);--> statement-breakpoint
ALTER TABLE `context_summaries` ADD `manifest` text;--> statement-breakpoint
ALTER TABLE `context_summaries` ADD `manager_model` text;--> statement-breakpoint
ALTER TABLE `context_summaries` ADD `scope_digest` text;