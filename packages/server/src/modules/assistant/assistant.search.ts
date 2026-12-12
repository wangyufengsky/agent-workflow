import { statSync } from 'node:fs';
import { TranscriptEntryKind } from '@aw/shared';
import { and, eq, gte, sql } from 'drizzle-orm';
import type { Db } from '../../core/db/database.ts';
import { assistantConversationsTable as conversations, assistantSearchTable as messages } from './assistant.table.ts';
import { readAssistantHistory } from './assistant-history.ts';

const PAGE_SIZE = 30;

/** 只在搜索时读取追加过的文件。回读到包含变化的用户轮次，跨多个分片的回答与历史视图合并一致。 */
export function createConversationSearch(db: Db, fileOf: (c: { id: string }) => string) {
  function refresh() {
    const cursors = db.select({ id: conversations.id, bytes: conversations.searchBytes }).from(conversations).all();
    for (const cursor of cursors) {
      const file = fileOf(cursor);
      const size = statSync(file, { throwIfNoEntry: false })?.size ?? 0;
      if (cursor.bytes === size) continue;
      let offset: number | null = size;
      const rows: (typeof messages.$inferInsert)[] = [];
      let first = 0;
      do {
        const page = readAssistantHistory(file, offset);
        first = page.entries[0]?.seq ?? 0;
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
        tx.update(conversations).set({ searchBytes: size }).where(eq(conversations.id, cursor.id)).run();
      });
    }
  }

  return (q: string, offset: number) => {
    refresh();
    const hits = db.all<{ id: string; seq: number | null; partId: string | null; snippet: string }>(sql`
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
}
