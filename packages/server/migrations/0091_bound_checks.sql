CREATE TABLE `assistant_session_observations` (
	`turn_id` integer PRIMARY KEY NOT NULL,
	`owner_id` text NOT NULL,
	`root_turn` integer NOT NULL,
	`source_seq` integer,
	`plan` text,
	`authority` text,
	`checked_at` integer NOT NULL,
	`evidence` text,
	`file` text,
	FOREIGN KEY (`turn_id`) REFERENCES `assistant_turns`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`owner_id`) REFERENCES `assistant_conversations`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `session_observations_root_idx` ON `assistant_session_observations` (`root_turn`,`turn_id`);--> statement-breakpoint
ALTER TABLE `assistant_session_waits` ADD `source_seq` integer;--> statement-breakpoint
ALTER TABLE `assistant_session_waits` ADD `work_id` integer;