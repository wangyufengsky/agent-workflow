import type { SummaryAudit, SummaryManagement } from '@aw/shared';

import { and, desc, eq, lt } from 'drizzle-orm';
import type { Clock } from '../../core/clock.ts';
import type { Db } from '../../core/db/database.ts';
import { contextSummaryEvents as events } from './context-summaries.table.ts';
export type Owner = { sessionId: string; conversationId: string };
type Audit = Pick<SummaryAudit, 'status' | 'model'> & Partial<SummaryAudit>;
export function createSummaryStore(db: Db, clock: Clock, current: (owner: Owner) => boolean) {
  function record(owner: Owner, input: Audit) {
    if (!current(owner)) return;
    const event: SummaryAudit = {
      at: clock.now(),
      reason: null,
      first: null,
      last: null,
      elapsedMs: null,
      before: null,
      after: null,
      inputTokens: null,
      outputTokens: null,
      cost: null,
      ...input,
    };
    db.insert(events)
      .values({ ...owner, event })
      .run();
    const oldest = db
      .select({ id: events.id })
      .from(events)
      .where(eq(events.conversationId, owner.conversationId))
      .orderBy(desc(events.id))
      .offset(63)
      .limit(1)
      .get();
    if (oldest)
      db.delete(events)
        .where(and(eq(events.conversationId, owner.conversationId), lt(events.id, oldest.id)))
        .run();
  }
  function status(
    owner: Owner,
    enabled: boolean,
    preference: string | null,
    applied: boolean,
    model: string | null,
    offline: boolean,
  ): SummaryManagement {
    return {
      events: db
        .select({ event: events.event })
        .from(events)
        .where(eq(events.conversationId, owner.conversationId))
        .orderBy(desc(events.id))
        .limit(32)
        .all()
        .map(({ event }) => (offline ? { ...event, cost: null } : event)),
      enabled,
      preference,
      model,
      applied,
    };
  }
  return { record, status };
}
