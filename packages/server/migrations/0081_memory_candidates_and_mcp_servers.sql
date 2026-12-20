CREATE TABLE `assistant_memory_candidates` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`source_kind` text NOT NULL,
	`source_id` text NOT NULL,
	`source_label` text NOT NULL,
	`content` text NOT NULL,
	`fingerprint` text NOT NULL,
	`status` text NOT NULL,
	`memory_id` text,
	`created_at` integer NOT NULL,
	`resolved_at` integer,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`memory_id`) REFERENCES `assistant_memories`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `assistant_memory_candidates_project_status_idx` ON `assistant_memory_candidates` (`project_id`,`status`,`created_at`);--> statement-breakpoint
CREATE INDEX `assistant_memory_candidates_source_idx` ON `assistant_memory_candidates` (`source_kind`,`source_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `assistant_memory_candidates_dedupe_idx` ON `assistant_memory_candidates` (`source_kind`,`source_id`,`fingerprint`);--> statement-breakpoint
CREATE TABLE `managed_mcp_servers` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`transport` text NOT NULL,
	`command` text,
	`cwd` text,
	`url` text,
	`env_keys` text DEFAULT '[]' NOT NULL,
	`env_credential_id` text,
	`header_keys` text DEFAULT '[]' NOT NULL,
	`header_credential_id` text,
	`timeout_ms` integer,
	`enabled` integer DEFAULT true NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`env_credential_id`) REFERENCES `credentials`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`header_credential_id`) REFERENCES `credentials`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `managed_mcp_servers_name_idx` ON `managed_mcp_servers` (`name`);--> statement-breakpoint
CREATE INDEX `managed_mcp_servers_updated_idx` ON `managed_mcp_servers` (`updated_at`);