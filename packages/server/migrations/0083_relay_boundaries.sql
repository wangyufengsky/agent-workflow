ALTER TABLE `assistant_session_requests` ADD `parent_id` text;--> statement-breakpoint
CREATE INDEX `session_requests_parent_idx` ON `assistant_session_requests` (`parent_id`,`finished_at`);