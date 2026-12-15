CREATE TABLE `assistant_session_extensions` (
	`root_id` text NOT NULL,
	`owner_id` text NOT NULL,
	`client_key` text NOT NULL,
	`request_id` text NOT NULL,
	PRIMARY KEY(`owner_id`, `client_key`)
);
--> statement-breakpoint
CREATE INDEX `session_extensions_root_idx` ON `assistant_session_extensions` (`root_id`);--> statement-breakpoint
CREATE TABLE `assistant_session_grants` (
	`id` text PRIMARY KEY NOT NULL,
	`owner_id` text NOT NULL,
	`project_id` text NOT NULL,
	`target_id` text,
	`branch` text NOT NULL,
	`commit_sha` text NOT NULL,
	`dirty` integer NOT NULL,
	`repo_hash` text NOT NULL,
	`session_id` text,
	`workspace_id` text,
	`scope` text NOT NULL,
	`source_hash` text NOT NULL,
	`created_at` integer NOT NULL,
	`revoked_at` integer,
	FOREIGN KEY (`owner_id`) REFERENCES `assistant_conversations`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `session_grants_owner_idx` ON `assistant_session_grants` (`owner_id`,`revoked_at`);--> statement-breakpoint
CREATE INDEX `session_grants_target_idx` ON `assistant_session_grants` (`target_id`,`revoked_at`);--> statement-breakpoint
CREATE TABLE `assistant_session_members` (
	`wait_id` text NOT NULL,
	`request_id` text NOT NULL,
	PRIMARY KEY(`wait_id`, `request_id`),
	FOREIGN KEY (`wait_id`) REFERENCES `assistant_session_waits`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `session_members_request_idx` ON `assistant_session_members` (`request_id`);--> statement-breakpoint
CREATE TABLE `assistant_session_messages` (
	`id` text PRIMARY KEY NOT NULL,
	`request_id` text NOT NULL,
	`seq` integer NOT NULL,
	`from_id` text NOT NULL,
	`to_id` text NOT NULL,
	`client_key` text NOT NULL,
	`intent_hash` text NOT NULL,
	`kind` text NOT NULL,
	`reply_to` text,
	`text` text NOT NULL,
	`unverified` text,
	`created_at` integer NOT NULL,
	`late` integer NOT NULL,
	FOREIGN KEY (`request_id`) REFERENCES `assistant_session_requests`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `session_messages_seq_idx` ON `assistant_session_messages` (`request_id`,`seq`);--> statement-breakpoint
CREATE UNIQUE INDEX `session_messages_key_idx` ON `assistant_session_messages` (`from_id`,`client_key`);--> statement-breakpoint
CREATE TABLE `assistant_session_requests` (
	`ordinal` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`id` text NOT NULL,
	`root_id` text NOT NULL,
	`previous_id` text,
	`owner_id` text NOT NULL,
	`target_id` text NOT NULL,
	`grant_id` text NOT NULL,
	`owner_generation` integer NOT NULL,
	`target_generation` integer NOT NULL,
	`source_seq` integer,
	`client_key` text NOT NULL,
	`intent_hash` text NOT NULL,
	`project_id` text NOT NULL,
	`project_name` text NOT NULL,
	`branch` text NOT NULL,
	`commit_sha` text NOT NULL,
	`dirty` integer NOT NULL,
	`goal` text NOT NULL,
	`expected` text NOT NULL,
	`material` text,
	`status` text NOT NULL,
	`problem` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`finished_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `assistant_session_requests_id_unique` ON `assistant_session_requests` (`id`);--> statement-breakpoint
CREATE UNIQUE INDEX `session_requests_key_idx` ON `assistant_session_requests` (`owner_id`,`client_key`);--> statement-breakpoint
CREATE INDEX `session_requests_owner_idx` ON `assistant_session_requests` (`owner_id`,`updated_at`);--> statement-breakpoint
CREATE INDEX `session_requests_target_idx` ON `assistant_session_requests` (`target_id`,`updated_at`);--> statement-breakpoint
CREATE INDEX `session_requests_grant_idx` ON `assistant_session_requests` (`grant_id`,`finished_at`);--> statement-breakpoint
CREATE INDEX `session_requests_root_idx` ON `assistant_session_requests` (`root_id`);--> statement-breakpoint
CREATE TABLE `assistant_session_root_turns` (
	`root_id` text NOT NULL,
	`turn_id` integer NOT NULL,
	`owner_id` text NOT NULL,
	PRIMARY KEY(`root_id`, `turn_id`)
);
--> statement-breakpoint
CREATE TABLE `assistant_session_waits` (
	`id` text PRIMARY KEY NOT NULL,
	`owner_id` text NOT NULL,
	`generation` integer NOT NULL,
	`turn_id` integer,
	`client_key` text NOT NULL,
	`intent_hash` text NOT NULL,
	`origin_id` text,
	`root_id` text NOT NULL,
	`mode` text NOT NULL,
	`status` text NOT NULL,
	`reason` text NOT NULL,
	`resume_instruction` text NOT NULL,
	`deadline_at` integer,
	`created_at` integer NOT NULL,
	`ended_at` integer,
	`problem` text,
	FOREIGN KEY (`owner_id`) REFERENCES `assistant_conversations`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `session_waits_key_idx` ON `assistant_session_waits` (`owner_id`,`client_key`);--> statement-breakpoint
CREATE INDEX `session_waits_owner_idx` ON `assistant_session_waits` (`owner_id`,`ended_at`,`created_at`);--> statement-breakpoint
CREATE INDEX `session_waits_due_idx` ON `assistant_session_waits` (`status`,`deadline_at`);