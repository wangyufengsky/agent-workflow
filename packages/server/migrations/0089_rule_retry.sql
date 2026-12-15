DROP INDEX `session_rule_runs_tick_idx`;--> statement-breakpoint
ALTER TABLE `assistant_session_rule_runs` ADD `retry_of` text;--> statement-breakpoint
CREATE UNIQUE INDEX `session_rule_runs_tick_idx` ON `assistant_session_rule_runs` (`rule_id`,`revision`,`due_at`) WHERE run_trigger <> 'manual' AND status <> 'skipped';