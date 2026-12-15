import { randomUUID } from 'node:crypto';
import {
  RuleAction as A,
  AppError,
  SessionRuleEvent as E,
  ErrorCode,
  RuleRunEvent as F,
  DispatchKind as K,
  SessionRuleStatus as R,
  type RuleCommand,
  ruleRunMachine,
  RuleRunStatus as S,
  sessionRuleMachine,
  ScheduleRunTrigger as T,
  transition,
} from '@aw/shared';
import { and, asc, eq, isNotNull, lte, ne } from 'drizzle-orm';
import { intentConflict } from './assistant.dispatch.ts';
import { dueCheck, nextCheck, planCheck, until } from './assistant.rule-times.ts';
import { createRuleViews, type Rule, type Run } from './assistant.rule-views.ts';
import {
  sessionRuleCommands as commands,
  sessionRules as rules,
  sessionRuleRuns as runs,
} from './assistant.rules.table.ts';
import type { AssistantService, AssistantServiceDeps } from './assistant.service.ts';
import { digest, sessionDenied } from './assistant.session-access.ts';
import type { SessionExchange } from './assistant.sessions.ts';

export const expired = (rule: Rule, now: number) => rule.spec.endAt !== undefined && rule.spec.endAt <= now;
export const exhausted = (rule: Rule) => rule.spec.maxRuns !== undefined && rule.used >= rule.spec.maxRuns;
const conflict = () => new AppError(ErrorCode.AssistantRuleConflict, 'The rule or run is no longer current');

