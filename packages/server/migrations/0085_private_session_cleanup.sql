CREATE TABLE `assistant_restricted_sessions` (
	`message_id` text PRIMARY KEY NOT NULL,
	`owner_id` text NOT NULL,
	`turn_id` integer NOT NULL,
	`session_id` text
);
