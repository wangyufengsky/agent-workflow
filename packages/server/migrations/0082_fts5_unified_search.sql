CREATE VIRTUAL TABLE `assistant_search_fts` USING fts5(
	conversation_id UNINDEXED,
	seq UNINDEXED,
	part_id UNINDEXED,
	content,
	tokenize='trigram'
);
--> statement-breakpoint
INSERT INTO `assistant_search_fts` (`conversation_id`, `seq`, `part_id`, `content`)
SELECT `conversation_id`, `seq`, `part_id`, `content` FROM `assistant_search`;
--> statement-breakpoint
CREATE TRIGGER `assistant_search_fts_ai` AFTER INSERT ON `assistant_search` BEGIN
	INSERT INTO `assistant_search_fts` (`conversation_id`, `seq`, `part_id`, `content`)
	VALUES (new.`conversation_id`, new.`seq`, new.`part_id`, new.`content`);
END;
--> statement-breakpoint
CREATE TRIGGER `assistant_search_fts_ad` AFTER DELETE ON `assistant_search` BEGIN
	DELETE FROM `assistant_search_fts`
	WHERE `conversation_id` = old.`conversation_id` AND `seq` = old.`seq`;
END;
--> statement-breakpoint
CREATE TRIGGER `assistant_search_fts_au` AFTER UPDATE ON `assistant_search` BEGIN
	DELETE FROM `assistant_search_fts`
	WHERE `conversation_id` = old.`conversation_id` AND `seq` = old.`seq`;
	INSERT INTO `assistant_search_fts` (`conversation_id`, `seq`, `part_id`, `content`)
	VALUES (new.`conversation_id`, new.`seq`, new.`part_id`, new.`content`);
END;
--> statement-breakpoint
CREATE VIRTUAL TABLE `assistant_memories_fts` USING fts5(
	memory_id UNINDEXED,
	project_id UNINDEXED,
	content,
	tokenize='trigram'
);
--> statement-breakpoint
INSERT INTO `assistant_memories_fts` (`memory_id`, `project_id`, `content`)
SELECT `id`, `project_id`, `content` FROM `assistant_memories`;
--> statement-breakpoint
CREATE TRIGGER `assistant_memories_fts_ai` AFTER INSERT ON `assistant_memories` BEGIN
	INSERT INTO `assistant_memories_fts` (`memory_id`, `project_id`, `content`)
	VALUES (new.`id`, new.`project_id`, new.`content`);
END;
--> statement-breakpoint
CREATE TRIGGER `assistant_memories_fts_ad` AFTER DELETE ON `assistant_memories` BEGIN
	DELETE FROM `assistant_memories_fts` WHERE `memory_id` = old.`id`;
END;
--> statement-breakpoint
CREATE TRIGGER `assistant_memories_fts_au` AFTER UPDATE ON `assistant_memories` BEGIN
	DELETE FROM `assistant_memories_fts` WHERE `memory_id` = old.`id`;
	INSERT INTO `assistant_memories_fts` (`memory_id`, `project_id`, `content`)
	VALUES (new.`id`, new.`project_id`, new.`content`);
END;
--> statement-breakpoint
CREATE VIRTUAL TABLE `knowledge_turns_fts` USING fts5(
	turn_id UNINDEXED,
	conversation_id UNINDEXED,
	question,
	answer,
	tokenize='trigram'
);
--> statement-breakpoint
INSERT INTO `knowledge_turns_fts` (`turn_id`, `conversation_id`, `question`, `answer`)
SELECT `id`, `conversation_id`, `question`, COALESCE(`answer`, '') FROM `knowledge_turns`;
--> statement-breakpoint
CREATE TRIGGER `knowledge_turns_fts_ai` AFTER INSERT ON `knowledge_turns` BEGIN
	INSERT INTO `knowledge_turns_fts` (`turn_id`, `conversation_id`, `question`, `answer`)
	VALUES (new.`id`, new.`conversation_id`, new.`question`, COALESCE(new.`answer`, ''));
END;
--> statement-breakpoint
CREATE TRIGGER `knowledge_turns_fts_ad` AFTER DELETE ON `knowledge_turns` BEGIN
	DELETE FROM `knowledge_turns_fts` WHERE `turn_id` = old.`id`;
END;
--> statement-breakpoint
CREATE TRIGGER `knowledge_turns_fts_au` AFTER UPDATE ON `knowledge_turns` BEGIN
	DELETE FROM `knowledge_turns_fts` WHERE `turn_id` = old.`id`;
	INSERT INTO `knowledge_turns_fts` (`turn_id`, `conversation_id`, `question`, `answer`)
	VALUES (new.`id`, new.`conversation_id`, new.`question`, COALESCE(new.`answer`, ''));
END;
--> statement-breakpoint
CREATE VIRTUAL TABLE `design_sections_fts` USING fts5(
	section_id UNINDEXED,
	design_id UNINDEXED,
	title,
	summary,
	tokenize='trigram'
);
--> statement-breakpoint
INSERT INTO `design_sections_fts` (`section_id`, `design_id`, `title`, `summary`)
SELECT `id`, `design_id`, `title`, `summary` FROM `design_sections`;
--> statement-breakpoint
CREATE TRIGGER `design_sections_fts_ai` AFTER INSERT ON `design_sections` BEGIN
	INSERT INTO `design_sections_fts` (`section_id`, `design_id`, `title`, `summary`)
	VALUES (new.`id`, new.`design_id`, new.`title`, new.`summary`);
END;
--> statement-breakpoint
CREATE TRIGGER `design_sections_fts_ad` AFTER DELETE ON `design_sections` BEGIN
	DELETE FROM `design_sections_fts` WHERE `section_id` = old.`id`;
END;
--> statement-breakpoint
CREATE TRIGGER `design_sections_fts_au` AFTER UPDATE ON `design_sections` BEGIN
	DELETE FROM `design_sections_fts` WHERE `section_id` = old.`id`;
	INSERT INTO `design_sections_fts` (`section_id`, `design_id`, `title`, `summary`)
	VALUES (new.`id`, new.`design_id`, new.`title`, new.`summary`);
END;
