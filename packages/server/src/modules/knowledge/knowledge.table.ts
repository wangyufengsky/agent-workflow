import { PermissionMode } from '@aw/shared';
import { index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';
import { attemptsTable } from '../attempts/attempts.table.ts';
import { projectsTable } from '../projects/projects.table.ts';

/** 10 §knowledge_conversations (18 §3): questions about one project, with sources fixed at the start. */
export const knowledgeConversationsTable = sqliteTable(
  'knowledge_conversations',
  {
    id: text('id').primaryKey(),
    /** 代码来源不随工作区释放置空，防止历史对象回退到项目主目录。 */
    workspaceId: text('workspace_id'),
    projectId: text('project_id')
      .notNull()
      .references(() => projectsTable.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
    /** JSON `KnowledgeSources`. */
    sources: text('sources').notNull(),
    permissionMode: text('permission_mode').$type<PermissionMode>().notNull().default(PermissionMode.Ask),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [
    index('knowledge_conversations_project_idx').on(t.projectId),
    index('knowledge_conversations_updated_idx').on(t.updatedAt),
  ],
);

/** 10 §knowledge_turns: one question and its research attempt; the status is the attempt's. */
export const knowledgeTurnsTable = sqliteTable(
  'knowledge_turns',
  {
    id: text('id').primaryKey(),
    conversationId: text('conversation_id')
      .notNull()
      .references(() => knowledgeConversationsTable.id, { onDelete: 'cascade' }),
    seq: integer('seq').notNull(),
    question: text('question').notNull(),
    codeLocation: text('code_location'),
    attemptId: text('attempt_id')
      .notNull()
      .references(() => attemptsTable.id),
    /** Markdown with `[n]` markers, once `submit_answer` passed. */
    answer: text('answer'),
    /** JSON `CitationDTO[]`, written with the answer. */
    citations: text('citations'),
    createdAt: integer('created_at').notNull(),
    answeredAt: integer('answered_at'),
  },
  (t) => [
    uniqueIndex('knowledge_turns_conversation_seq_idx').on(t.conversationId, t.seq),
    index('knowledge_turns_attempt_idx').on(t.attemptId),
  ],
);
