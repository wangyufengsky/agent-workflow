CREATE TABLE `assistant_dispatches` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`conversation_id` text NOT NULL,
	`event_key` text NOT NULL,
	`kind` text NOT NULL,
	`subject_id` text NOT NULL,
	`root_id` text,
	`generation` integer NOT NULL,
	`status` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`session_id` text,
	`message_id` text,
	`turn_id` integer,
	`problem` text,
	FOREIGN KEY (`conversation_id`) REFERENCES `assistant_conversations`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `assistant_dispatch_event_idx` ON `assistant_dispatches` (`conversation_id`,`event_key`);--> statement-breakpoint
CREATE INDEX `assistant_dispatch_queue_idx` ON `assistant_dispatches` (`status`,`conversation_id`,`id`);--> statement-breakpoint
CREATE INDEX `assistant_dispatch_turn_idx` ON `assistant_dispatches` (`turn_id`);--> statement-breakpoint
CREATE INDEX `assistant_dispatch_root_idx` ON `assistant_dispatches` (`root_id`,`turn_id`);--> statement-breakpoint
CREATE TABLE `assistant_knowledge_recipients` (
	`turn_id` text PRIMARY KEY NOT NULL,
	`knowledge_id` text NOT NULL,
	`conversation_id` text NOT NULL,
	FOREIGN KEY (`conversation_id`) REFERENCES `assistant_conversations`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
ALTER TABLE `assistant_delegations` ADD `intent_hash` text;--> statement-breakpoint
ALTER TABLE `assistant_delegations` ADD `generation` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `assistant_conversations` ADD `automation_paused` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `assistant_conversations` ADD `automation_generation` integer DEFAULT 0 NOT NULL;