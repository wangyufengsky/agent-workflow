import { type AssistantSource, assistantSourceKey, assistantSourceSchema } from '@aw/shared';
import { and, desc, eq, gte, isNull, lte, or } from 'drizzle-orm';
import type { DbExecutor } from '../../core/db/database.ts';
import { assistantSourcesTable as sources, assistantTurnsTable as turns } from './assistant.table.ts';

export function createSourceRepo(db: DbExecutor) {
  const decode = (row: typeof sources.$inferSelect) => ({
    ...row,
    source: assistantSourceSchema.parse(JSON.parse(row.location)),
  });
  return {
    // 旧数据的来源只在助手记录的导航卡里。仅检查创建问答时恰好在运行的会话。
    potentialOrigins(createdAt: number) {
      return db
        .select({ id: turns.conversationId })
        .from(turns)
        .where(and(lte(turns.startedAt, createdAt), or(isNull(turns.endedAt), gte(turns.endedAt, createdAt))))
        .groupBy(turns.conversationId)
        .all();
    },
    get(source: AssistantSource) {
      const row = db
        .select()
        .from(sources)
        .where(eq(sources.key, assistantSourceKey(source)))
        .get();
      return row && decode(row);
    },
    cursor(key: string) {
      return db.select({ cursor: sources.cursor }).from(sources).where(eq(sources.key, key)).get()?.cursor ?? '';
    },
    advance(key: string, cursor: string) {
      db.update(sources).set({ cursor }).where(eq(sources.key, key)).run();
    },
    list(conversationId?: string) {
      return db
        .select()
        .from(sources)
        .where(conversationId === undefined ? undefined : eq(sources.conversationId, conversationId))
        .orderBy(desc(sources.openedAt), desc(sources.key))
        .all()
        .map(decode);
    },
    save(source: AssistantSource, conversationId: string, label: string, cursor: string, openedAt: number) {
      const row = {
        key: assistantSourceKey(source),
        conversationId,
        location: JSON.stringify(source),
        label,
        cursor,
        openedAt,
      };
      db.insert(sources).values(row).onConflictDoUpdate({ target: sources.key, set: row }).run();
    },
  };
}
