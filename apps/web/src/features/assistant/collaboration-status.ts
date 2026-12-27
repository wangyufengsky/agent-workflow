import {
  type AssistantConversationDTO,
  AssistantTurnStatus,
  type CollaborationDTO,
  DeckStatus,
  ErrorCode,
  InitiativeStatus,
  KnowledgeTurnStatus,
  ScheduleStatus,
  TASK_DISPLAY_GROUP,
  TaskStatus,
  type WorkReference,
} from '@aw/shared';
import { COLLABORATION_COPY as C } from '../../copy/collaboration.ts';
import { DESIGN_STATUS_LABEL } from '../../copy/designs.ts';
import { ERROR_COPY } from '../../copy/errors.ts';
import { INITIATIVE_STATUS_LABEL, INITIATIVES_COPY } from '../../copy/initiatives.ts';
import { KNOWLEDGE_COPY } from '../../copy/knowledge.ts';
import { PPT_COPY } from '../../copy/ppt.ts';
import { SCHEDULE_STATUS_LABEL } from '../../copy/schedules.ts';
import { TASK_COPY, TASK_DISPLAY_LABEL } from '../../copy/tasks.ts';
import { NodeTab } from '../task-detail/node-tab.ts';
import { locateMessage } from './reading-position.ts';
import { rememberDeckPage } from './work-position.ts';
import { openWorkspaceTab } from './workspace-state.ts';

export const groups = ['waiting', 'active', 'ended'] as const;
type Child = Pick<AssistantConversationDTO, 'pendingConfirmationIds' | 'pendingPermissions' | 'delegationWaiting'>;

function awaitingReply(item: CollaborationDTO, child?: Child) {
  return item.kind === 'delegation' && item.status === AssistantTurnStatus.Running && child?.delegationWaiting;
}

/** 同一对象有多条来源时，只保留最近更新的状态。不同类型的相同 ID 仍是独立工作。 */
export function workFor(id: string, items: CollaborationDTO[]) {
  const unique = new Map<string, CollaborationDTO>();
  for (const item of items) {
    if (item.conversationId !== id) continue;
    const key = `${item.kind}:${item.id}`;
    const previous = unique.get(key);
    if (!previous || previous.updatedAt < item.updatedAt) unique.set(key, item);
  }
  return [...unique.values()].sort((a, b) => b.updatedAt - a.updatedAt);
}

export function requests(item: CollaborationDTO, child?: Child) {
  if (item.kind === 'delegation' && child) return child.pendingConfirmationIds.length + child.pendingPermissions.length;
  return item.inboxIds.length;
}

export function stateOf(item: CollaborationDTO, child?: Child) {
  if (requests(item, child) || awaitingReply(item, child)) return 'waiting';
  if (item.kind === 'schedule' && item.status === ScheduleStatus.Paused) return 'stopped';
  if (item.kind === 'batch' && item.review > 0) return 'waiting';
  switch (item.status) {
    case InitiativeStatus.BreakdownFailed:
      return 'failed';
    case InitiativeStatus.Done:
      return 'completed';
    case InitiativeStatus.PhaseDone:
    case InitiativeStatus.DraftReady:
    case DeckStatus.OutlineReady:
    case TaskStatus.PlanReview:
    case TaskStatus.Review:
      return 'waiting';
    case TaskStatus.Completed:
    case KnowledgeTurnStatus.Answered:
      return 'completed';
    case DeckStatus.Ready:
      // 更新失败时旧版仍可查看，不能把本次执行标成成功。
      return item.problem ? 'failed' : 'completed';
    case TaskStatus.Cancelled:
    case AssistantTurnStatus.Aborted:
    case KnowledgeTurnStatus.Stopped:
      return 'stopped';
    case DeckStatus.Incomplete:
      return item.problem ? 'failed' : 'stopped';
    case TaskStatus.Failed:
    case AssistantTurnStatus.TimedOut:
    case AssistantTurnStatus.Interrupted:
      return 'failed';
    default:
      return 'active';
  }
}

