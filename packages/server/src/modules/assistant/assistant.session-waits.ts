import { randomUUID } from 'node:crypto';
import {
  AppError,
  AssistantTurnEvent,
  DispatchStatus as D,
  SessionWaitEvent as E,
  ErrorCode,
  DispatchKind as K,
  SessionWaitMode as Mode,
  SessionRequestStatus as R,
  SESSION_MAX_WAIT_DEPTH,
  type SessionWaitDTO,
  type SessionWaitInput,
  sessionWaitMachine,
  transition,
  SessionWaitStatus as W,
} from '@aw/shared';
import { and, asc, desc, eq, inArray, isNotNull, isNull, lte, sql } from 'drizzle-orm';
import type { WorkInvocation } from './assistant.automatic.ts';
import { assistantDispatches as dispatches } from './assistant.dispatch.table.ts';
import { intentConflict } from './assistant.dispatch.ts';
import type { AssistantService, AssistantServiceDeps } from './assistant.service.ts';
import { digest, sessionDenied } from './assistant.session-access.ts';
import type { createSessionChecks } from './assistant.session-checks.ts';
import {
  sessionMembers as members,
  sessionRequests as requests,
  sessionWaits as waits,
} from './assistant.sessions.table.ts';
import type { WaitAction } from './assistant.task-wait.ts';

type Wait = typeof waits.$inferSelect;
type Request = typeof requests.$inferSelect;
const blocked = () =>
  new AppError(ErrorCode.AssistantWaitCycle, 'The wait would cause a cycle or exceed the depth limit');
const invalid = () => new AppError(ErrorCode.ValidationFailed, 'Invalid wait members or deadline');

