import { and, asc, desc, eq, getTableColumns, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { DbExecutor } from '../../core/db/database.ts';
import { type Edit, editSchema } from './assistant.edits.ts';
import {
  assistantChangesTable as changes,
  copiedInputs,
  assistantForksTable as forks,
  assistantRestoresTable as restores,
} from './assistant.history.table.ts';
import { assistantTurnsTable as turns } from './assistant.table.ts';

const strings = z.array(z.string());
const edits = z.array(editSchema);
export function createHistoryRepo(db: DbExecutor) {
  return {
    copied(id: string) {
      return db
        .select({ messageId: copiedInputs.messageId })
        .from(copiedInputs)
        .where(eq(copiedInputs.conversationId, id))
        .all()
        .map((r) => r.messageId);
    },
    recordCopies(conversationId: string, sessionId: string, ids: string[]) {
      for (let i = 0; i < ids.length; i += 100)
        db.insert(copiedInputs)
          .values(ids.slice(i, i + 100).map((messageId) => ({ conversationId, sessionId, messageId })))
          .run();
    },
    parent: (id: string) => db.select().from(forks).where(eq(forks.conversationId, id)).get(),
    fork: (row: typeof forks.$inferInsert) => db.insert(forks).values(row).run(),
    start: (turnId: number, sessionId: string, startSeq: number, baseline: string) =>
      db.insert(changes).values({ turnId, sessionId, startSeq, baseline, changes: '[]', conflicts: '[]' }).run(),
    save(turnId: number, files: Edit[], conflicts: Set<string>) {
      db.update(changes)
        .set({ changes: JSON.stringify(files), conflicts: JSON.stringify([...conflicts]) })
        .where(eq(changes.turnId, turnId))
        .run();
    },
    changes(turnId: number) {
      const row = db.select().from(changes).where(eq(changes.turnId, turnId)).get();
      if (!row) throw new Error('Missing development turn');
      return {
        files: edits.parse(JSON.parse(row.changes)),
        conflicts: strings.parse(JSON.parse(row.conflicts)),
        baseline: row.baseline,
      };
    },
    turns(id: string) {
      return db
        .select({
          turnId: changes.turnId,
          startSeq: changes.startSeq,
          sessionId: changes.sessionId,
          changed: sql<number>`(${changes.changes} <> '[]' OR ${changes.conflicts} <> '[]')`,
          status: turns.status,
          messageId: sql<string>`json_extract(${turns.messageIds}, '$[0]')`,
        })
        .from(changes)
        .innerJoin(turns, eq(turns.id, changes.turnId))
        .where(eq(turns.conversationId, id))
        .orderBy(asc(changes.turnId))
        .all()
        .map((t) => ({ ...t, changed: !!t.changed }));
    },
    range(id: string, first: number, last: number) {
      return db
        .select(getTableColumns(changes))
        .from(changes)
        .innerJoin(turns, eq(turns.id, changes.turnId))
        .where(and(eq(turns.conversationId, id), sql`${changes.turnId} BETWEEN ${first} AND ${last}`))
        .orderBy(asc(changes.turnId))
        .all()
        .map((row) => ({
          turnId: row.turnId,
          files: edits.parse(JSON.parse(row.changes)),
          conflicts: strings.parse(JSON.parse(row.conflicts)),
          baseline: row.baseline,
        }));
    },
    restores: (id: string) =>
      db.select().from(restores).where(eq(restores.conversationId, id)).orderBy(desc(restores.id)).all(),
    begin: (row: typeof restores.$inferInsert) => db.insert(restores).values(row).returning().get(),
    step: (id: number, path: string | null, direction: 'undo' | 'redo') =>
      db.update(restores).set({ pendingPath: path, direction }).where(eq(restores.id, id)).run(),
    forget: (id: number) => db.delete(restores).where(eq(restores.id, id)).run(),
    close: (id: string, now: number) =>
      db
        .update(restores)
        .set({ closedAt: now })
        .where(and(eq(restores.conversationId, id), isNull(restores.closedAt)))
        .run(),
  };
}
