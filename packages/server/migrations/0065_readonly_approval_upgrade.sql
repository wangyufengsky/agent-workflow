-- 旧版问答和设计的 full 只授权可核验的只读命令。新的完全访问由用户重新选择。
UPDATE knowledge_conversations SET permission_mode = 'ask' WHERE permission_mode = 'full';
--> statement-breakpoint
UPDATE project_designs SET permission_mode = 'ask' WHERE permission_mode = 'full';
