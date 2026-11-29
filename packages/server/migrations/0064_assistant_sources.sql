CREATE TABLE `assistant_sources` (
	`key` text PRIMARY KEY NOT NULL,
	`conversation_id` text NOT NULL,
	`location` text NOT NULL,
	`label` text NOT NULL,
	`cursor` text NOT NULL,
	`opened_at` integer NOT NULL,
	FOREIGN KEY (`conversation_id`) REFERENCES `assistant_conversations`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `assistant_sources_conversation_idx` ON `assistant_sources` (`conversation_id`,`opened_at`);