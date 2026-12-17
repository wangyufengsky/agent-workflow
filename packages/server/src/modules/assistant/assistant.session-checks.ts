import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import {
  type CheckEvidence,
  type CheckTarget,
  checkEvidenceSchema,
  DispatchKind,
  type FollowUpView,
  type RuleSpec,
  type SessionRuleDTO,
  TaskStatus,
  TranscriptEntryKind,
  SessionWaitStatus as W,
} from '@aw/shared';
import { and, desc, eq, isNull } from 'drizzle-orm';
import { z } from 'zod';
import { readProbeJson, scopedRequest } from '../functional-tests/index.ts';
import type { TasksService } from '../tasks/index.ts';
import type { WorkInvocation } from './assistant.automatic.ts';
import type { AssistantService, AssistantServiceDeps } from './assistant.service.ts';
import { type createSessionAccess, digest, sessionDenied } from './assistant.session-access.ts';
import { sessionObservations as checks, sessionWaits as waits } from './assistant.sessions.table.ts';
import { assistantTurnsTable as turns } from './assistant.table.ts';
import {
  canRepeat,
  mayContinue,
  planTaskWait,
  reserved,
  type WaitAction,
  type WorkPlan,
  workPlanSchema,
} from './assistant.task-wait.ts';

type RecordRow = typeof checks.$inferSelect;
type Wait = typeof waits.$inferSelect;
type Deps = Pick<AssistantServiceDeps, 'clock' | 'db' | 'settings'> & { tasks: TasksService };
const buildSchema = z.object({
  id: z.union([z.string(), z.int()]),
  status: z.string(),
  conclusion: z.string().nullable().optional(),
});
const pending = new Set(['pending', 'running', 'waiting', 'queued', 'in_progress', 'requested']);
const failed = new Set(['failure', 'failed', 'cancelled', 'timed_out', 'aborted', 'error']);
const unconfirmed = () => sessionDenied();

