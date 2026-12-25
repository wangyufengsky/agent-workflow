CREATE TABLE `workbench_journals` (
	`date` text PRIMARY KEY NOT NULL,
	`content` text DEFAULT '' NOT NULL,
	`excluded_activity_keys_json` text DEFAULT '[]' NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `workbench_todos` (
	`id` text PRIMARY KEY NOT NULL,
	`date` text NOT NULL,
	`title` text NOT NULL,
	`note` text DEFAULT '' NOT NULL,
	`status` text DEFAULT 'todo' NOT NULL,
	`priority` text DEFAULT 'normal' NOT NULL,
	`project_id` text,
	`linked_task_id` text,
	`linked_conversation_id` text,
	`source_label` text,
	`completed_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`linked_task_id`) REFERENCES `tasks`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`linked_conversation_id`) REFERENCES `assistant_conversations`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `workbench_todos_date_status_idx` ON `workbench_todos` (`date`,`status`);
--> statement-breakpoint
CREATE INDEX `workbench_todos_project_idx` ON `workbench_todos` (`project_id`);
--> statement-breakpoint
CREATE INDEX `workbench_todos_updated_idx` ON `workbench_todos` (`updated_at`);
--> statement-breakpoint
CREATE TABLE `workbench_notes` (
	`id` text PRIMARY KEY NOT NULL,
	`title` text NOT NULL,
	`content` text DEFAULT '' NOT NULL,
	`tags_json` text DEFAULT '[]' NOT NULL,
	`project_id` text,
	`pinned` integer DEFAULT 0 NOT NULL,
	`source_type` text DEFAULT 'manual' NOT NULL,
	`source_id` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `workbench_notes_pinned_updated_idx` ON `workbench_notes` (`pinned`,`updated_at`);
--> statement-breakpoint
CREATE INDEX `workbench_notes_project_idx` ON `workbench_notes` (`project_id`);
--> statement-breakpoint
CREATE TABLE `workbench_templates` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`kind` text NOT NULL,
	`sections_json` text NOT NULL,
	`prompt` text DEFAULT '' NOT NULL,
	`is_default` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `workbench_templates_kind_idx` ON `workbench_templates` (`kind`);
--> statement-breakpoint
CREATE TABLE `workbench_reports` (
	`id` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`period_start` text NOT NULL,
	`period_end` text NOT NULL,
	`title` text NOT NULL,
	`template_id` text NOT NULL,
	`template_name` text NOT NULL,
	`status` text DEFAULT 'draft' NOT NULL,
	`content` text NOT NULL,
	`evidence_json` text DEFAULT '[]' NOT NULL,
	`tomorrow_suggestions_json` text DEFAULT '[]' NOT NULL,
	`source_conversation_id` text,
	`trigger` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`source_conversation_id`) REFERENCES `assistant_conversations`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `workbench_reports_period_idx` ON `workbench_reports` (`kind`,`period_start`,`period_end`);
--> statement-breakpoint
CREATE INDEX `workbench_reports_status_updated_idx` ON `workbench_reports` (`status`,`updated_at`);
--> statement-breakpoint
CREATE VIRTUAL TABLE `workbench_journals_fts` USING fts5(
	journal_date UNINDEXED,
	content,
	tokenize='trigram'
);
--> statement-breakpoint
CREATE TRIGGER `workbench_journals_fts_ai` AFTER INSERT ON `workbench_journals` BEGIN
	INSERT INTO `workbench_journals_fts` (`rowid`, `journal_date`, `content`)
	VALUES (new.`rowid`, new.`date`, new.`content`);
END;
--> statement-breakpoint
CREATE TRIGGER `workbench_journals_fts_ad` AFTER DELETE ON `workbench_journals` BEGIN
	DELETE FROM `workbench_journals_fts` WHERE `rowid` = old.`rowid`;
END;
--> statement-breakpoint
CREATE TRIGGER `workbench_journals_fts_au` AFTER UPDATE ON `workbench_journals` BEGIN
	DELETE FROM `workbench_journals_fts` WHERE `rowid` = old.`rowid`;
	INSERT INTO `workbench_journals_fts` (`rowid`, `journal_date`, `content`)
	VALUES (new.`rowid`, new.`date`, new.`content`);
END;
--> statement-breakpoint
CREATE VIRTUAL TABLE `workbench_todos_fts` USING fts5(
	todo_id UNINDEXED,
	todo_date UNINDEXED,
	title,
	note,
	tokenize='trigram'
);
--> statement-breakpoint
CREATE TRIGGER `workbench_todos_fts_ai` AFTER INSERT ON `workbench_todos` BEGIN
	INSERT INTO `workbench_todos_fts` (`rowid`, `todo_id`, `todo_date`, `title`, `note`)
	VALUES (new.`rowid`, new.`id`, new.`date`, new.`title`, new.`note`);
END;
--> statement-breakpoint
CREATE TRIGGER `workbench_todos_fts_ad` AFTER DELETE ON `workbench_todos` BEGIN
	DELETE FROM `workbench_todos_fts` WHERE `rowid` = old.`rowid`;
END;
--> statement-breakpoint
CREATE TRIGGER `workbench_todos_fts_au` AFTER UPDATE ON `workbench_todos` BEGIN
	DELETE FROM `workbench_todos_fts` WHERE `rowid` = old.`rowid`;
	INSERT INTO `workbench_todos_fts` (`rowid`, `todo_id`, `todo_date`, `title`, `note`)
	VALUES (new.`rowid`, new.`id`, new.`date`, new.`title`, new.`note`);
END;
--> statement-breakpoint
CREATE VIRTUAL TABLE `workbench_notes_fts` USING fts5(
	note_id UNINDEXED,
	title,
	content,
	tags_json,
	tokenize='trigram'
);
--> statement-breakpoint
CREATE TRIGGER `workbench_notes_fts_ai` AFTER INSERT ON `workbench_notes` BEGIN
	INSERT INTO `workbench_notes_fts` (`rowid`, `note_id`, `title`, `content`, `tags_json`)
	VALUES (new.`rowid`, new.`id`, new.`title`, new.`content`, new.`tags_json`);
END;
--> statement-breakpoint
CREATE TRIGGER `workbench_notes_fts_ad` AFTER DELETE ON `workbench_notes` BEGIN
	DELETE FROM `workbench_notes_fts` WHERE `rowid` = old.`rowid`;
END;
--> statement-breakpoint
CREATE TRIGGER `workbench_notes_fts_au` AFTER UPDATE ON `workbench_notes` BEGIN
	DELETE FROM `workbench_notes_fts` WHERE `rowid` = old.`rowid`;
	INSERT INTO `workbench_notes_fts` (`rowid`, `note_id`, `title`, `content`, `tags_json`)
	VALUES (new.`rowid`, new.`id`, new.`title`, new.`content`, new.`tags_json`);
END;
--> statement-breakpoint
CREATE VIRTUAL TABLE `workbench_reports_fts` USING fts5(
	report_id UNINDEXED,
	period_start UNINDEXED,
	title,
	content,
	tokenize='trigram'
);
--> statement-breakpoint
CREATE TRIGGER `workbench_reports_fts_ai` AFTER INSERT ON `workbench_reports` BEGIN
	INSERT INTO `workbench_reports_fts` (`rowid`, `report_id`, `period_start`, `title`, `content`)
	VALUES (new.`rowid`, new.`id`, new.`period_start`, new.`title`, new.`content`);
END;
--> statement-breakpoint
CREATE TRIGGER `workbench_reports_fts_ad` AFTER DELETE ON `workbench_reports` BEGIN
	DELETE FROM `workbench_reports_fts` WHERE `rowid` = old.`rowid`;
END;
--> statement-breakpoint
CREATE TRIGGER `workbench_reports_fts_au` AFTER UPDATE ON `workbench_reports` BEGIN
	DELETE FROM `workbench_reports_fts` WHERE `rowid` = old.`rowid`;
	INSERT INTO `workbench_reports_fts` (`rowid`, `report_id`, `period_start`, `title`, `content`)
	VALUES (new.`rowid`, new.`id`, new.`period_start`, new.`title`, new.`content`);
END;
