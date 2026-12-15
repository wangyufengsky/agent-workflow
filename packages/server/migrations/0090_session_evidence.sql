CREATE TABLE `assistant_session_citations` (
	`request_id` text NOT NULL,
	`path` text NOT NULL,
	`start` integer NOT NULL,
	`end` integer NOT NULL,
	PRIMARY KEY(`request_id`, `path`, `start`, `end`),
	FOREIGN KEY (`request_id`) REFERENCES `assistant_session_requests`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
ALTER TABLE `assistant_session_requests` ADD `retrieved_at` integer;