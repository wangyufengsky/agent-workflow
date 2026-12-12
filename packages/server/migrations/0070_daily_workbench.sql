CREATE TABLE `assistant_search` (
	`conversation_id` text NOT NULL,
	`seq` integer NOT NULL,
	`part_id` text,
	`content` text NOT NULL,
	PRIMARY KEY(`conversation_id`, `seq`),
	FOREIGN KEY (`conversation_id`) REFERENCES `assistant_conversations`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `personal_browser_pages` (
	`bookmarked` integer NOT NULL,
	`url` text NOT NULL,
	`title` text NOT NULL,
	`at` integer NOT NULL,
	PRIMARY KEY(`bookmarked`, `url`)
);
--> statement-breakpoint
CREATE TABLE `skill_versions` (
	`skill_id` text NOT NULL,
	`version` integer NOT NULL,
	`paths` text NOT NULL,
	`origin` text,
	PRIMARY KEY(`skill_id`, `version`)
);
--> statement-breakpoint
ALTER TABLE `assistant_conversations` ADD `pinned` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `assistant_conversations` ADD `archived` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `assistant_conversations` ADD `model` text;--> statement-breakpoint
ALTER TABLE `assistant_conversations` ADD `variant` text;--> statement-breakpoint
ALTER TABLE `assistant_conversations` ADD `search_bytes` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `assistant_turns` ADD `variant` text;--> statement-breakpoint
ALTER TABLE `user_skills` ADD `assistant_auto` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `user_skills` ADD `project_id` text;--> statement-breakpoint
ALTER TABLE `user_skills` ADD `origin` text;