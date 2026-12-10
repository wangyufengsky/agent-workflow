ALTER TABLE `tasks` ADD `old_project_id` text REFERENCES projects(id);--> statement-breakpoint
ALTER TABLE `tasks` ADD `old_ref` text;--> statement-breakpoint
ALTER TABLE `tasks` ADD `old_commit` text;--> statement-breakpoint
ALTER TABLE `worktrees` ADD `old_repo_path` text;