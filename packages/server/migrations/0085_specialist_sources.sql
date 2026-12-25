ALTER TABLE `deck_runs` ADD `code_location` text;--> statement-breakpoint
ALTER TABLE `decks` ADD `workspace_id` text;--> statement-breakpoint
ALTER TABLE `project_designs` ADD `workspace_id` text;--> statement-breakpoint
ALTER TABLE `knowledge_conversations` ADD `workspace_id` text;--> statement-breakpoint
ALTER TABLE `knowledge_turns` ADD `code_location` text;