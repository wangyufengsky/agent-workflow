import { statSync } from 'node:fs';
import {
  askKnowledgeOp,
  assistantToolName,
  type BusinessReference,
  createBatchOp,
  createDesignOp,
  createInitiativeOp,
  createScheduleOp,
  EntityKind,
  MCP_ASSISTANT_TOOL_PREFIX,
  startGitReviewOp,
  type TranscriptEntry,
  TranscriptEntryKind,
} from '@aw/shared';
import { and, eq, gte, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Db } from '../../core/db/database.ts';
import { buildFtsTrigramQuery } from '../../core/db/fts.ts';
import { assistantCollaborationSourcesTable as origins } from './assistant.collaboration.table.ts';
import { assistantConversationsTable as conversations, assistantSearchTable as messages } from './assistant.table.ts';
import { readAssistantHistory } from './assistant-history.ts';

const PAGE_SIZE = 30;
const askTool = MCP_ASSISTANT_TOOL_PREFIX + assistantToolName(askKnowledgeOp.id);
type Origin = typeof origins.$inferInsert;

// 旧版创建和追问都会生成问答实体卡。历史工具回执可能已被截短，不把残片当作成功证据。
const askReceipt = z
  .string()
  .transform((text, ctx) => {
    try {
      const value: unknown = JSON.parse(text);
      return value;
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      ctx.addIssue({ code: 'custom', message: error.message });
      return z.NEVER;
    }
  })
  .pipe(z.object({ status: z.literal('researching'), knowledge_conversation_id: z.string().min(1) }));

const businessCreations = new Map<EntityKind, string>([
  [EntityKind.GitReview, startGitReviewOp.id],
  [EntityKind.Design, createDesignOp.id],
  [EntityKind.Initiative, createInitiativeOp.id],
  [EntityKind.Batch, createBatchOp.id],
  [EntityKind.Schedule, createScheduleOp.id],
]);
// 即时登记与旧卡补录共用创建证据，打开和更新同一个对象不能改变归属。
export function isBusinessCreation(kind: EntityKind, operation?: string): kind is BusinessReference['kind'] {
  return operation !== undefined && businessCreations.get(kind) === operation;
}

function creationRecords(id: string, entries: TranscriptEntry[]): Origin[] {
  const asked = new Set<string>();
  for (const e of entries) {
    if (
      e.kind !== TranscriptEntryKind.ToolResult ||
      e.data.tool !== askTool ||
      e.data.status !== 'completed' ||
      !e.data.output
    )
      continue;
    const receipt = askReceipt.safeParse(e.data.output);
    if (receipt.success) asked.add(receipt.data.knowledge_conversation_id);
  }
  const result: Origin[] = [];
  for (const entry of entries) {
    if (entry.kind !== TranscriptEntryKind.EntityRef) continue;
    const { kind, id: entityId } = entry.data;
    if (
      kind !== EntityKind.Deck &&
      kind !== EntityKind.Task &&
      kind !== EntityKind.KnowledgeConversation &&
      !isBusinessCreation(kind, entry.operationId)
    )
      continue;
    if (
      kind === EntityKind.KnowledgeConversation &&
      (entry.operationId === undefined ? !asked.has(entityId) : entry.operationId !== askKnowledgeOp.id)
    )
      continue;
    result.push({ id: entityId, kind, conversationId: id, seq: entry.sourceSeq ?? entry.seq });
  }
  return result;
}

