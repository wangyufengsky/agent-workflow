CREATE TABLE `context_window_index` (
	`session_id` text NOT NULL,
	`seq` integer NOT NULL,
	`message_id` text NOT NULL,
	`entry` text NOT NULL,
	PRIMARY KEY(`session_id`, `seq`),
	FOREIGN KEY (`session_id`) REFERENCES `context_windows`(`session_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `context_window_message` ON `context_window_index` (`session_id`,`message_id`);--> statement-breakpoint
CREATE TABLE `context_sends` (
	`request_id` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`step_key` text NOT NULL,
	`generation` integer NOT NULL,
	`snapshot` text NOT NULL,
	`created_at` integer NOT NULL,
	`received_at` integer,
	`http_status` integer,
	FOREIGN KEY (`session_id`) REFERENCES `context_windows`(`session_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `context_send_step` ON `context_sends` (`session_id`,`step_key`);--> statement-breakpoint
CREATE INDEX `context_send_time` ON `context_sends` (`session_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `context_windows` (
	`session_id` text PRIMARY KEY NOT NULL,
	`conversation_id` text,
	`attempt_id` text,
	`epoch` text NOT NULL,
	`generation` integer NOT NULL,
	`checkpoint` text,
	`checksum` text,
	`progress` text,
	`manual` integer DEFAULT false NOT NULL,
	`recovery` text,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`conversation_id`) REFERENCES `assistant_conversations`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`attempt_id`) REFERENCES `attempts`(`id`) ON UPDATE no action ON DELETE cascade
);
