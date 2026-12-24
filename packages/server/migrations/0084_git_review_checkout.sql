CREATE TABLE `assistant_app_calls` (
	`conversation_id` text NOT NULL,
	`session_id` text NOT NULL,
	`call_id` text NOT NULL,
	PRIMARY KEY(`conversation_id`, `session_id`, `call_id`),
	FOREIGN KEY (`conversation_id`) REFERENCES `assistant_conversations`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
ALTER TABLE `git_reviews` ADD `checkout` text;