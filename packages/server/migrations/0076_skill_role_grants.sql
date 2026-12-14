CREATE TABLE `skill_role_grants` (
	`skill_id` text NOT NULL,
	`project_id` text,
	`role_id` text NOT NULL,
	FOREIGN KEY (`skill_id`) REFERENCES `user_skills`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`role_id`) REFERENCES `roles`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `skill_role_grants_project` ON `skill_role_grants` (`skill_id`,`project_id`,`role_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `skill_role_grants_global` ON `skill_role_grants` (`skill_id`,`role_id`) WHERE "skill_role_grants"."project_id" IS NULL;