CREATE TABLE `deck_templates` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`palette` text NOT NULL,
	`font_family` text,
	`decorations` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `deck_templates_created_idx` ON `deck_templates` (`created_at`);--> statement-breakpoint
ALTER TABLE `decks` ADD `template` text;