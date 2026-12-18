import { AppError, ErrorCode, SessionScheduleStatus as Status, SessionWaitStatus as Wait } from '@aw/shared';
import { and, asc, desc, eq, lte, min } from 'drizzle-orm';
import type { Db } from '../../core/db/database.ts';
import { assistantConversationsTable as chats } from './assistant.table.ts';
import { assistantSessionSchedules as schedules, assistantWaits as waits } from './assistant.timers.table.ts';

export type WaitTarget =
  | { conversationId: string; waitId?: string | undefined }
  | { waitId: string; conversationId?: never };

const pending = eq(waits.status, Wait.Pending);
const active = eq(schedules.status, Status.Active);

export class SessionTimerRepo {
  private readonly db: Db;
  constructor(db: Db) {
    this.db = db;
  }

  conversation(id: string) {
    const row = this.db.select({ archived: chats.archived }).from(chats).where(eq(chats.id, id)).get();
    if (!row) throw new AppError(ErrorCode.AssistantConversationNotFound, 'Conversation not found');
    return row;
  }

  list(conversationId?: string) {
    return {
      waits: this.db
        .select()
        .from(waits)
        .where(and(pending, conversationId ? eq(waits.conversationId, conversationId) : undefined))
        .orderBy(asc(waits.wakeAt))
        .all(),
      schedules: this.db
        .select()
        .from(schedules)
        .where(conversationId ? eq(schedules.conversationId, conversationId) : undefined)
        .orderBy(desc(schedules.createdAt), asc(schedules.id))
        .all(),
    };
  }

  nextDue() {
    const wake = this.db
      .select({ at: min(waits.wakeAt) })
      .from(waits)
      .where(pending)
      .get()?.at;
    const run = this.db
      .select({ at: min(schedules.nextRunAt) })
      .from(schedules)
      .where(active)
      .get()?.at;
    if (wake == null) return run ?? undefined;
    return run == null ? wake : Math.min(wake, run);
  }

  fireWaits(now: number) {
    return this.db
      .update(waits)
      .set({ status: Wait.Fired, settledAt: now })
      .where(and(pending, lte(waits.wakeAt, now)))
      .returning()
      .all();
  }

  dueSchedules(now: number) {
    return this.db
      .select()
      .from(schedules)
      .where(and(active, lte(schedules.nextRunAt, now)))
      .orderBy(asc(schedules.nextRunAt))
      .all();
  }

  cancel(now: number, { conversationId, waitId }: WaitTarget) {
    return this.db
      .update(waits)
      .set({ status: Wait.Cancelled, settledAt: now })
      .where(
        and(
          pending,
          conversationId ? eq(waits.conversationId, conversationId) : undefined,
          waitId ? eq(waits.id, waitId) : undefined,
        ),
      )
      .returning()
      .get();
  }

  schedule(id: string, conversationId?: string) {
    const row = this.db
      .select()
      .from(schedules)
      .where(and(eq(schedules.id, id), conversationId ? eq(schedules.conversationId, conversationId) : undefined))
      .get();
    if (!row) throw new AppError(ErrorCode.NotFound, 'Session schedule not found');
    return row;
  }

  pauseAll(conversationId: string, now: number) {
    this.db
      .update(schedules)
      .set({ status: Status.Paused, nextRunAt: null, updatedAt: now })
      .where(and(eq(schedules.conversationId, conversationId), active))
      .run();
  }
}
