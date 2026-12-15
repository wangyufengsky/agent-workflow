CREATE TABLE `assistant_copied_inputs` (
	`conversation_id` text NOT NULL,
	`session_id` text NOT NULL,
	`message_id` text PRIMARY KEY NOT NULL,
	FOREIGN KEY (`conversation_id`) REFERENCES `assistant_conversations`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `assistant_copied_owner` ON `assistant_copied_inputs` (`conversation_id`,`session_id`);