export function createRulePlanner(
  deps: Pick<AssistantServiceDeps, 'db' | 'clock' | 'unit' | 'timeZone' | 'log' | 'settings'>,
  assistant: AssistantService,
  exchange: SessionExchange,
) {
  const { db, clock, unit, log } = deps;
  let timeZone = deps.timeZone;
  const queue = assistant.automation;
  const view = createRuleViews(deps);
  let refresh = () => {};
  const changed = (ownerId: string) =>
    unit.afterCommit(() => {
      refresh();
      assistant.publish(ownerId);
    });
  function scope(id: string) {
    const owner = exchange.access.conversation(id);
    const scopeHash = owner.projectId
      ? exchange.access.ownerHash(id, owner.projectId)
      : digest([id, owner.workspaceId]);
    return { projectId: owner.projectId, scopeHash };
  }
  function authorize(row: Rule) {
    if (row.scopeHash !== scope(row.ownerId).scopeHash) throw sessionDenied();
  }
  function patch(row: Rule, values: Partial<Rule>) {
    const next = db
      .update(rules)
      .set({ ...values, updatedAt: clock.now() })
      .where(and(eq(rules.id, row.id), eq(rules.revision, row.revision)))
      .returning()
      .get();
    if (!next) throw conflict();
    changed(row.ownerId);
    return next;
  }
  function move(run: Run, event: F, values: Partial<Run> = {}) {
    const status = transition(ruleRunMachine, run.status, event, values.status);
    const next = db
      .update(runs)
      .set({ ...values, status, finishedAt: status === S.Running ? null : clock.now() })
      .where(and(eq(runs.id, run.id), eq(runs.status, run.status)))
      .returning()
      .get();
    if (!next) throw conflict();
    return next;
  }
  function cancelPending(row: Rule, problem: string, expire = false) {
    const open = view.open(row.id);
    if (!open || open.status !== S.Pending) return;
    queue.cancel(row.ownerId, K.Schedule, open.id);
    move(open, expire ? F.Expire : F.Cancel, { problem });
    unit.afterCommit(() => assistant.withdrawAutomatic(row.ownerId, open.id));
  }
  function halt(row: Rule, event: typeof E.Pause | typeof E.Finish | typeof E.Remove, problem: string | null) {
    cancelPending(row, problem ?? event, problem === 'expired');
    return patch(row, {
      status: transition(sessionRuleMachine, row.status, event),
      revision: row.revision + 1,
      problem,
      wakeAt: null,
      nextRunAt: null,
    });
  }
  function record(row: Rule, dueAt: number, missed: number, trigger: T, status: S = S.Pending) {
    const id = randomUUID();
    db.insert(runs)
      .values({
        id,
        ruleId: row.id,
        revision: row.revision,
        spec: row.spec,
        dueAt,
        missed,
        status,
        trigger,
        finishedAt: status === S.Pending ? null : clock.now(),
        problem: status === S.Skipped ? 'overlap' : status === S.Expired ? 'expired' : null,
      })
      .run();
    if (
      status === S.Pending &&
      !queue.enqueue({ conversationId: row.ownerId, kind: K.Schedule, subjectId: id, eventKey: 'check:' + id })
    )
      throw conflict();
    changed(row.ownerId);
  }
  function tickOne(row: Rule, now: number) {
    const pending = view.open(row.id);
    if (expired(row, now)) {
      if (!pending) record(row, row.nextRunAt ?? row.spec.endAt ?? now, 0, T.CatchUp, S.Expired);
      halt(row, E.Finish, 'expired');
      return;
    }
    const first = row.nextRunAt;
    if (first === null || exhausted(row)) {
      halt(row, E.Finish, 'limit');
      return;
    }
    const { dueAt, missed, next } = dueCheck(row.spec.frequency, first, now, timeZone);
    const trigger = missed || now - dueAt >= 60_000 ? T.CatchUp : T.OnTime;
    patch(row, until(row.spec, next));
    if (pending?.status === S.Pending && pending.trigger !== T.Manual && pending.revision === row.revision) {
      db.update(runs)
        .set({ dueAt, missed: pending.missed + missed + 1, trigger: T.CatchUp })
        .where(eq(runs.id, pending.id))
        .run();
    } else record(row, dueAt, missed, trigger, pending ? S.Skipped : S.Pending);
  }
  function tick(now: number) {
    const batch = db.select().from(rules).where(lte(rules.wakeAt, now)).orderBy(asc(rules.wakeAt)).limit(100).all();
    for (const row of batch) {
      try {
        unit.transact(() => tickOne(row, now));
      } catch {
        log.warn({ ruleId: row.id }, 'conversation rule could not be scheduled');
        unit.transact(() => {
          const current = view.find(row.id);
          if (current?.status === R.Active) halt(current, E.Pause, 'schedule_error');
        });
      }
    }
  }
  function change(input: RuleCommand) {
    const now = clock.now();
    const { id: ownerId, action, ruleId, revision, spec, runId } = input;
    if (action === A.Create && spec) {
      const id = randomUUID();
      db.insert(rules)
        .values({
          id,
          ownerId,
          ...scope(ownerId),
          ...planCheck(spec, now, timeZone),
          revision: 1,
          status: R.Active,
          used: 0,
          createdAt: now,
          updatedAt: now,
        })
        .run();
      changed(ownerId);
      return id;
    }
    if (!ruleId) throw conflict();
    const row = view.own(ownerId, ruleId);
    if (row.revision !== revision || row.status === R.Deleted) throw conflict();
    if (action === A.Delete) halt(row, E.Remove, 'deleted');
    else if (action === A.Stop) {
      const run = view.open(ruleId);
      if (!run || run.id !== runId) throw conflict();
      if (run.status === S.Pending) {
        cancelPending(row, 'cancelled');
        if (row.spec.frequency.kind === 'once' && row.status === R.Active) halt(row, E.Pause, 'cancelled');
      } else unit.afterCommit(() => assistant.withdrawAutomatic(ownerId, run.id));
      changed(ownerId);
    } else if (action === A.Pause && row.status === R.Active) halt(row, E.Pause, 'paused');
    else {
      authorize(row);
      if (action === A.Run && row.status !== R.Ended) {
        if (expired(row, now) || view.open(ruleId) || assistant.automationState(ownerId).paused) throw conflict();
        record(row, now, 0, T.Manual);
      } else if (action === A.Resume && row.status === R.Paused) {
        patch(row, {
          ...planCheck(row.spec, now, timeZone, row.used),
          status: transition(sessionRuleMachine, row.status, E.Resume),
          revision: revision + 1,
          problem: null,
        });
      } else if (action === A.Edit && spec && row.status !== R.Ended) {
        const plan = planCheck(spec, now, timeZone);
        if (digest(plan.spec) === digest(row.spec)) return row.id;
        cancelPending(row, 'edited');
        patch(row, {
          ...plan,
          ...(row.status === R.Paused && { nextRunAt: null, wakeAt: null }),
          revision: revision + 1,
          used: 0,
          problem: null,
        });
      } else throw conflict();
    }
    return ruleId;
  }
  function execute(input: RuleCommand) {
    return unit.transact(() => {
      const { id: ownerId, clientKey } = input;
      const intentHash = digest(input);
      const replay = db
        .select()
        .from(commands)
        .where(and(eq(commands.ownerId, ownerId), eq(commands.clientKey, clientKey)))
        .get();
      if (replay) {
        if (replay.intentHash !== intentHash) throw intentConflict();
        return view.item(ownerId, replay.ruleId);
      }
      const ruleId = change(input);
      db.insert(commands).values({ ownerId, clientKey, ruleId, intentHash }).run();
      return view.item(ownerId, ruleId);
    });
  }
  function pauseOwner(id: string, problem: string) {
    for (const row of db
      .select()
      .from(rules)
      .where(and(eq(rules.ownerId, id), eq(rules.status, R.Active)))
      .all())
      halt(row, E.Pause, problem);
    for (const row of db
      .select()
      .from(rules)
      .where(and(eq(rules.ownerId, id), eq(rules.status, R.Paused)))
      .all())
      cancelPending(row, problem);
  }
  function recover(zone = timeZone) {
    timeZone = zone;
    const now = clock.now();
    for (const row of db
      .select()
      .from(rules)
      .where(and(eq(rules.status, R.Active), ne(rules.zone, timeZone)))
      .all()) {
      const { frequency } = row.spec;
      if (frequency.kind === 'daily' || frequency.kind === 'weekly') {
        cancelPending(row, 'zone_changed');
        patch(row, { ...until(row.spec, nextCheck(frequency, now, timeZone)), zone: timeZone });
      } else patch(row, { zone: timeZone });
    }
  }
  return {
    view,
    patch,
    move,
    halt,
    authorize,
    execute,
    tick,
    pauseOwner,
    recover,
    changed,
    refreshZone(zone: string) {
      if (timeZone !== zone) unit.transact(() => recover(zone));
    },
    nextDue: () =>
      db.select({ at: rules.wakeAt }).from(rules).where(isNotNull(rules.wakeAt)).orderBy(asc(rules.wakeAt)).get()?.at ??
      null,
    onDeadlineChange(listener: () => void) {
      refresh = listener;
    },
  };
}
export type RulePlanner = ReturnType<typeof createRulePlanner>;
