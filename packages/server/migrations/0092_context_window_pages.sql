CREATE TABLE `context_window_pages` (
	`session_id` text NOT NULL,
	`conversation_id` text,
	`attempt_id` text,
	`epoch` text NOT NULL,
	`parent` integer NOT NULL,
	`root` text NOT NULL,
	`page` integer NOT NULL,
	`chain` text NOT NULL,
	`entries` text NOT NULL,
	PRIMARY KEY(`session_id`, `page`),
	FOREIGN KEY (`conversation_id`) REFERENCES `assistant_conversations`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`attempt_id`) REFERENCES `attempts`(`id`) ON UPDATE no action ON DELETE cascade
);
