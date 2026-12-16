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
import { and, asc, desc, eq, isNotNull, isNull, lte, ne, sql } from 'drizzle-orm';
import { intentConflict } from './assistant.dispatch.ts';
import {
  corruptedRule,
  runIssue,
  type StoredRule,
  type StoredRun,
  validRule,
  validRun,
} from './assistant.rule-state.ts';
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
  function scope(id: string, check?: import('@aw/shared').CheckTarget) {
    const owner = exchange.access.conversation(id);
    const scopeHash = owner.projectId
      ? exchange.access.ownerHash(id, owner.projectId)
      : digest([id, owner.workspaceId]);
    return { projectId: owner.projectId, scopeHash: check ? digest([scopeHash, check]) : scopeHash };
  }
  function authorize(row: StoredRule) {
    if (row.scopeHash !== scope(row.ownerId, validRule(row) ? row.spec.check : undefined).scopeHash)
      throw sessionDenied();
  }
  function patch(row: StoredRule, values: Partial<Rule>) {
    const next = db
      .update(rules)
      .set({ ...values, updatedAt: clock.now() })
      .where(and(eq(rules.id, row.id), eq(rules.revision, row.revision)))
      .returning()
      .get();
    if (!next) throw conflict();
    if (!validRule(next)) throw corruptedRule();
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
    if (!validRun(next)) throw corruptedRule();
    return next;
  }
  function isolate(row: StoredRule, open: StoredRun | undefined = view.rawOpen(row.id)) {
    const issue = 'issue' in row.spec ? row.spec.issue : open && runIssue(open);
    if (!issue) return;
    const problem = 'invalid_' + issue.field + '_' + issue.reason;
    if (open && open.finishedAt === null) {
      queue.cancel(row.ownerId, K.Schedule, open.id);
      db.update(runs)
        .set({ status: transition(ruleRunMachine, open.status, F.Fail), finishedAt: clock.now(), problem })
        .where(and(eq(runs.id, open.id), isNull(runs.finishedAt)))
        .run();
      unit.afterCommit(() => assistant.withdrawAutomatic(row.ownerId, open.id));
    }
    if (row.status === R.Active && (!validRule(row) || open?.revision === row.revision)) {
      db.update(rules)
        .set({
          status: transition(sessionRuleMachine, row.status, E.Pause),
          revision: row.revision + 1,
          wakeAt: null,
          nextRunAt: null,
          problem,
          updatedAt: clock.now(),
        })
        .where(and(eq(rules.id, row.id), eq(rules.revision, row.revision)))
        .run();
    } else if (validRule(row) && open && open.revision !== row.revision) release(row.id);
    log.warn({ ruleId: row.id, ...issue }, 'invalid session rule data');
    changed(row.ownerId);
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
  // 手动试跑也能多次重试。暂停会推进修订，只有同规则向前追溯到实际到期的一次，才可结算该时刻。
  function scheduledOrigin(run: Run) {
    if (!run.retryOf) return run.trigger !== T.Manual;
    const origin = db.get<{ trigger: T }>(sql`
    WITH RECURSIVE chain(ordinal, retry_of, run_trigger) AS (
      SELECT ordinal, retry_of, run_trigger FROM ${runs} WHERE id=${run.id}
      UNION ALL
      SELECT earlier.ordinal, earlier.retry_of, earlier.run_trigger
      FROM ${runs} AS earlier JOIN chain ON earlier.id=chain.retry_of
      WHERE earlier.rule_id=${run.ruleId} AND earlier.ordinal<chain.ordinal
    ) SELECT run_trigger AS "trigger" FROM chain WHERE retry_of IS NULL
   `);
    return origin?.trigger === T.OnTime || origin?.trigger === T.CatchUp;
  }
  function record(row: Rule, dueAt: number, missed: number, trigger: T, status: S = S.Pending, retryOf?: string) {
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
        retryOf: retryOf ?? null,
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
      if (!pending || pending.revision !== row.revision || pending.trigger === T.Manual)
        record(row, row.nextRunAt ?? row.spec.endAt ?? now, 0, T.CatchUp, S.Expired);
      halt(row, E.Finish, 'expired');
      return;
    }
    const first = row.nextRunAt;
    if (first === null || exhausted(row)) {
      halt(row, E.Finish, 'limit');
      return;
    }
    if (pending && row.spec.frequency.kind === 'once') {
      // 保留唯一时刻，只有截止需要定时唤醒。占用释放或重新启动时再检查。
      patch(row, { wakeAt: row.spec.endAt ?? null });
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
        unit.transact(() => (validRule(row) ? tickOne(row, now) : isolate(row)));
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
          ...scope(ownerId, spec.check),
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
    const row = view.raw(ruleId);
    if (!row || row.ownerId !== ownerId) throw sessionDenied();
    if (row.revision !== revision || row.status === R.Deleted) throw conflict();
    if (!validRule(row)) {
      if ((action !== A.Edit && action !== A.Delete) || row.status === R.Ended) throw corruptedRule();
      if (row.status === R.Active) isolate(row);
      if (action === A.Delete) {
        db.update(rules)
          .set({
            status: transition(sessionRuleMachine, R.Paused, E.Remove),
            revision: row.revision + 1,
            problem: 'deleted',
            wakeAt: null,
            nextRunAt: null,
            updatedAt: now,
          })
          .where(eq(rules.id, row.id))
          .run();
      } else if (spec) {
        // 由用户重新指定检查范围，修复后仍保持暂停，不能凭已损坏的定义复用旧授权。
        const plan = planCheck(spec, now, timeZone);
        const current = view.raw(ruleId);
        if (!current || current.status !== R.Paused) throw conflict();
        patch(current, {
          ...scope(ownerId, spec.check),
          ...plan,
          wakeAt: null,
          nextRunAt: null,
          problem: null,
          used: 0,
          revision: current.revision + 1,
        });
      } else throw conflict();
      changed(ownerId);
      return ruleId;
    }
    if (action === A.Delete) halt(row, E.Remove, 'deleted');
    else if (action === A.Stop) {
      const run = view.open(ruleId);
      if (!run || run.id !== runId) throw conflict();
      if (run.status === S.Pending) {
        cancelPending(row, 'cancelled');
        if (row.spec.frequency.kind === 'once' && row.status === R.Active && run.trigger !== T.Manual)
          halt(row, E.Pause, 'cancelled');
        else release(row.id);
      } else unit.afterCommit(() => assistant.withdrawAutomatic(ownerId, run.id));
      changed(ownerId);
    } else if (action === A.Pause && row.status === R.Active) halt(row, E.Pause, 'paused');
    else {
      authorize(row);
      if (action === A.Run && row.status !== R.Ended) {
        if (expired(row, now) || view.open(ruleId) || assistant.automationState(ownerId).paused) throw conflict();
        const latest = db.select().from(runs).where(eq(runs.ruleId, ruleId)).orderBy(desc(runs.ordinal)).get();
        const retry =
          latest &&
          validRun(latest) &&
          [S.Failed, S.Blocked, S.Interrupted].some((s) => s === latest.status) &&
          digest(latest.spec) === digest(row.spec)
            ? latest
            : undefined;
        if (runId && runId !== retry?.id) throw conflict();
        const failedOnce =
          row.status === R.Paused && row.spec.frequency.kind === 'once' && !!retry && scheduledOrigin(retry);
        if (
          row.status === R.Active &&
          row.spec.frequency.kind === 'once' &&
          row.nextRunAt !== null &&
          row.nextRunAt <= now
        )
          throw conflict();
        record(row, now, 0, T.Manual, S.Pending, runId ?? (failedOnce ? retry?.id : undefined));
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
          ...scope(ownerId, spec.check),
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
      if (input.expectedZone !== undefined && input.expectedZone !== timeZone) throw conflict();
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
      if (validRule(row)) halt(row, E.Pause, problem);
      else isolate(row);
    for (const row of db
      .select()
      .from(rules)
      .where(and(eq(rules.ownerId, id), eq(rules.status, R.Paused)))
      .all())
      if (validRule(row)) cancelPending(row, problem);
      else if (view.rawOpen(row.id)) isolate(row);
  }
  function release(ruleId: string) {
    const row = view.find(ruleId);
    if (
      !row ||
      row.status !== R.Active ||
      row.spec.frequency.kind !== 'once' ||
      row.nextRunAt === null ||
      view.open(ruleId)
    )
      return;
    const now = clock.now();
    if (expired(row, now) || exhausted(row)) {
      halt(row, E.Finish, expired(row, now) ? 'expired' : 'limit');
      return;
    }
    try {
      authorize(row);
    } catch {
      halt(row, E.Pause, 'revoked');
      return;
    }
    if (row.nextRunAt <= now) tickOne(row, now);
    else if (row.wakeAt !== row.nextRunAt) patch(row, until(row.spec, row.nextRunAt));
  }
  function recover(zone = timeZone) {
    timeZone = zone;
    const now = clock.now();
    for (const open of db.select().from(runs).where(isNull(runs.finishedAt)).all()) {
      if (validRun(open)) continue;
      const row = view.raw(open.ruleId);
      if (row) isolate(row, open);
    }
    // 兼容旧版本已误记 skipped 的一次性计划。保留旧审计，只给尚未真正执行的一次触发重新定时。
    for (const row of db.select().from(rules).where(eq(rules.status, R.Active)).all()) {
      if (!validRule(row)) {
        isolate(row);
        continue;
      }
      if ((row.nextRunAt !== null && row.wakeAt === row.nextRunAt) || view.open(row.id)) continue;
      if (row.nextRunAt !== null) {
        if (row.wakeAt !== row.nextRunAt) patch(row, until(row.spec, row.nextRunAt));
      } else if (row.spec.frequency.kind === 'once' && row.spec.frequency.at && row.used === 0 && !expired(row, now)) {
        const dueAt = Date.parse(row.spec.frequency.at);
        const previous = db
          .select({ id: runs.id })
          .from(runs)
          .where(
            and(
              eq(runs.ruleId, row.id),
              eq(runs.revision, row.revision),
              ne(runs.trigger, T.Manual),
              ne(runs.status, S.Skipped),
            ),
          )
          .get();
        if (!previous && Number.isSafeInteger(dueAt)) patch(row, until(row.spec, dueAt));
        else halt(row, E.Pause, 'schedule_error');
      } else if (row.wakeAt === null) {
        if (exhausted(row) || expired(row, now)) halt(row, E.Finish, expired(row, now) ? 'expired' : 'limit');
        else halt(row, E.Pause, 'schedule_error');
      }
    }
    for (const row of db
      .select()
      .from(rules)
      .where(and(eq(rules.status, R.Active), ne(rules.zone, timeZone)))
      .all()) {
      if (!validRule(row)) {
        isolate(row);
        continue;
      }
      const { frequency } = row.spec;
      if (frequency.kind === 'daily' || frequency.kind === 'weekly') {
        cancelPending(row, 'zone_changed');
        patch(row, { ...until(row.spec, nextCheck(frequency, now, timeZone)), zone: timeZone });
      } else patch(row, { zone: timeZone });
    }
  }
  return {
    view,
    scheduledOrigin,
    patch,
    move,
    halt,
    isolate,
    authorize,
    release,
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
