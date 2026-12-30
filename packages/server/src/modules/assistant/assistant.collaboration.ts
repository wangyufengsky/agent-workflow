import {
  AppError,
  ASSISTANT_TITLE_MAX_CHARS,
  AssistantPage,
  type DelegationDTO,
  DevelopmentRole,
  delegateConversationOp,
  delegationCallSchema,
  ErrorCode,
  listDelegationsOp,
  MAX_AUTO_PEER_TURNS,
  ServerEventType,
  AssistantTurnStatus as Status,
  stopDelegationOp,
  type TranscriptEntry,
  TranscriptEntryKind,
} from '@aw/shared';
import { and, desc, eq, gte, inArray, isNull, lte, max, or, sql } from 'drizzle-orm';
import type { z } from 'zod';
import { implement } from '../../core/operations/operations.ts';
import { checkDelegatedSkills } from './assistant.capabilities.ts';
import {
  assistantDelegationsTable as jobs,
  assistantSessionMessages as messages,
} from './assistant.collaboration.table.ts';
import { delegationFingerprint, denied, jobFor, reusedDelegationId } from './assistant.collaboration-scope.ts';
import { prepareDelegation } from './assistant.delegation-source.ts';
import { createDelegationWorktrees } from './assistant.delegation-worktrees.ts';
import { assistantChangesTable as changes } from './assistant.history.table.ts';
import { visibleAssistantMessages } from './assistant.recovery-context.ts';
import { LEGACY_DELEGATION_RESULT } from './assistant.repo.ts';
import type { AssistantService, AssistantServiceDeps, PeerTurn } from './assistant.service.ts';
import type { SessionPeers } from './assistant.session-messages.ts';
import { assistantConversationsTable as chats } from './assistant.table.ts';
import { sessionCitation, sessionHref } from './assistant.work-reader.ts';