/** 只在搜索时读取追加过的文件。回读到包含变化的用户轮次，跨多个分片的回答与历史视图合并一致。 */
export function createConversationSearch(db: Db, fileOf: (c: { id: string }) => string) {
  function refresh(ids?: string[]) {
    const cursors = db
      .select({ id: conversations.id, bytes: conversations.searchBytes })
      .from(conversations)
      .where(ids ? inArray(conversations.id, ids) : undefined)
      .all();
    for (const cursor of cursors) {
      const file = fileOf(cursor);
      const size = statSync(file, { throwIfNoEntry: false })?.size ?? 0;
      if (cursor.bytes === size) continue;
      let offset: number | null = size;
      const rows: (typeof messages.$inferInsert)[] = [];
      const sources: Origin[] = [];
      let first = 0;
      do {
        const page = readAssistantHistory(file, offset);
        first = page.entries[0]?.seq ?? 0;
        sources.push(...creationRecords(cursor.id, page.entries));
        for (const item of page.entries) {
          if (item.kind === TranscriptEntryKind.Text || item.kind === TranscriptEntryKind.UserMessage) {
            rows.push({
              conversationId: cursor.id,
              seq: item.seq,
              partId: 'partId' in item ? item.partId : null,
              content: item.data.text,
            });
          }
        }
        offset = page.before;
      } while (offset !== null && (size < cursor.bytes || offset > cursor.bytes));
      db.transaction((tx) => {
        tx.delete(messages)
          .where(and(eq(messages.conversationId, cursor.id), gte(messages.seq, first)))
          .run();
        // 限制每条 SQL 的参数数量，不限制可索引的历史长度。
        const batch = 200;
        for (let i = 0; i < rows.length; i += batch)
          tx.insert(messages)
            .values(rows.slice(i, i + batch))
            .run();
        for (let i = 0; i < sources.length; i += batch)
          tx.insert(origins)
            .values(sources.slice(i, i + batch))
            .onConflictDoNothing()
            .run();
        tx.update(conversations).set({ searchBytes: size }).where(eq(conversations.id, cursor.id)).run();
      });
    }
  }

  const search = (q: string, offset: number) => {
    refresh();
    const ftsQuery = buildFtsTrigramQuery(q);
    const hits =
      ftsQuery !== null
        ? db.all<{ id: string; seq: number | null; partId: string | null; snippet: string }>(sql`
            WITH title_hits(id, seq, partId, content) AS (
              SELECT id, NULL, NULL, title
              FROM ${conversations}
              WHERE instr(lower(title), lower(${q})) > 0
            ),
            body_hits(id, seq, partId, content) AS (
              SELECT conversation_id, seq, part_id, content
              FROM assistant_search_fts
              WHERE assistant_search_fts MATCH ${ftsQuery}
            ),
            combined AS (
              SELECT * FROM title_hits
              UNION ALL
              SELECT * FROM body_hits
            ),
            positioned AS (
              SELECT *, instr(lower(content), lower(${q})) AS pos FROM combined
            )
            SELECT m.id, seq, partId,
              CASE WHEN pos > 0 THEN substr(content, max(1, pos - 30), length(${q}) + 80) ELSE substr(content, 1, 110) END AS snippet
            FROM positioned AS m
            JOIN ${conversations} AS c ON c.id = m.id
            ORDER BY c.updated_at DESC, c.id, seq IS NOT NULL, seq DESC
            LIMIT ${PAGE_SIZE + 1} OFFSET ${offset}
          `)
        : db.all<{ id: string; seq: number | null; partId: string | null; snippet: string }>(sql`
            WITH visible(id, seq, partId, content) AS (
              SELECT id, NULL, NULL, title FROM ${conversations}
              UNION ALL SELECT conversation_id, seq, part_id, content FROM ${messages}
            ), matches AS (
              SELECT *, instr(lower(content),lower(${q})) AS pos FROM visible
            )
            SELECT m.id, seq, partId, substr(content,max(1,pos-30),length(${q})+80) AS snippet
            FROM matches AS m JOIN ${conversations} AS c ON c.id=m.id
            WHERE pos>0 ORDER BY c.updated_at DESC, c.id, seq IS NOT NULL, seq DESC LIMIT ${PAGE_SIZE + 1} OFFSET ${offset}
          `);
    return { items: hits.slice(0, PAGE_SIZE), nextOffset: hits.length > PAGE_SIZE ? offset + PAGE_SIZE : null };
  };
  return { search, refresh };
}
