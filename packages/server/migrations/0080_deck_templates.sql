CREATE TABLE `deck_templates` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`source_file_name` text,
	`palette` text NOT NULL,
	`roles` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `deck_templates_updated_idx` ON `deck_templates` (`updated_at`);--> statement-breakpoint
ALTER TABLE `decks` ADD `template_id` text REFERENCES deck_templates(id) ON DELETE SET NULL;