export function createSessionWaits(
  deps: Pick<AssistantServiceDeps, 'db' | 'unit' | 'projects' | 'clock'>,
  assistant: AssistantService,
  checks: ReturnType<typeof createSessionChecks>,
  callbacks: {
    changed(id: string): void;
    refresh(): void;
    summaries(rows: Request[]): { id: string; goal?: string | undefined }[];
    abandon(row: Wait, problem: string): void;
  },
) {
  const { db, clock, unit } = deps;
  const queue = assistant.automation;
  const open = isNull(waits.endedAt);
  const owner = (id: string) => eq(waits.ownerId, id);
  const current = (id: string) =>
    db
      .select()
      .from(waits)
      .where(and(owner(id), open))
      .get();
  const last = (id: string) =>
    db
      .select()
      .from(waits)
      .where(and(owner(id), isNotNull(waits.endedAt)))
      .orderBy(desc(waits.endedAt), sql`rowid DESC`)
      .get();
  const byId = (id: string) => db.select().from(waits).where(eq(waits.id, id)).get();
  const forRequest = (id: string) =>
    db
      .select({ wait: waits })
      .from(members)
      .innerJoin(waits, eq(members.waitId, waits.id))
      .where(eq(members.requestId, id))
      .orderBy(desc(waits.createdAt))
      .all()
      .map((r) => r.wait);
  const items = (id: string) =>
    db
      .select({ request: requests })
      .from(members)
      .innerJoin(requests, eq(requests.id, members.requestId))
      .where(eq(members.waitId, id))
      .all()
      .map((r) => r.request);
  const relevant = (wait: Wait, row: Request) =>
    wait.settledIds?.includes(row.id) ??
    (row.finishedAt !== null &&
      row.finishedAt <= (wait.endedAt ?? Infinity) &&
      row.finishedAt <= (wait.deadlineAt ?? Infinity));
  function info(wait: Wait): SessionWaitDTO {
    const rows = items(wait.id);
    const task = checks.view(wait);
    return {
      ...(task && { task }),
      id: wait.id,
      ownerId: wait.ownerId,
      mode: wait.mode,
      status: wait.status,
      reason: wait.reason,
      resumeInstruction: wait.resumeInstruction,
      deadlineAt: wait.deadlineAt,
      createdAt: wait.createdAt,
      endedAt: wait.endedAt,
      problem: wait.problem,
      members: rows.map((row) => row.id),
      received: rows.filter((row) => relevant(wait, row) && row.status === R.Answered).length,
    };
  }
  function assemble(wait: Wait) {
    const rows = items(wait.id);
    const summaries = new Map(callbacks.summaries(rows).map((item) => [item.id, item]));
    return {
      wait: info(wait),
      ...(wait.mode === Mode.Time && { now: clock.now() }),
      ...(wait.mode === Mode.Time &&
        !wait.originId &&
        wait.sourceSeq && { userTask: checks.source(wait.ownerId, wait.sourceSeq), sourceSeq: wait.sourceSeq }),
      results: rows.map((row) =>
        relevant(wait, row)
          ? summaries.get(row.id)
          : { id: row.id, goal: summaries.get(row.id)?.goal, status: 'no_result_at_settlement' },
      ),
    };
  }
  function move(wait: Wait, event: E, problem: string | null = null) {
    const status = transition(sessionWaitMachine, wait.status, event);
    const endedAt = event === E.Activate ? null : clock.now();
    // 同一毫秒可以有多个提交，派发时不能用结束时间反推当时已收到的成员。
    const settledIds =
      endedAt === null
        ? null
        : items(wait.id)
            .filter((row) => relevant(wait, row))
            .map((row) => row.id);
    const saved = db
      .update(waits)
      .set({ status, endedAt, problem, settledIds })
      .where(and(eq(waits.id, wait.id), eq(waits.status, wait.status), open))
      .returning()
      .get();
    if (!saved) throw intentConflict();
    callbacks.changed(wait.ownerId);
    unit.afterCommit(callbacks.refresh);
    return saved;
  }
  function end(wait: Wait, event: E, notify: boolean, problem?: string) {
    const saved = move(wait, event, problem);
    if (notify)
      queue.enqueue({
        conversationId: wait.ownerId,
        generation: wait.generation,
        rootId: wait.rootId,
        kind: K.Resume,
        subjectId: wait.id,
        eventKey: 'resume:' + wait.id,
      });
    return saved;
  }
  function abandon(wait: Wait, event: typeof E.Cancel | typeof E.Continue, problem: string) {
    const saved = end(wait, event, false, problem);
    if (saved.originId) callbacks.abandon(saved, problem);
    return saved;
  }
  function evaluate(wait: Wait) {
    if (wait.status !== W.Waiting) return wait;
    const rows = items(wait.id);
    const arrived = rows.filter((row) => relevant(wait, row));
    if (wait.mode !== Mode.Time) {
      const received = arrived.filter((row) => row.status === R.Answered).length;
      if (wait.mode === Mode.Any ? received > 0 : received === rows.length) return end(wait, E.Satisfy, true);
      if (arrived.length === rows.length) return end(wait, E.Exhaust, true, received ? 'partial_answers' : 'no_answer');
    }
    if (wait.deadlineAt !== null && wait.deadlineAt <= clock.now()) {
      if (wait.workId) {
        try {
          checks.resume({ ...wait, status: W.Satisfied });
        } catch {
          return end(wait, E.Exhaust, false, 'check_unavailable');
        }
      }
      return end(wait, wait.mode === Mode.Time ? E.Satisfy : E.Expire, true);
    }
    return wait;
  }
  function checkGraph(id: string, rows: Request[]) {
    const edges = db
      .select({ from: waits.ownerId, to: requests.targetId })
      .from(members)
      .innerJoin(waits, eq(waits.id, members.waitId))
      .innerJoin(requests, eq(requests.id, members.requestId))
      .where(and(open, isNull(requests.finishedAt)))
      .all()
      .filter((edge) => edge.from !== id);
    edges.push(...rows.filter((row) => row.finishedAt === null).map((row) => ({ from: id, to: row.targetId })));
    const graph = Map.groupBy(edges, (edge) => edge.from);
    const depth = new Map<string, number>();
    function visit(node: string, ancestors: Set<string>): number {
      if (ancestors.has(node) || ancestors.size > SESSION_MAX_WAIT_DEPTH) throw blocked();
      const cached = depth.get(node);
      if (cached !== undefined) return cached;
      const next = new Set(ancestors).add(node);
      let length = 0;
      for (const edge of graph.get(node) ?? []) length = Math.max(length, 1 + visit(edge.to, next));
      if (length > SESSION_MAX_WAIT_DEPTH) throw blocked();
      depth.set(node, length);
      return length;
    }
    for (const node of graph.keys()) visit(node, new Set());
  }
  function origin(invocation?: WorkInvocation) {
    const row = invocation?.dispatch;
    return row?.kind === K.Resume
      ? (byId(row.subjectId)?.originId ?? null)
      : row?.kind === K.Incoming
        ? row.subjectId
        : null;
  }
  function register(input: SessionWaitInput & WaitAction, invocation?: WorkInvocation) {
    return unit.transact(() => {
      const { id: ownerId, clientKey, mode, reason, resumeInstruction, delaySeconds, at } = input;
      const intentHash = digest(input);
      const existing = db
        .select()
        .from(waits)
        .where(and(owner(ownerId), eq(waits.clientKey, clientKey)))
        .get();
      if (existing) {
        if (existing.intentHash !== intentHash) throw intentConflict();
        return info(existing);
      }
      const id = randomUUID();
      const now = clock.now();
      if (at && delaySeconds) throw invalid();
      const deadlineAt = at ? Date.parse(at) : delaySeconds ? now + 1000 * delaySeconds : null;
      if (deadlineAt !== null && (!Number.isSafeInteger(deadlineAt) || deadlineAt <= now)) throw invalid();
      const ids = input.members ?? [];
      if (mode === Mode.Time && ids.length)
        throw new AppError(ErrorCode.ValidationFailed, 'For mode time, omit members. Use onWake for a new timer.');
      if (mode === Mode.Time ? !deadlineAt : ids.length === 0) throw invalid();
      const rows = ids.length
        ? db
            .select()
            .from(requests)
            .where(and(eq(requests.ownerId, ownerId), inArray(requests.id, ids)))
            .all()
        : [];
      if (rows.length !== ids.length || rows.some((row) => row.status === R.Notified)) throw sessionDenied();
      const parentId = origin(invocation);
      if (
        (input.onWake || input.taskId || input.maxChecks || input.repeatAfterSeconds) &&
        (mode !== Mode.Time || !invocation?.sourceSeq || invocation.followUp || invocation.dispatch)
      )
        throw sessionDenied();
      const task =
        mode === Mode.Time && deadlineAt && invocation && !parentId
          ? checks.registration(ownerId, invocation, now, deadlineAt, input)
          : undefined;
      if (invocation?.dispatch && !task) {
        if (!parentId || rows.some((row) => row.parentId !== parentId)) throw sessionDenied();
        const parent = db.select().from(requests).where(eq(requests.id, parentId)).get();
        if (
          !parent ||
          parent.targetId !== ownerId ||
          parent.status !== R.Processing ||
          parent.rootId !== invocation.dispatch.rootId
        )
          throw sessionDenied();
      }
      const generation = queue.generation(ownerId);
      if (generation === undefined || assistant.get(ownerId).archived) throw sessionDenied();
      checkGraph(ownerId, rows);
      const old = current(ownerId);
      if (old) {
        if (invocation?.dispatch && old.originId !== parentId) throw sessionDenied();
        if (old.status === W.Proposed && old.turnId !== invocation?.turnId) throw intentConflict();
        if (old.originId && old.originId !== parentId) abandon(old, E.Cancel, 'replaced');
        else end(old, E.Cancel, false, 'replaced');
      }
      const created = db
        .insert(waits)
        .values({
          id,
          ownerId,
          clientKey,
          intentHash,
          reason,
          resumeInstruction,
          mode,
          rootId: invocation?.dispatch?.rootId ?? rows[0]?.rootId ?? id,
          originId: parentId,
          turnId: invocation?.turnId,
          sourceSeq: task?.sourceSeq ?? invocation?.sourceSeq,
          workId: task?.workId,
          generation,
          createdAt: now,
          status: W.Proposed,
          deadlineAt,
        })
        .returning()
        .get();
      if (!created) throw intentConflict();
      for (const requestId of ids) {
        db.insert(members).values({ requestId, waitId: id }).run();
        queue.cancel(ownerId, K.Result, requestId);
      }
      callbacks.changed(ownerId);
      return info(invocation ? created : evaluate(move(created, E.Activate)));
    });
  }
  function settleTurn(id: string, turnId: number, event: AssistantTurnEvent) {
    const wait = current(id);
    if (wait?.turnId !== turnId || wait.status !== W.Proposed) return;
    if (event !== AssistantTurnEvent.Idle) end(wait, E.Cancel, false, 'turn_interrupted');
    else evaluate(move(wait, E.Activate));
  }
  function cancel(id: string, problem: string) {
    const wait = current(id);
    if (wait) return end(wait, E.Cancel, false, problem);
    return;
  }
  return {
    current,
    last,
    info,
    byId,
    forRequest,
    assemble,
    register,
    origin,
    settleTurn,
    cancel,
    settle(requestId: string) {
      const all = forRequest(requestId);
      for (const wait of all) if (wait.status === W.Waiting) evaluate(wait);
      return all.length > 0;
    },
    interrupt(id: string) {
      // 到点与实际发送之间可能因暂停或占槽而排队。用户已接手时，原定复查也一并撤下。
      const queued = db
        .select({ id: waits.id })
        .from(waits)
        .innerJoin(dispatches, eq(dispatches.subjectId, waits.id))
        .where(
          and(
            owner(id),
            eq(waits.mode, Mode.Time),
            isNull(waits.originId),
            eq(dispatches.kind, K.Resume),
            eq(dispatches.conversationId, id),
            inArray(dispatches.status, [D.Pending, D.Claimed]),
          ),
        )
        .all();
      for (const pending of queued) {
        queue.cancel(id, K.Resume, pending.id);
        db.update(waits).set({ problem: 'user_message' }).where(eq(waits.id, pending.id)).run();
        unit.afterCommit(() => assistant.withdrawAutomatic(id, pending.id));
      }
      const wait = current(id);
      if (!wait || wait.status !== W.Waiting) return queued.at(-1)?.id;
      const saved = abandon(wait, E.Continue, 'user_message');
      return saved.id;
    },
    change(id: string, waitId: string, action: 'continue' | 'cancel') {
      return unit.transact(() => {
        const wait = current(id);
        if (wait?.id !== waitId || wait.status !== W.Waiting) throw intentConflict();
        return info(
          action === 'continue' ? end(wait, E.Continue, true, 'user_resume') : abandon(wait, E.Cancel, 'user_cancel'),
        );
      });
    },
    recover() {
      for (const wait of db.select().from(waits).where(eq(waits.status, W.Proposed)).all())
        end(wait, E.Cancel, false, 'backend_restart');
      // 旧版本只结束了等待。每份仍在处理的来信仅检查最后一次交接，不能用更早的取消覆盖新等待。
      const recent = db
        .select({ wait: waits })
        .from(waits)
        .innerJoin(requests, eq(requests.id, waits.originId))
        .where(eq(requests.status, R.Processing))
        .orderBy(desc(sql`${waits}.rowid`))
        .all();
      const seen = new Set<string>();
      for (const { wait } of recent) {
        if (!wait.originId || seen.has(wait.originId)) continue;
        seen.add(wait.originId);
        if (
          (wait.status === W.Cancelled || wait.status === W.Continued) &&
          (wait.problem === 'user_cancel' || wait.problem === 'user_message' || wait.problem === 'replaced')
        )
          callbacks.abandon(wait, wait.problem);
      }
    },
    nextDue: () =>
      db
        .select({ at: waits.deadlineAt })
        .from(waits)
        .where(and(eq(waits.status, W.Waiting), isNotNull(waits.deadlineAt)))
        .orderBy(asc(waits.deadlineAt))
        .get()?.at ?? null,
    tick(now: number) {
      unit.transact(() => {
        for (const row of db
          .select()
          .from(waits)
          .where(and(eq(waits.status, W.Waiting), lte(waits.deadlineAt, now)))
          .orderBy(asc(waits.deadlineAt))
          .limit(100)
          .all())
          evaluate(row);
      });
    },
  };
}