// 外部检查地址只供已授权的读适配器使用，规则目录和模型上下文只提供类型与编号。
export function ruleTextForModel(text: string) {
  return text.replace(/https?:\/\/[^\s，。；！？、<>]+/giu, '[configured address]');
}
export function ruleForModel(spec: RuleSpec | null) {
  if (!spec) return null;
  const { title, instruction, frequency, changesOnly, stopWhen, maxRuns, endAt, check } = spec;
  return {
    title: ruleTextForModel(title),
    instruction: ruleTextForModel(instruction),
    frequency,
    changesOnly,
    ...(stopWhen && { stopWhen: ruleTextForModel(stopWhen) }),
    maxRuns,
    endAt,
    ...(check && { check: { kind: check.kind, id: check.id } }),
  };
}
export function ruleReceipt({ id, revision, spec, status, nextRunAt, used }: SessionRuleDTO) {
  return { ruleId: id, revision, spec: ruleForModel(spec), status, nextRunAt, used };
}
export function decodeEvidence(text: string | null) {
  if (!text) return;
  try {
    return checkEvidenceSchema.safeParse(JSON.parse(text)).data;
  } catch {
    return;
  }
}
export function createSessionChecks(
  deps: Deps,
  assistant: AssistantService,
  access: ReturnType<typeof createSessionAccess>,
) {
  const { db, clock, settings, tasks } = deps;
  const find = (turnId: number) => db.select().from(checks).where(eq(checks.turnId, turnId)).get();
  const latest = (root: number) =>
    db.select().from(checks).where(eq(checks.rootTurn, root)).orderBy(desc(checks.turnId)).get();
  const evidence = (turnId: number) => decodeEvidence(find(turnId)?.evidence ?? null);
  function source(owner: string, seq: number) {
    const item = assistant.transcript(owner, seq - 1).entries.find((e) => e.seq === seq);
    if (item?.kind !== TranscriptEntryKind.UserMessage) throw sessionDenied();
    return item.data.text;
  }
  // 不用模型复述的编号或权限重建工作。来源、授权、会话、项目可信状态变化时原链失效。
  function stamp(owner: string, seq: number, plan: WorkPlan) {
    const c = access.conversation(owner);
    return digest([
      owner,
      seq,
      source(owner, seq),
      plan,
      c.opencodeSessionId,
      c.automationGeneration,
      c.permissionMode,
      c.agentId,
      c.projectId,
      c.projectId && access.ownerHash(owner, c.projectId),
    ]);
  }
  function parse(row: RecordRow) {
    if (!row.plan || !row.sourceSeq) throw sessionDenied();
    try {
      return workPlanSchema.parse(JSON.parse(row.plan));
    } catch {
      throw sessionDenied();
    }
  }
  function history(rootTurn: number, plan: WorkPlan) {
    const costs = db
      .select({ cost: turns.reportedCostUsd })
      .from(checks)
      .innerJoin(turns, eq(checks.turnId, turns.id))
      .where(eq(checks.rootTurn, rootTurn))
      .all();
    return {
      used: costs.length - Number(plan.repeatAfterMs !== undefined),
      cost: costs.some((r) => r.cost === null) ? null : costs.reduce((n, r) => n + (r.cost ?? 0), 0),
    };
  }
  function validate(row: RecordRow, id: string) {
    const plan = parse(row);
    if (
      row.ownerId !== id ||
      !row.sourceSeq ||
      row.authority !== stamp(id, row.sourceSeq, plan) ||
      clock.now() >= plan.expiresAt
    )
      throw sessionDenied();
    return plan;
  }
  function view(wait: Wait): FollowUpView | undefined {
    const row = wait.workId ? latest(wait.workId) : undefined;
    if (!row || row.ownerId !== wait.ownerId) return;
    let plan: WorkPlan;
    try {
      plan = parse(row);
    } catch {
      return;
    }
    const { target, maxChecks, expiresAt, saveReceipt, costLimitUsd } = plan;
    const result: CheckEvidence = reserved(plan, row.turnId, row.rootTurn)
      ? { id: target.id, state: 'pending', checkedAt: row.checkedAt }
      : (decodeEvidence(row.evidence) ?? {
          id: target.id,
          state: 'blocked',
          checkedAt: row.checkedAt,
          problem: 'unconfirmed',
        });
    return {
      ...result,
      kind: target.kind,
      maxChecks,
      used: history(row.rootTurn, plan).used,
      expiresAt,
      saveReceipt,
      ...(!settings.get('network.offline') && costLimitUsd !== undefined && { costLimitUsd }),
      ...(row.file && { file: row.file }),
    };
  }
  function resume(wait: Wait, submittingTurn?: number) {
    if (
      !wait.workId ||
      !wait.turnId ||
      !wait.sourceSeq ||
      wait.originId ||
      wait.generation !== assistant.automation.generation(wait.ownerId) ||
      (wait.status !== W.Satisfied && wait.status !== W.Continued) ||
      wait.problem === 'user_message'
    )
      throw sessionDenied();
    const row = find(wait.turnId);
    if (!row || row.rootTurn !== wait.workId || row.sourceSeq !== wait.sourceSeq) throw sessionDenied();
    const plan = validate(row, wait.ownerId);
    // 普通任务到点先取证再发给模型。提交前仅允许这一轮自己刚登记的观察，不能重放旧等待。
    const last = latest(row.rootTurn);
    const observed =
      plan.repeatAfterMs !== undefined &&
      submittingTurn !== undefined &&
      last?.turnId === submittingTurn &&
      last.ownerId === wait.ownerId &&
      last.authority === row.authority &&
      last.sourceSeq === row.sourceSeq &&
      last.evidence !== null;
    if (!observed && last?.turnId !== row.turnId) throw sessionDenied();
    const previous = decodeEvidence(row.evidence);
    const { used, cost } = history(row.rootTurn, plan);
    if (
      (!reserved(plan, row.turnId, row.rootTurn) && (!previous || !mayContinue(plan, previous))) ||
      used - Number(observed) >= plan.maxChecks ||
      (plan.costLimitUsd !== undefined && (cost === null || cost >= plan.costLimitUsd))
    )
      throw sessionDenied();
    return { plan, row };
  }
  function registration(id: string, invocation: WorkInvocation, now: number, deadline: number, task: WaitAction) {
    const prev = invocation.dispatch;
    if (!invocation.followUp && !prev) {
      const { sourceSeq, turnId } = invocation;
      if (!sourceSeq) throw sessionDenied();
      const plan = planTaskWait(
        source(id, sourceSeq),
        task,
        now,
        deadline,
        access.conversation(id).projectId,
        (pid, key) => tasks.statusInProject(pid, key)?.id,
      );
      if (!plan) return;
      db.insert(checks)
        .values({
          ownerId: id,
          turnId,
          rootTurn: turnId,
          checkedAt: now,
          sourceSeq,
          plan: JSON.stringify(plan),
          authority: stamp(id, sourceSeq, plan),
        })
        .run();
      return { sourceSeq, workId: turnId };
    }
    const row = find(invocation.turnId);
    if (!row?.sourceSeq || (prev && prev.kind !== DispatchKind.Resume)) throw sessionDenied();
    const plan = validate(row, id);
    const result = decodeEvidence(row.evidence);
    if (
      !result ||
      (plan.repeatAfterMs !== undefined && deadline - now !== plan.repeatAfterMs) ||
      !canRepeat(plan, result, history(row.rootTurn, plan).used, deadline)
    )
      throw sessionDenied();
    return { sourceSeq: row.sourceSeq, workId: row.rootTurn };
  }
  async function observe(id: string, target: CheckTarget, signal?: AbortSignal): Promise<CheckEvidence> {
    const record = (state: CheckEvidence['state'], extra: Partial<CheckEvidence> = {}): CheckEvidence => ({
      id: target.id,
      checkedAt: clock.now(),
      state,
      ...extra,
    });
    try {
      if (target.kind === 'task') {
        const projectId = access.conversation(id).projectId;
        const task = projectId && tasks.statusInProject(projectId, target.id);
        if (!task) return record('blocked', { problem: 'unavailable' });
        return record(
          task.status === TaskStatus.Completed
            ? 'success'
            : task.status === TaskStatus.Failed || task.status === TaskStatus.Cancelled
              ? 'failure'
              : 'pending',
          { taskStatus: task.status },
        );
      }
      const url = new URL(target.url);
      if (settings.get('network.offline') && !['127.0.0.1', '[::1]'].includes(url.hostname))
        return record('blocked', { problem: 'offline' });
      const response = await scopedRequest(
        url,
        { method: 'GET', ...(signal && { signal }) },
        { origin: url.origin, writes: [], restrictMutationReads: true },
        true,
      );
      const http = response.status;
      if (!response.ok || target.kind === 'service') {
        await response.body?.cancel();
        if (http >= 300 && http < 400) return record('blocked', { http, problem: 'redirect' });
        if (http === 401 || http === 403) return record('blocked', { http, problem: 'authorization' });
        if (target.kind === 'service') return record(response.ok ? 'success' : 'failure', { http });
        return record('blocked', { http, problem: 'unavailable' });
      }
      const body = buildSchema.safeParse(await readProbeJson(response));
      if (!body.success || String(body.data.id) !== target.id) return record('blocked', { http, problem: 'mismatch' });
      const value = body.data.status === 'completed' ? body.data.conclusion : body.data.status;
      if (value === 'success' || value === 'passed') return record('success', { http });
      if (value && failed.has(value)) return record('failure', { http });
      if (value && pending.has(value)) return record('pending', { http });
      return record('blocked', { http, problem: 'mismatch' });
    } catch {
      return record('blocked', { problem: 'unavailable' });
    }
  }
  async function once(
    data: typeof checks.$inferInsert & { turnId: number },
    target: CheckTarget,
    verify: () => void,
    signal?: AbortSignal,
  ) {
    const existing = find(data.turnId);
    if (existing) {
      const result = decodeEvidence(existing.evidence);
      if (existing.ownerId !== data.ownerId || result?.id !== target.id) throw unconfirmed();
      verify();
      return result;
    }
    verify();
    db.insert(checks).values(data).run();
    const result = await observe(data.ownerId, target, signal);
    signal?.throwIfAborted();
    verify();
    db.update(checks)
      .set({ evidence: JSON.stringify(checkEvidenceSchema.parse(result)) })
      .where(eq(checks.turnId, data.turnId))
      .run();
    return result;
  }
  function save(row: RecordRow, id: string) {
    const plan = validate(row, id);
    const result = decodeEvidence(row.evidence);
    if (!plan.saveReceipt || result?.state !== 'success' || result.id !== plan.target.id) throw sessionDenied();
    if (row.file) return { file: row.file };
    // 目录和文件名均由应用指定。冲突或中断时保留已有文件，不能跟随链接或覆盖。
    const dir = assistant.filesDir(id);
    const file = 'check-' + row.rootTurn + '.json';
    mkdirSync(dir, { recursive: true });
    if (relative(dir, realpathSync(dir)) !== '') throw sessionDenied();
    try {
      writeFileSync(join(dir, file), JSON.stringify(result, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    } catch {
      throw unconfirmed();
    }
    db.update(checks)
      .set({ file })
      .where(and(eq(checks.turnId, row.turnId), isNull(checks.file)))
      .run();
    assistant.recordFile(id, file, []);
    return { file };
  }
  async function run(id: string, invocation: WorkInvocation, action: 'check' | 'save', signal?: AbortSignal) {
    const { turnId, dispatch, followUp } = invocation;
    if (dispatch && dispatch.kind !== DispatchKind.Resume) throw sessionDenied();
    signal?.throwIfAborted();
    const current = find(turnId);
    if (current) {
      validate(current, id);
      if (action === 'save') return save(current, id);
      const observed = decodeEvidence(current.evidence);
      if (!observed) throw unconfirmed();
      return observed;
    }
    if (action !== 'check') throw sessionDenied();
    const wait = dispatch ? db.select().from(waits).where(eq(waits.id, dispatch.subjectId)).get() : undefined;
    if (wait && wait.ownerId !== id) throw sessionDenied();
    const previous = wait ? resume(wait) : undefined;
    const plan = previous?.plan ?? followUp;
    const sourceSeq = previous?.row.sourceSeq ?? invocation.sourceSeq;
    if (!plan || !sourceSeq) throw sessionDenied();
    const authority = stamp(id, sourceSeq, plan);
    const data = {
      turnId,
      ownerId: id,
      rootTurn: previous?.row.rootTurn ?? turnId,
      checkedAt: clock.now(),
      sourceSeq,
      plan: JSON.stringify(plan),
      authority,
    };
    return once(
      data,
      plan.target,
      () => {
        if (
          clock.now() >= plan.expiresAt ||
          authority !== stamp(id, sourceSeq, plan) ||
          !assistant.isActiveInvocation(id, turnId)
        )
          throw sessionDenied();
      },
      signal,
    );
  }
  return {
    view,
    source,
    registration,
    run,
    resume,
    evidence,
    missing(ownerId: string, turnId: number, ruleId: string, problem: 'target' | 'condition'): CheckEvidence {
      const existing = evidence(turnId);
      if (existing) return existing;
      const value: CheckEvidence = { id: ruleId, state: 'blocked', problem, checkedAt: clock.now() };
      db.insert(checks)
        .values({ ownerId, turnId, rootTurn: turnId, checkedAt: value.checkedAt, evidence: JSON.stringify(value) })
        .run();
      return value;
    },
    scheduled: (ownerId: string, turnId: number, target: CheckTarget, verify: () => void) =>
      once({ ownerId, turnId, rootTurn: turnId, checkedAt: clock.now() }, target, verify),
  };
}
