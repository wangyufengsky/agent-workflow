CREATE TABLE `assistant_workspaces` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`kind` text NOT NULL,
	`directory` text NOT NULL,
	`repo_path` text NOT NULL,
	`branch` text,
	`base_sha` text NOT NULL,
	`original_paths` text NOT NULL,
	`created_at` integer NOT NULL,
	`identity` text,
	`problem` text,
	`released_at` integer
);
--> statement-breakpoint
CREATE INDEX `assistant_workspace_project_idx` ON `assistant_workspaces` (`project_id`);--> statement-breakpoint
CREATE TABLE `assistant_development_agents` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text,
	`name` text NOT NULL,
	`description` text NOT NULL,
	`role` text NOT NULL,
	`prompt` text NOT NULL,
	`model` text,
	`variant` text
);
--> statement-breakpoint
CREATE TABLE `assistant_development_trust` (
	`project_id` text PRIMARY KEY NOT NULL,
	`repo_path` text NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `assistant_changes` (
	`turn_id` integer PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`start_seq` integer NOT NULL,
	`baseline` text NOT NULL,
	`changes` text NOT NULL,
	`conflicts` text NOT NULL,
	FOREIGN KEY (`turn_id`) REFERENCES `assistant_turns`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `assistant_forks` (
	`conversation_id` text PRIMARY KEY NOT NULL,
	`parent_id` text NOT NULL,
	`cutoff_seq` integer NOT NULL,
	FOREIGN KEY (`conversation_id`) REFERENCES `assistant_conversations`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `assistant_restores` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`conversation_id` text NOT NULL,
	`first_turn` integer NOT NULL,
	`last_turn` integer NOT NULL,
	`end_seq` integer NOT NULL,
	`original_session` text,
	`direction` text NOT NULL,
	`pending_path` text,
	`closed_at` integer,
	FOREIGN KEY (`conversation_id`) REFERENCES `assistant_conversations`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `assistant_restores_conversation_idx` ON `assistant_restores` (`conversation_id`,`id`);--> statement-breakpoint
ALTER TABLE `assistant_conversations` ADD `workspace_id` text REFERENCES assistant_workspaces(id);--> statement-breakpoint
ALTER TABLE `assistant_conversations` ADD `agent_id` text;--> statement-breakpoint
ALTER TABLE `assistant_turns` ADD `development_agent` text;--> statement-breakpoint
ALTER TABLE `assistant_turns` ADD `permission_mode` text;