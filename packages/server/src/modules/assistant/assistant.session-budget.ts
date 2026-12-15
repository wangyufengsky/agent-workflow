import { SESSION_MAX_AUTOMATIC_TURNS } from '@aw/shared';
import { inArray, sql } from 'drizzle-orm';
import type { Db } from '../../core/db/database.ts';
import { sessionExtensions as extensions, sessionRootTurns as rootTurns } from './assistant.sessions.table.ts';

export function sessionTurnCounts(db: Db, rootIds: string[]) {
  const used = db
    .select({ id: rootTurns.rootId, total: sql<number>`count(*)` })
    .from(rootTurns)
    .where(inArray(rootTurns.rootId, rootIds))
    .groupBy(rootTurns.rootId)
    .all();
  const extra = db
    .select({ id: extensions.rootId, total: sql<number>`count(*)` })
    .from(extensions)
    .where(inArray(extensions.rootId, rootIds))
    .groupBy(extensions.rootId)
    .all();
  const usedBy = new Map(used.map((r) => [r.id, r.total]));
  const extraBy = new Map(extra.map((r) => [r.id, r.total]));
  return (id: string) => ({
    autoTurns: usedBy.get(id) ?? 0,
    turnLimit: SESSION_MAX_AUTOMATIC_TURNS + (extraBy.get(id) ?? 0),
  });
}
