CREATE TABLE `assistant_session_messages` (
	`id` text PRIMARY KEY NOT NULL,
	`from_conversation_id` text NOT NULL,
	`to_conversation_id` text NOT NULL,
	`content` text NOT NULL,
	`expect_reply` integer DEFAULT false NOT NULL,
	`auto_hop` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`from_conversation_id`) REFERENCES `assistant_conversations`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`to_conversation_id`) REFERENCES `assistant_conversations`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `assistant_session_messages_from_idx` ON `assistant_session_messages` (`from_conversation_id`);--> statement-breakpoint
CREATE INDEX `assistant_session_messages_to_idx` ON `assistant_session_messages` (`to_conversation_id`);--> statement-breakpoint
ALTER TABLE `assistant_delegations` ADD `target_project_id` text;