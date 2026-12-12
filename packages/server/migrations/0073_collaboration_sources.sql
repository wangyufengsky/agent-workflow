CREATE TABLE `assistant_collaboration_sources` (
	`kind` text NOT NULL,
	`id` text NOT NULL,
	`conversation_id` text NOT NULL,
	`seq` integer NOT NULL,
	PRIMARY KEY(`kind`, `id`)
);
--> statement-breakpoint
CREATE INDEX `assistant_collaboration_sources_conversation_idx` ON `assistant_collaboration_sources` (`conversation_id`);--> statement-breakpoint
ALTER TABLE `assistant_delegations` ADD `source_seq` integer;
--> statement-breakpoint
UPDATE `assistant_conversations` SET `search_bytes` = 0;
