CREATE TABLE `assistant_condition_waits` (
	`id` text PRIMARY KEY NOT NULL,
	`conversation_id` text NOT NULL,
	`source_seq` integer NOT NULL,
	`request` text NOT NULL,
	`progress` text NOT NULL,
	`expires_at` integer,
	`status` text NOT NULL,
	`reason` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`conversation_id`) REFERENCES `assistant_conversations`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `assistant_condition_waits_source_idx` ON `assistant_condition_waits` (`conversation_id`,`source_seq`);--> statement-breakpoint
CREATE INDEX `assistant_condition_waits_due_idx` ON `assistant_condition_waits` (`status`,`expires_at`);