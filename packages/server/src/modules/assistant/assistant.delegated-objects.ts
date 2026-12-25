import {
  AppError,
  countInboxOp,
  createTaskOp,
  DeliveryStrategy,
  deliverTaskOp,
  ErrorCode,
  insightsSummaryOp,
  insightsTasksOp,
  listDbConnectionsOp,
  listDecksOp,
  listInboxOp,
  listProjectsOp,
  OperationRisk,
  requestChangesOp,
  setProjectDbConnectionsOp,
  startAgentsMdTaskOp,
} from '@aw/shared';
import { implement, type OperationImpl } from '../../core/operations/operations.ts';
import type { BatchesService } from '../batches/index.ts';
import type { DatabasesService } from '../databases/index.ts';
import type { InboxService } from '../inbox/index.ts';
import type { InitiativesService } from '../initiatives/index.ts';
import type { SchedulesService } from '../schedules/index.ts';
import type { TeamService } from '../team/index.ts';
import { denied } from './assistant.collaboration-scope.ts';
import { delegatedTargets } from './assistant.delegated-catalog.ts';
import { delegatedObjects, delegatedWorkspace } from './assistant.delegated-repo.ts';
import { type DelegatedSourceDeps, delegatedSources } from './assistant.delegated-sources.ts';
import type { Conversation } from './assistant.repo.ts';
import type { AssistantService } from './assistant.service.ts';

export type DelegatedOperationDeps = DelegatedSourceDeps & {
  conversations: Pick<AssistantService, 'assertOwnAttachments'>;
  databases: Pick<DatabasesService, 'linkedIds' | 'forProject'>;
  batches: Pick<BatchesService, 'detail'>;
  initiatives: Pick<InitiativesService, 'detail'>;
  schedules: Pick<SchedulesService, 'detail'>;
  team: Pick<TeamService, 'analyses'>;
  insights: import('../insights/index.ts').InsightsService;
  inbox: Pick<InboxService, 'page' | 'countBlocking'>;
};
export type DelegatedOperation = {
  impl: OperationImpl;
  input: Record<string, unknown>;
};

/** 与确认卡、审批续跑共用同一策略。任务草稿和首次文稿创建仍按原规则处理。 */
export function singleGrant(contract: OperationImpl['contract'], input: Record<string, unknown>) {
  if (contract.risk === OperationRisk.Read) return false;
  const target = delegatedTargets.get(contract.id);
  return (
    !!target &&
    target !== 'publicTemplate' &&
    target !== 'deckCreate' &&
    !(contract.id === createTaskOp.id && input.start === false)
  );
}

function objectId(value: unknown) {
  if (typeof value !== 'string' || !value) throw denied();
  return value;
}