// REST 仍按原始契约解析，只有工具上下文可以请求跨项目委派。
const delegated = { ...delegateConversationOp, input: delegationCallSchema };
type Delegation = z.output<typeof delegationCallSchema>;
type Job = typeof jobs.$inferSelect;
export function createCollaboration(
  deps: Pick<
    AssistantServiceDeps,
    'db' | 'unit' | 'clock' | 'events' | 'slots' | 'locks' | 'projects' | 'log' | 'skills'
  >,
  assistant: AssistantService,
  peers: SessionPeers,
) {
  const { db, unit, clock, events } = deps;
  const starting = new Map<
    string,
    { parentId: string; fingerprint: string; request: Promise<DelegationDTO>; cancel: AbortController }
  >();
  // 只监听已启动委派的子会话。改名、保存角色等更新不必逐个查询历史委派。
  const onIdle = new Map<string, (status: Status | undefined) => void>();
  // 整组中止仍保留每项终态，但不能因后代的中止回信再次启动组内会话。
  const stoppingDescendants = new Set<string>();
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
  const worktrees = createDelegationWorktrees(deps, assistant, find);
  const { workspaceIdOf, ownedIsolatedMeta } = worktrees;
  function dto(
    job: Job,
    removed = false,
    workspaceId?: string | null,
    parentWorkspaceId?: string | null,
  ): DelegationDTO {
    const { id, childId, goal, expected, directory, agent, role, createdAt, finishedAt, outcome, problem, result } =
      job;
    const resolvedWorkspaceId = workspaceId !== undefined ? workspaceId : workspaceIdOf(childId);
    const meta = resolvedWorkspaceId ? assistant.development.workspaceMeta(resolvedWorkspaceId) : undefined;
    const ownedIsolated = ownedIsolatedMeta(job, resolvedWorkspaceId, parentWorkspaceId);

    return {
      id,
      childId,
      targetProjectId: job.targetProjectId,
      goal,
      expected,
      directory,
      agent,
      role,
      isolated: ownedIsolated !== undefined,
      workspaceId: meta?.id ?? null,
      workspaceReleased: ownedIsolated ? ownedIsolated.released : false,
      ...(job.checkout && !job.checkout.isolated && !job.checkout.source.workspaceId && { direct: true }),
      createdAt,
      finishedAt,
      outcome,
      problem,
      result,
      removed,
    };
  }
  function entriesSince(job: Job, firstSeq = 1) {
    const entries = [];
    let page = assistant.transcript(job.childId, firstSeq - 1);
    entries.push(...page.entries);
    while (page.hasMore) {
      page = assistant.transcript(job.childId, page.lastSeq);
      entries.push(...page.entries);
    }
    return entries;
  }
  function output(job: Job, current: readonly TranscriptEntry[]) {
    const text = visibleAssistantMessages(current)
      .filter((m) => m.role === 'Assistant')
      .map((m) => m.text);
    const error = current.findLast((e) => e.kind === TranscriptEntryKind.Error);
    return { result: (job.targetProjectId ? text.at(-1) : text.join('\n\n')) || null, error: error?.data.message };
  }

  function finish(job: Job, outcome: Status, reason?: string, turn?: PeerTurn, restored?: readonly TranscriptEntry[]) {
    // 已经主动交付时，历史与关联查询沿用父级收到的脱敏正文。收尾文字可能只有“已发送”。
    const sent = turn?.sentToParent;
    // 停止等待中的委派时没有对应的运行回合，不能拿先前的独立答复当作结果。
    const cancelledWhileIdle = !turn && job.targetProjectId && outcome === Status.Aborted;
    const finalReply = sent && !sent.expectReply ? sent.content : job.targetProjectId ? turn?.finalReply : undefined;
    const { result, error } =
      outcome === Status.Completed && finalReply !== undefined
        ? { result: finalReply || null, error: undefined }
        : output(job, restored ?? (cancelledWhileIdle ? [] : entriesSince(job, turn?.firstSeq)));
    const blocked = turn && turn.autoHop >= MAX_AUTO_PEER_TURNS && !turn.sentToParent;
    const failure = reason ?? error ?? null;
    const problem = blocked ? [failure, '已达到会话自动往返上限，请用户介入。'].filter(Boolean).join('\n') : failure;
    const parent = db.select({ archived: chats.archived }).from(chats).where(eq(chats.id, job.parentId)).get();
    unit.transact(() => {
      const [saved] = db
        .update(jobs)
        .set({ outcome, result, problem, finishedAt: clock.now() })
        .where(and(eq(jobs.id, job.id), isNull(jobs.finishedAt)))
        .returning()
        .all();
      if (!saved) return;
      if (job.targetProjectId && outcome !== Status.Completed) assistant.cancelDelegationRequests(job);
      if (!parent) return;
      if (job.targetProjectId) {
        const autoReply =
          !turn?.sentToParent && !blocked && outcome !== Status.Interrupted && !stoppingDescendants.has(job.id);
        if (autoReply && !parent.archived && !assistant.isDeleting(job.parentId))
          peers.send(
            job.childId,
            {
              targetSessionId: job.parentId,
              message:
                outcome === Status.Completed
                  ? (result ?? '调查完成，未返回文字。')
                  : (problem ?? `Session ${outcome}.`),
              expectReply: false,
            },
            { previousHop: turn?.autoHop ?? 0 },
          );
      } else if (outcome === Status.Completed) {
        // 原有委派的成功结果仍随下一次父消息投递。
        const evidence = {
          id: job.id,
          source: job.childId,
          citation: sessionCitation(job.childId),
          agent: job.agent,
          directory: job.directory,
          isolated: dto(saved).isolated,
          goal: job.goal,
          result,
        };
        assistant.queueMessage(job.parentId, LEGACY_DELEGATION_RESULT + JSON.stringify(evidence));
      }
      unit.afterCommit(() => {
        onIdle.delete(job.childId);
        assistant.publish(job.parentId);
      });
    });
  }
  assistant.onTurnEnd((id, status, turn, reason) => {
    if (status === Status.Completed && turn.sentToParent?.expectReply) return;
    const job = jobFor(db, id);
    if (job?.targetProjectId && job.finishedAt === null) finish(job, status, reason, turn);
  });
  // 未结束的跨项目委派可能还在排队，也可能已经追问，正在等父会话补充。
  for (const job of db.select().from(jobs).where(isNull(jobs.finishedAt)).all()) {
    const latest = assistant.get(job.childId).usage.latest;
    if (!job.targetProjectId) {
      finish(job, latest?.status ?? Status.Interrupted);
      continue;
    }
    if (!latest) continue;
    // 旧版本分开提交回合终态与委派终态。只还原该轮已交付的正文或追问，不能用上一轮的回信。
    const boundary = db.select({ seq: changes.startSeq }).from(changes).where(eq(changes.turnId, latest.id)).get();
    const entries = entriesSince(job, boundary?.seq);
    // 两轮的毫秒时间可能重叠。有开发历史时按本轮的序号核对真实会话消息。
    const messageIds = entries.flatMap((entry) =>
      entry.kind === TranscriptEntryKind.System && entry.data.sessionMessageId ? [entry.data.sessionMessageId] : [],
    );
    const sent = db
      .select({ expectReply: messages.expectReply, content: messages.content })
      .from(messages)
      .where(
        and(
          eq(messages.fromConversationId, job.childId),
          eq(messages.toConversationId, job.parentId),
          boundary && entries.length
            ? inArray(messages.id, messageIds)
            : and(
                gte(messages.createdAt, latest.startedAt),
                lte(messages.createdAt, latest.endedAt ?? latest.startedAt),
              ),
        ),
      )
      .orderBy(desc(messages.createdAt), sql`${messages}.rowid DESC`)
      .get();
    // 追问后单独到来的消息不结算原委派。若追问所在轮次本身中断，则保留真实中断状态。
    if (!sent && latest.source === 'app' && assistant.awaitingParent(job)) continue;
    if (sent?.expectReply && latest.status === Status.Completed) continue;
    // 待投递记录可能已消费。为旧的自动回合保留收到过的最大往返数，避免重启后绕过上限。
    const hop =
      latest.source === 'app' && !sent
        ? db
            .select({ count: max(messages.autoHop) })
            .from(messages)
            .where(and(eq(messages.toConversationId, job.childId), lte(messages.createdAt, latest.startedAt)))
            .get()?.count
        : 0;
    finish(
      job,
      latest.status,
      undefined,
      {
        firstSeq: boundary?.seq ?? 1,
        autoHop: hop ?? 0,
        ...(sent && { sentToParent: sent }),
      },
      boundary ? entries : entries.filter((entry) => entry.ts >= latest.startedAt),
    );
  }
  events.subscribe((event) => {
    if (event.type !== ServerEventType.AssistantUpdated || event.data.busy) return;
    onIdle.get(event.data.id)?.(event.data.usage.latest?.status);
  });
  async function openChild(input: Delegation) {
    const { id, agentId, targetProjectId, attachmentIds } = input;
    const parent = assistant.get(id);
    const projectId = targetProjectId ?? parent.workspace?.projectId;
    if (!projectId) throw denied();
    if (targetProjectId) peers.nextHop(id);
    const mode = assistant.permissionMode(id);
    const agent = assistant.development.agents.find(agentId, projectId);
    if (input.skills)
      checkDelegatedSkills(agent, input.skills, deps.skills.authorizedSelection(input.skills, projectId));
    if (attachmentIds?.length) {
      const owned = new Set(assistant.listAttachments(id).map((a) => a.id));
      if (attachmentIds.some((a) => !owned.has(a))) throw denied();
    }
    const { source, workspace } = await prepareDelegation(db, assistant, input, agent, mode);
    const child = await assistant.openDevelopment({
      kind: workspace.kind,
      workspaceId: workspace.id,
      projectId,
      agentId,
      modelPreference: agent.modelPreference ?? parent.modelPreference,
      permissionMode: mode,
    });
    return { child, mode, agent, source };
  }

  async function create(input: Delegation, signal: AbortSignal, requestFingerprint: string) {
    const { id, requestId, targetProjectId, goal, expected } = input;
    const { child, mode, agent, source } = await openChild(input);
    const childWorkspace = assistant.workspaceOf(child.id);
    const row = {
      id: requestId,
      parentId: id,
      targetProjectId,
      sourceSeq: input.sourceSeq,
      childId: child.id,
      goal,
      expected,
      directory: childWorkspace.directory,
      checkout: {
        source,
        workspaceId: childWorkspace.id,
        isolated: input.isolated,
        requestFingerprint,
        skills: input.skills,
      },
      role: agent.role,
      agent: agent.name,
      mode,
      createdAt: clock.now(),
    };
    const [job] = unit.transact(() => {
      const saved = db.insert(jobs).values(row).returning().all();
      if (targetProjectId && !signal.aborted) {
        assistant.update({ id: child.id, title: (input.title ?? goal).slice(0, ASSISTANT_TITLE_MAX_CHARS) });
        peers.start(child, input);
      }
      return saved;
    });
    if (!job) throw new Error('Missing inserted delegation');
    // Git 准备期间可能收到停止。先保留请求标识和真实终态，重复请求也不会再次占槽或回送。
    if (signal.aborted) {
      finish(job, Status.Aborted);
      if (input.isolated) await assistant.development.release(childWorkspace.id);
    } else if (!targetProjectId) await dispatch(job, input);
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
  function lookup(parentId: string, requestId: string, input?: Record<string, unknown>) {
    const row = find(requestId);
    const running = starting.get(requestId);
    const known = row ?? running;
    if (known && known.parentId !== parentId) throw denied();
    if (input && known) {
      const fingerprint = row?.checkout?.requestFingerprint ?? running?.fingerprint;
      if (fingerprint) {
        if (fingerprint !== delegationFingerprint(input)) throw reusedDelegationId();
      } else if (
        row &&
        (row.targetProjectId !== (input.targetProjectId ?? null) ||
          Object.values(DevelopmentRole).some((role) => role === input.agentId && role !== row.role) ||
          input.skills !== undefined ||
          (row.checkout && row.checkout.isolated !== input.isolated) ||
          row.goal !== input.goal ||
          row.expected !== input.expected)
      ) {
        // 升级前的记录只按已保存的字段核对，不从当前工作区推断原始请求。
        throw reusedDelegationId();
      }
    }
    return { row, running };
  }
  async function delegate(input: Delegation) {
    const { row: previous, running } = lookup(input.id, input.requestId, input);
    if (previous) return dto(previous);
    if (running) return running.request;
    const cancel = new AbortController();
    const fingerprint = delegationFingerprint(input);
    const request = create(input, cancel.signal, fingerprint);
    starting.set(input.requestId, { parentId: input.id, fingerprint, request, cancel });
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
      if (!assistant.independentTurn(job)) await assistant.abort(job.childId);
      if (find(job.id)?.finishedAt === null) {
        finish(job, Status.Aborted);
        assistant.publish(job.childId);
      }
    };
    if (delegationId) {
      const job = find(delegationId);
      if (job?.parentId !== id)
        throw new AppError(ErrorCode.AssistantDelegationMissing, 'Delegation does not belong to this conversation');
      if (job.finishedAt === null) await cancel(job);
      return;
    }
    const scope = stopTargets(id);
    const parents = new Set([id, ...scope.map((job) => job.childId)]);
    const active = scope.filter((job) => job.finishedAt === null);
    const registered = new Set(scope.map((job) => job.id));
    const pending = [];
    const descendants = active.filter((job) => job.parentId !== id).map((job) => job.id);
    // 在第一次等待前标记整批。已登记的请求交给原中止链，不等待其发送返回。
    for (const [requestId, start] of starting) {
      if (!parents.has(start.parentId) || registered.has(requestId)) continue;
      if (start.parentId !== id) descendants.push(requestId);
      start.cancel.abort();
      pending.push(start.request);
    }
    for (const jobId of descendants) stoppingDescendants.add(jobId);
    try {
      // 一项清理失败时仍等其他停止操作落定，避免迟到的中止回信重新唤醒祖先。
      const results = await Promise.allSettled([...active.map(cancel), ...pending]);
      const failed = results.find((result) => result.status === 'rejected');
      if (failed) throw failed.reason;
    } finally {
      for (const jobId of descendants) stoppingDescendants.delete(jobId);
    }
  }
  return {
    delegated: implement(delegated, (input) => {
      // 旧确认卡未保存获准位置。重放已派发的工作仍由原请求键返回，未落地的写入需重新申请。
      if (input.allowWrite && !input.delegationSource && !find(input.requestId)) throw denied();
      return delegate(input);
    }),
    progress(parentId: string, requestId: string, input?: Record<string, unknown>) {
      const { row } = lookup(parentId, requestId, input);
      if (!row) return;
      if (row.targetProjectId)
        return {
          delegationId: row.id,
          sessionId: row.childId,
          href: sessionHref(row.childId),
          projectId: row.targetProjectId,
          projectName: peers.projectName(row.targetProjectId),
          status: row.outcome ?? Status.Running,
        };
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
        const parent = assistant.get(id);
        const parentWorkspaceId = parent.workspace?.id ?? null;
        const rows = db
          .select({ job: jobs, child: chats.id, workspaceId: chats.workspaceId })
          .from(jobs)
          .leftJoin(chats, eq(chats.id, jobs.childId))
          .where(eq(jobs.parentId, id))
          .orderBy(jobs.createdAt)
          .all();
        return {
          parentId: jobFor(db, id)?.parentId,
          items: rows.map(({ job, child, workspaceId }) => dto(job, child === null, workspaceId, parentWorkspaceId)),
        };
      }),
      implement(delegateConversationOp, delegate),
      implement(stopDelegationOp, ({ id, delegationId }) => stop(id, delegationId)),
      ...worktrees.operations,
    ],
  };
}
