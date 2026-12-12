CREATE TABLE `assistant_delegations` (
	`id` text PRIMARY KEY NOT NULL,
	`parent_id` text NOT NULL,
	`child_id` text NOT NULL,
	`goal` text NOT NULL,
	`expected` text NOT NULL,
	`directory` text NOT NULL,
	`role` text NOT NULL,
	`agent` text NOT NULL,
	`mode` text NOT NULL,
	`created_at` integer NOT NULL,
	`finished_at` integer,
	`outcome` text,
	`result` text,
	`problem` text,
	FOREIGN KEY (`parent_id`) REFERENCES `assistant_conversations`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `assistant_delegations_child_id_unique` ON `assistant_delegations` (`child_id`);--> statement-breakpoint
CREATE INDEX `assistant_delegations_parent_idx` ON `assistant_delegations` (`parent_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `assistant_mcp_grants` (
	`conversation_id` text NOT NULL,
	`name` text NOT NULL,
	`tools` text NOT NULL,
	PRIMARY KEY(`conversation_id`, `name`),
	FOREIGN KEY (`conversation_id`) REFERENCES `assistant_conversations`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `assistant_task_transfers` (
	`task_id` text PRIMARY KEY NOT NULL,
	`conversation_id` text NOT NULL,
	`seq` integer NOT NULL,
	`request_id` text NOT NULL,
	FOREIGN KEY (`task_id`) REFERENCES `tasks`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `assistant_task_transfers_request` ON `assistant_task_transfers` (`conversation_id`,`request_id`);