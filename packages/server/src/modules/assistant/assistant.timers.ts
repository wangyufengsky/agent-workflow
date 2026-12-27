import { randomUUID } from 'node:crypto';
import {
  AppError,
  ErrorCode,
  SessionScheduleKind as Kind,
  ServerEventType,
  type SessionScheduleDTO,
  type SessionScheduleInput,
  type SessionSchedulePatch,
  type SessionWaitInput,
  SessionScheduleStatus as Status,
  SessionWaitStatus as Wait,
} from '@aw/shared';
import { eq } from 'drizzle-orm';
import type { Clock } from '../../core/clock.ts';
import type { Db } from '../../core/db/database.ts';
import type { UnitOfWork } from '../../core/db/unit-of-work.ts';
import type { Logger } from '../../core/logger.ts';
import { createScheduleTimer, type ScheduleTimer } from '../schedules/index.ts';
import type { ConditionWaits } from './assistant.condition-waits.ts';
import { nextSessionRun, waitWakeAt } from './assistant.timer-time.ts';
import { SessionTimerRepo, type WaitTarget } from './assistant.timers.repo.ts';
import { assistantSessionSchedules as schedules, assistantWaits as waits } from './assistant.timers.table.ts';

type Deps = { clock: Clock; db: Db; unit: UnitOfWork; timeZone: string; log: Logger };
export type InternalMessageMeta = { kind: 'wait' | 'schedule' | 'peer'; sourceId?: string };
type Deliver = (id: string, text: string, meta?: InternalMessageMeta) => void;

export class AssistantTimers {
  readonly timer: ScheduleTimer;
  private readonly deps: Deps;
  private readonly repo: SessionTimerRepo;
  private readonly deliver: Deliver;
  readonly conditions: ConditionWaits;

  constructor(deps: Deps, deliver: Deliver, conditions: ConditionWaits) {
    this.conditions = conditions;
    this.deps = deps;
    this.deliver = deliver;
    this.repo = new SessionTimerRepo(deps.db);
    this.timer = createScheduleTimer({
      clock: deps.clock,
      log: deps.log,
      nextDue: () => this.repo.nextDue(),
      runDue: async () => this.runDue(),
    });
  }

  private notify(conversationId: string) {
    this.deps.unit.publish({ type: ServerEventType.SessionTimersUpdated, data: { conversationId } });
  }

  changed(id: string) {
    this.deps.unit.afterCommit(this.timer.rearm);
    this.notify(id);
  }

  private runDue() {
    const { unit, clock } = this.deps;
    const now = clock.now();
    // 同一时刻到期的条目先一起入队。提交后第一次唤醒就能看到完整批次。
    unit.transact(() => {
      this.conditions.expire(now);
      for (const wait of this.repo.fireWaits(now)) {
        this.deliver(wait.conversationId, `[Wait elapsed] ${wait.reason}. Resume your previous task.`, {
          kind: 'wait',
          sourceId: wait.id,
        });
        this.notify(wait.conversationId);
      }
      for (const schedule of this.repo.dueSchedules(now)) this.fire(schedule, now);
    });
  }

  private fire(item: SessionScheduleDTO, now: number) {
    const { id, conversationId, kind, spec, maxRuns, nextRunAt } = item;
    const runCount = item.runCount + 1;
    const done = kind === Kind.Once || (maxRuns !== null && runCount >= maxRuns);
    this.deps.db
      .update(schedules)
      .set({
        runCount,
        lastRunAt: now,
        updatedAt: now,
        status: done ? Status.Completed : Status.Active,
        nextRunAt: done ? null : nextSessionRun(kind, spec, now, this.deps.timeZone, nextRunAt ?? now),
      })
      .where(eq(schedules.id, id))
      .run();
    const text = `[Scheduled task: ${item.title} (id=${id})]\n${item.prompt}\n(If the goal is achieved, use app_call for session_schedule_manage with action="complete" to end this schedule.)`;
    this.deliver(conversationId, text, { kind: 'schedule', sourceId: id });
    this.notify(conversationId);
  }

  private ensureActive(id: string) {
    if (this.repo.conversation(id).archived)
      throw new AppError(ErrorCode.ValidationFailed, 'Restore the conversation before scheduling a wake-up');
  }

  list(id?: string) {
    if (id) this.repo.conversation(id);
    const conditions = this.conditions.list(id);
    return { ...this.repo.list(id), ...(conditions.length > 0 && { conditions }) };
  }

  wait(conversationId: string, input: SessionWaitInput) {
    this.ensureActive(conversationId);
    const { clock, db, unit } = this.deps;
    const now = clock.now(),
      wakeAt = waitWakeAt(input, now),
      waitId = randomUUID();
    unit.transact(() => {
      this.repo.cancel(now, { conversationId });
      db.insert(waits)
        .values({ id: waitId, conversationId, wakeAt, reason: input.reason, status: Wait.Pending, createdAt: now })
        .run();
      this.changed(conversationId);
    });
    return {
      waitId,
      wakeAt,
      instruction: 'End this turn now to release the model slot. The app will wake you automatically.',
    };
  }

  cancel(target: WaitTarget) {
    const row = this.repo.cancel(this.deps.clock.now(), target);
    if (row) this.changed(row.conversationId);
    return !!row;
  }

  archive(id: string) {
    const now = this.deps.clock.now();
    this.repo.cancel(now, { conversationId: id });
    this.repo.pauseAll(id, now);
    this.conditions.refresh(id);
    this.changed(id);
  }

  create(conversationId: string, input: SessionScheduleInput) {
    this.ensureActive(conversationId);
    const { clock, db, timeZone } = this.deps;
    const now = clock.now();
    const nextRunAt = nextSessionRun(input.kind, input.spec, now, timeZone);
    const row = db
      .insert(schedules)
      .values({
        ...input,
        id: randomUUID(),
        conversationId,
        status: Status.Active,
        nextRunAt,
        createdAt: now,
        updatedAt: now,
      })
      .returning()
      .get();
    this.changed(conversationId);
    return row;
  }

  update(id: string, patch: SessionSchedulePatch | { status: typeof Status.Completed }, conversationId?: string) {
    const old = this.repo.schedule(id, conversationId);
    const row: SessionScheduleDTO = Object.assign({}, old, patch);
    if (old.status === Status.Completed && row.status !== Status.Completed)
      throw new AppError(ErrorCode.ValidationFailed, 'A completed schedule cannot be resumed');
    const { db, clock, timeZone } = this.deps;
    const now = clock.now();
    if (row.maxRuns !== null && row.runCount >= row.maxRuns) row.status = Status.Completed;
    if (row.status === Status.Active) this.ensureActive(row.conversationId);
    if (
      row.kind !== old.kind ||
      row.spec !== old.spec ||
      (row.status === Status.Active && old.status === Status.Paused)
    )
      row.nextRunAt = nextSessionRun(row.kind, row.spec, now, timeZone);
    if (row.status !== Status.Active) row.nextRunAt = null;
    const saved = db
      .update(schedules)
      .set({ ...patch, status: row.status, nextRunAt: row.nextRunAt, updatedAt: now })
      .where(eq(schedules.id, id))
      .returning()
      .get();
    this.changed(row.conversationId);
    return saved;
  }

  remove(id: string, conversationId?: string) {
    const row = this.repo.schedule(id, conversationId);
    this.deps.db.delete(schedules).where(eq(schedules.id, id)).run();
    this.changed(row.conversationId);
  }
}