export function groupOf(item: CollaborationDTO, child?: Child): (typeof groups)[number] {
  const state = stateOf(item, child);
  return state === 'waiting' || state === 'active' ? state : 'ended';
}

export function delegationProblem(status: AssistantTurnStatus | null) {
  switch (status) {
    case AssistantTurnStatus.Failed:
      return C.delegateFailed;
    case AssistantTurnStatus.TimedOut:
      return C.delegateTimedOut;
    case AssistantTurnStatus.Interrupted:
      return C.delegateInterrupted;
    default:
      return null;
  }
}

export function problemOf(item: CollaborationDTO) {
  if (item.kind === 'specialist') return null;
  if (item.kind === 'delegation') return delegationProblem(item.status);
  if (item.problem === ErrorCode.KnowledgeNotStarted || item.problem === ErrorCode.DeckNotStarted)
    return ERROR_COPY[item.problem];
  if (!item.problem) return null;
  const message = ERROR_COPY[item.problem];
  return item.kind === 'deck' || item.kind === 'knowledge_conversation' || item.kind === 'task'
    ? message + C.recover[item.kind]
    : message;
}

export function progressOf(item: CollaborationDTO, child?: Child) {
  switch (item.kind) {
    case 'task':
      return [
        item.status === TaskStatus.Draft ? C.draft : TASK_DISPLAY_LABEL[TASK_DISPLAY_GROUP[item.status]],
        item.stage,
        item.total > 0 && TASK_COPY.stepsDone(item.done, item.total),
      ]
        .filter(Boolean)
        .join(' · ');
    case 'knowledge_conversation':
      return KNOWLEDGE_COPY.status[item.status];
    case 'deck':
      return [PPT_COPY.status[item.status], item.slides > 0 && PPT_COPY.pages(item.slides)].filter(Boolean).join(' · ');
    case 'batch':
      return C.batchProgress(item);
    case 'design':
      return DESIGN_STATUS_LABEL[item.status];
    case 'initiative':
      return INITIATIVE_STATUS_LABEL[item.status] + ' · ' + INITIATIVES_COPY.progress(item.done, item.total);
    case 'schedule':
      return SCHEDULE_STATUS_LABEL[item.status];
    case 'git_review':
    case 'specialist':
      return C.state[item.status];
    case 'delegation':
      if (awaitingReply(item, child)) return C.waitingForReply;
      return item.queuePosition ? C.queued(item.queuePosition) : C.state[item.status];
  }
}
export function kindOf(item: CollaborationDTO) {
  if (item.kind === 'specialist') return 'delegation';
  return item.kind === 'knowledge_conversation' ? 'knowledge' : item.kind;
}
export function openCollaboration(item: CollaborationDTO, inboxId?: string, position?: WorkReference) {
  if (item.kind === 'specialist') return locateMessage(item.conversationId, String(item.seq), true);
  const { id, title, conversationId } = item;
  if (item.kind === 'task') {
    const nodeId = position?.kind === 'task' ? position.nodeId : undefined;
    const node = nodeId ? { id: nodeId, tab: NodeTab.Process } : undefined;
    return openWorkspaceTab(conversationId, { kind: 'task', id, title, node, inboxId: node ? undefined : inboxId });
  }
  if (position?.kind === 'deck' && position.slideId) {
    rememberDeckPage(id, position.slideId);
    return openWorkspaceTab(conversationId, { kind: 'deck', id, title, scroll: { left: 0, top: 0 } });
  }
  if (position?.kind === 'knowledge_conversation' && position.turnId)
    return openWorkspaceTab(conversationId, {
      kind: 'knowledge',
      id,
      title,
      citation: { turn: position.turnId, cite: position.cite },
    });
  if (item.kind === 'knowledge_conversation' || item.kind === 'deck' || item.kind === 'delegation')
    return openWorkspaceTab(conversationId, {
      kind: item.kind === 'knowledge_conversation' ? 'knowledge' : item.kind,
      id,
      title,
    });
  openWorkspaceTab(conversationId, {
    kind: item.kind,
    id,
    title,
    businessRef: position?.kind === item.kind ? position : { kind: item.kind, id },
  });
}
