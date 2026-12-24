ALTER TABLE `tasks` ADD `merge_target_commit` text;--> statement-breakpoint
ALTER TABLE `worktrees` ADD `identity` text;--> statement-breakpoint
ALTER TABLE `worktrees` ADD `old_identity` text;