/** 仅在委派的 MCP 请求和原确认恢复时调用。项目级工具沿用自己的项目、任务、版本，不借用当前检出。 */
export function delegatedOperation(
  deps: DelegatedOperationDeps,
  c: Conversation,
  impl: OperationImpl,
  given: Record<string, unknown>,
): DelegatedOperation {
  const { contract } = impl;
  const target = delegatedTargets.get(contract.id);
  if (!target || target === 'publicTemplate') return { impl, input: given };
  const workspace = delegatedWorkspace(deps.db, c);
  if (!workspace || target === 'outside') throw denied();
  const { projectId } = workspace;
  const own = (id: unknown) => {
    if (id !== projectId) throw denied();
  };
  const objects = delegatedObjects(deps.db, workspace, (id) => deps.reviewInScope(c, id));
  const sources = delegatedSources(deps, c, objects);
  // 独立任务及项目设置的改动作用在子会话工作区外。每次只授权这一个业务对象。
  const checked = (input = given): DelegatedOperation => ({
    impl,
    input,
  });
  switch (target) {
    case 'application':
      return checked();
    case 'statistics': {
      const scope = { projectId, inbox: objects.inboxSelection() };
      return {
        input: given,
        impl:
          contract.id === insightsSummaryOp.id
            ? implement(insightsSummaryOp, (query) => deps.insights.summary(query, scope))
            : implement(insightsTasksOp, (query) => deps.insights.tasks(query, scope)),
      };
    }
    case 'projectList':
      return {
        input: given,
        impl: {
          contract,
          async run(...args) {
            const result = listProjectsOp.output.parse(await impl.run(...args));
            return { items: result.items.filter((project) => project.id === projectId) };
          },
        },
      };
    case 'project':
      own(given.id);
      if (contract.id === setProjectDbConnectionsOp.id) {
        const { connectionIds } = setProjectDbConnectionsOp.input.parse(given);
        const linked = new Set(deps.databases.linkedIds(projectId));
        if (connectionIds.some((id) => !linked.has(id))) throw denied();
      }
      if (contract.id === startAgentsMdTaskOp.id) {
        const { evidenceAttachmentId } = startAgentsMdTaskOp.input.parse(given);
        if (evidenceAttachmentId) deps.conversations.assertOwnAttachments(c.id, [evidenceAttachmentId]);
      }
      return checked();
    case 'collection':
      if (given.projectId !== undefined) own(given.projectId);
      return checked({ ...given, projectId });
    case 'create': {
      // 仅在契约允许缺省时由 operationTarget 按已复核的子会话补齐，显式项目仍须在委派范围内。
      if (contract.projectContext !== 'projectId' || given.projectId !== undefined) own(given.projectId);
      if (contract.id === createTaskOp.id) {
        const task = createTaskOp.input.parse(given);
        if (task.comparison) own(task.comparison.oldProjectId);
      }
      return checked();
    }
    case 'task':
    case 'taskId': {
      const task = objects.task(objectId(target === 'task' ? given.id : given.taskId));
      if (!task) throw denied();
      if (contract.id === requestChangesOp.id)
        deps.conversations.assertOwnAttachments(c.id, requestChangesOp.input.parse(given).attachmentIds ?? []);
      if (contract.id === deliverTaskOp.id && given.strategy !== DeliveryStrategy.ReportOnly)
        return checked({ ...given, targetBranch: given.targetBranch ?? task.baseBranch });
      return checked();
    }
    case 'batch':
      own(deps.batches.detail(objectId(given.id)).project.id);
      return checked();
    case 'initiative':
      own(deps.initiatives.detail(objectId(given.id)).project.id);
      return checked();
    case 'schedule':
      own(deps.schedules.detail(objectId(given.id)).project.id);
      return checked();
    case 'analysis':
      own(deps.team.analyses.get(objectId(given.analysisId)).projectId);
      return checked();
    case 'attempt':
      if (!objects.attempt(objectId(given.id), contract.risk !== OperationRisk.Read)) throw denied();
      return checked();
    case 'item':
      if (!objects.item(objectId(given.id))) throw denied();
      return checked();
    case 'inboxQuery': {
      if (given.taskId !== undefined && !objects.task(objectId(given.taskId))) throw denied();
      if (given.attemptId !== undefined && !objects.attempt(objectId(given.attemptId))) throw denied();
      const within = objects.inboxSelection();
      return {
        input: given,
        impl:
          contract.id === listInboxOp.id
            ? implement(listInboxOp, (query) => deps.inbox.page(query, within))
            : implement(countInboxOp, () => ({ blocking: deps.inbox.countBlocking(within) })),
      };
    }
    case 'connectionList':
      return {
        input: given,
        impl: implement(listDbConnectionsOp, () => ({ items: deps.databases.forProject(projectId) })),
      };
    case 'connection': {
      const id = objectId(given.id);
      if (!deps.databases.linkedIds(projectId).includes(id)) throw denied();
      if (contract.risk !== OperationRisk.Read && objects.sharedConnection(id))
        throw new AppError(
          ErrorCode.AssistantDelegationScope,
          'This connection is shared. Delegated access is read-only. Manage shared connections from the database page.',
        );
      return checked();
    }
    case 'template':
      return checked();
    case 'knowledge':
      sources.knowledge(contract.id, objectId(given.id));
      return checked();
    case 'citation':
      sources.citation(given);
      return checked();
    case 'design':
      sources.design(contract.id, objectId(given.id), given.commitSha);
      return checked();
    case 'deckList': {
      if (given.projectId !== undefined) own(given.projectId);
      return {
        input: { ...given, projectId },
        impl: implement(listDecksOp, (query) =>
          deps.decks.list(query, given.projectId === undefined ? objects.unboundDecks() : undefined),
        ),
      };
    }
    case 'deckCreate':
      sources.materials(given);
      return { impl, input: given };
    case 'deck':
      sources.deck(contract.id, objectId(given.id));
      return checked();
  }
}
