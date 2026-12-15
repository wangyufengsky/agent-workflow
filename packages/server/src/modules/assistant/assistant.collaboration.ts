import { createHash } from 'node:crypto';
import {
  AppError,
  AssistantPage,
  type DelegationDTO,
  type DelegationInput,
  DispatchKind,
  delegateConversationOp,
  ErrorCode,
  DevelopmentWorkspaceKind as Kind,
  listDelegationsOp,
  DevelopmentRole as Role,
  ServerEventType,
  AssistantTurnStatus as Status,
  stopDelegationOp,
  TranscriptEntryKind,
} from '@aw/shared';
import { and, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { implement } from '../../core/operations/operations.ts';
import { readHead } from '../git/index.ts';
import { assistantDelegationsTable as jobs } from './assistant.collaboration.table.ts';
import { denied, jobFor } from './assistant.collaboration-scope.ts';
import { intentConflict } from './assistant.dispatch.ts';
import { visibleAssistantMessages } from './assistant.recovery-context.ts';
import type { AssistantService, AssistantServiceDeps } from './assistant.service.ts';
import { assistantConversationsTable as chats } from './assistant.table.ts';

// 只有服务端工具上下文带原消息序号，REST 管理接口仍按原始契约解析。
const delegated = {
  ...delegateConversationOp,
  input: delegateConversationOp.input.extend({ sourceSeq: z.int().positive().optional() }),
};
type Delegation = DelegationInput & { sourceSeq?: number | undefined };
// 来源序号由服务端决定。重放时当前对话可能已经有了新消息。
function fingerprint(input: Delegation) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        input.id,
        input.goal,
        input.expected,
        input.agentId,
        input.allowWrite,
        input.isolated,
        input.material,
        input.attachmentIds ?? [],
      ]),
    )
    .digest('hex');
}
type Job = typeof jobs.$inferSelect;
export function createCollaboration(
  deps: Pick<AssistantServiceDeps, 'db' | 'unit' | 'clock' | 'events' | 'slots'>,
  assistant: AssistantService,
) {
  const { db, unit, clock, events } = deps;
  const starting = new Map<
    string,
    { parentId: string; intentHash: string; request: Promise<DelegationDTO>; cancel: AbortController }
  >();
  // 只监听已启动委派的子会话。改名、保存角色等更新不必逐个查询历史委派。
  const onIdle = new Map<string, (status: Status | undefined) => void>();
  const find = (id: string) => db.select().from(jobs).where(eq(jobs.id, id)).get();
  // 递归路径穿过已结束的中间节点。只读出活动委派、创建下级的父节点和仍在等待发送返回的委派。
  function stopTargets(id: string) {
    const parents = [...starting.values()].map((start) => start.parentId);
    return db
      .select()
      .from(jobs)
      .where(
        and(
          or(isNull(jobs.finishedAt), inArray(jobs.childId, parents), inArray(jobs.id, [...starting.keys()])),
          sql`${jobs.parentId} IN (
            WITH RECURSIVE subtree(id) AS (
              SELECT ${id}
              UNION ALL
              SELECT child_id FROM ${jobs} JOIN subtree ON parent_id = subtree.id
            )
            SELECT id FROM subtree
          )`,
        ),
      )
      .all();
  }
  function dto(job: Job, removed = false): DelegationDTO {
    const { id, childId, goal, expected, directory, agent, role, createdAt, finishedAt, outcome, problem, result } =
      job;

    return {
      id,
      childId,
      goal,
      expected,
      directory,
      agent,
      role,
      createdAt,
      finishedAt,
      outcome,
      problem,
      result,
      removed,
    };
  }
  function finish(job: Job, outcome: Status, reason?: string, recovering = false) {
    const entries = [];
    let page = assistant.transcript(job.childId, 0);
    entries.push(...page.entries);
    while (page.hasMore) {
      page = assistant.transcript(job.childId, page.lastSeq);
      entries.push(...page.entries);
    }
    const result =
      visibleAssistantMessages(entries)
        .filter((m) => m.role === 'Assistant')
        .map((m) => m.text)
        .join('\n\n') || null;
    const error = entries.findLast((e) => e.kind === TranscriptEntryKind.Error);
    const problem = reason ?? error?.data.message ?? null;
    unit.transact(() => {
      const [saved] = db
        .update(jobs)
        .set({ outcome, result, problem, finishedAt: clock.now() })
        .where(and(eq(jobs.id, job.id), isNull(jobs.finishedAt)))
        .returning()
        .all();
      if (!saved) return;
      // 成功与明确失败均能结束这一批。已封存的中间节点不会收到新的自动轮次。
      const parent = jobFor(db, job.parentId);
      if (!parent && !recovering && outcome !== Status.Aborted && outcome !== Status.Interrupted) {
        assistant.automation.enqueue(
          {
            conversationId: job.parentId,
            kind: DispatchKind.Delegation,
            subjectId: job.id,
            eventKey: `delegation:${job.id}`,
            generation: job.generation,
          },
          false,
        );
      }
      unit.afterCommit(() => {
        onIdle.delete(job.childId);
        assistant.publish(job.parentId);
        if (recovering) return;
        let owner = job.parentId;
        for (let upstream = parent; upstream; upstream = jobFor(db, owner)) owner = upstream.parentId;
        assistant.flushLater(owner);
      });
    });
  }
  // 服务重建时轮次已经完成恢复。没有轮次的委派仍在排队，不能重新提交。
  for (const job of db.select().from(jobs).where(isNull(jobs.finishedAt)).all()) {
    const status = assistant.get(job.childId).usage.latest?.status;
    finish(job, status ?? Status.Interrupted, undefined, true);
  }
  events.subscribe((event) => {
    if (event.type !== ServerEventType.AssistantUpdated || event.data.busy) return;
    onIdle.get(event.data.id)?.(event.data.usage.latest?.status);
  });
  async function create(input: Delegation, signal: AbortSignal) {
    const { id, requestId, agentId, goal, expected, attachmentIds } = input;
    const parent = assistant.get(id);
    const mode = assistant.permissionMode(id);
    const generation = assistant.automation.generation(id);
    if (generation === undefined) throw denied();
    const workspace = assistant.workspaceOf(id);
    const agent = assistant.development.agents.find(agentId, workspace.projectId);
    const write = agent.role === Role.Build;
    if (write && (!input.isolated || !input.allowWrite || parent.agent?.role !== Role.Build)) throw denied();
    if (attachmentIds?.length) {
      const owned = new Set(assistant.listAttachments(id).map((a) => a.id));
      if (attachmentIds.some((a) => !owned.has(a))) throw denied();
    }
    const target = input.isolated
      ? { kind: Kind.Isolated, ref: (await readHead(workspace.directory)).commit }
      : { kind: workspace.kind, workspaceId: workspace.id };
    const child = await assistant.openDevelopment({
      ...target,
      projectId: workspace.projectId,
      agentId,
      modelPreference: agent.modelPreference ?? parent.modelPreference,
      permissionMode: mode,
    });
    const childWorkspace = assistant.workspaceOf(child.id);
    const row = {
      id: requestId,
      intentHash: fingerprint(input),
      generation,
      parentId: id,
      sourceSeq: input.sourceSeq,
      childId: child.id,
      goal,
      expected,
      directory: childWorkspace.directory,
      role: agent.role,
      agent: agent.name,
      mode,
      createdAt: clock.now(),
    };
    const [job] = unit.transact(() => db.insert(jobs).values(row).returning().all());
    if (!job) throw new Error('Missing inserted delegation');
    // Git 准备期间可能收到停止。先保留请求标识和真实终态，重复请求也不会再次占槽或回送。
    if (signal.aborted) {
      finish(job, Status.Aborted);
      if (input.isolated) await assistant.development.release(childWorkspace.id);
    } else await dispatch(job, input);
    const saved = find(requestId);
    if (!saved) throw new AppError(ErrorCode.AssistantDelegationMissing, 'Delegation was removed');
    return dto(saved);
  }
  async function dispatch(job: Job, { goal, expected, material, attachmentIds }: Delegation) {
    onIdle.set(job.childId, (status) => {
      // 直接发送失败时由 send 的调用方保存错误详情，排队失败则已写进对话。
      if (status === Status.Failed && starting.has(job.id)) return;
      if (status !== Status.Running) finish(job, status ?? Status.Aborted);
    });
    try {
      const text = [goal, `预期输出：${expected}`, material && `可见资料：\n${material}`].filter(Boolean).join('\n\n');
      await assistant.send({
        id: job.childId,
        text,
        context: { page: AssistantPage.Home, params: {} },
        attachmentIds,
      });
    } catch (error) {
      // 停止可能先于原生会话建好。此时发送退出，终态由停止完成后的空闲事件确定。
      if (!assistant.get(job.childId).busy)
        finish(job, Status.Failed, error instanceof Error ? error.message : String(error));
    }
    assistant.publish(job.parentId);
  }
  async function delegate(input: Delegation) {
    const previous = find(input.requestId);
    if (previous) {
      if (previous.parentId !== input.id) throw denied();
      if (previous.intentHash !== null && previous.intentHash !== fingerprint(input)) throw intentConflict();
      return dto(previous);
    }
    const running = starting.get(input.requestId);
    if (running) {
      if (running.parentId !== input.id) throw denied();
      if (running.intentHash !== fingerprint(input)) throw intentConflict();
      return running.request;
    }
    const cancel = new AbortController();
    const request = create(input, cancel.signal);
    starting.set(input.requestId, { parentId: input.id, intentHash: fingerprint(input), request, cancel });
    try {
      const row = await request;
      if (row.finishedAt === null) {
        const child = assistant.get(row.childId);
        if (!child.busy && child.usage.latest?.status === Status.Failed) {
          const job = find(row.id);
          if (job) finish(job, Status.Failed);
        }
      }
      return row;
    } finally {
      starting.delete(input.requestId);
    }
  }
  async function stop(id: string, delegationId?: string) {
    assistant.get(id);
    const cancel = async (job: Job) => {
      await assistant.abort(job.childId);
      if (onIdle.has(job.childId)) finish(job, Status.Aborted);
    };
    if (delegationId) {
      const job = find(delegationId);
      if (job?.parentId !== id)
        throw new AppError(ErrorCode.AssistantDelegationMissing, 'Delegation does not belong to this conversation');
      if (job.finishedAt === null) await cancel(job);
      return;
    }
    assistant.cancelSummaries(id);
    const scope = stopTargets(id);
    const parents = new Set([id, ...scope.map((job) => job.childId)]);
    const active = scope.filter((job) => job.finishedAt === null);
    const registered = new Set(scope.map((job) => job.id));
    const pending = [];
    // 在第一次等待前标记整批。已登记的请求交给原中止链，不等待其发送返回。
    for (const [requestId, start] of starting) {
      if (!parents.has(start.parentId) || registered.has(requestId)) continue;
      start.cancel.abort();
      pending.push(start.request);
    }
    await Promise.all([...active.map(cancel), ...pending]);
  }
  return {
    delegated: implement(delegated, delegate),
    progress(parentId: string, requestId: string, input?: Record<string, unknown>) {
      const row = find(requestId);
      if (!row) return;
      if (row.parentId !== parentId) throw denied();
      if (input && row.intentHash && fingerprint(delegated.input.parse(input)) !== row.intentHash)
        throw intentConflict();
      return {
        id: row.id,
        childId: row.childId,
        status: row.outcome ?? Status.Running,
        queuePosition: row.outcome ? null : deps.slots.position(row.childId),
        problem: row.problem,
      };
    },
    async beforeRemove(id: string) {
      const pending = [...starting.values()].filter((item) => item.parentId === id);
      await Promise.all(pending.map((item) => item.request));
      await stop(id);
      const job = jobFor(db, id);
      if (job?.finishedAt === null) finish(job, Status.Aborted);
    },
    operations: [
      implement(listDelegationsOp, ({ id }) => {
        assistant.get(id);
        const rows = db
          .select({ job: jobs, child: chats.id })
          .from(jobs)
          .leftJoin(chats, eq(chats.id, jobs.childId))
          .where(eq(jobs.parentId, id))
          .orderBy(jobs.createdAt)
          .all();
        return { parentId: jobFor(db, id)?.parentId, items: rows.map(({ job, child }) => dto(job, child === null)) };
      }),
      implement(delegateConversationOp, delegate),
      implement(stopDelegationOp, ({ id, delegationId }) => stop(id, delegationId)),
    ],
  };
}
