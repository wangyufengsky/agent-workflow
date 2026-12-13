import {
  type AssistantConversationDTO,
  AssistantTurnStatus,
  type CollaborationDTO,
  DeckStatus,
  KnowledgeTurnStatus,
  TASK_DISPLAY_GROUP,
  TaskStatus,
} from '@aw/shared';
import { COLLABORATION_COPY as C } from '../../copy/collaboration.ts';
import { ERROR_COPY } from '../../copy/errors.ts';
import { KNOWLEDGE_COPY } from '../../copy/knowledge.ts';
import { PPT_COPY } from '../../copy/ppt.ts';
import { TASK_COPY, TASK_DISPLAY_LABEL } from '../../copy/tasks.ts';
import { openWorkspaceTab } from './workspace-state.ts';

export const groups = ['waiting', 'active', 'completed', 'stopped'] as const;
export function requests(item: CollaborationDTO, child?: AssistantConversationDTO) {
  if (item.kind === 'delegation' && child) return child.pendingConfirmationIds.length + child.pendingPermissions.length;
  return item.inboxIds.length;
}

export function groupOf(item: CollaborationDTO, child?: AssistantConversationDTO): (typeof groups)[number] {
  if (requests(item, child)) return 'waiting';
  switch (item.status) {
    case DeckStatus.OutlineReady:
    case TaskStatus.PlanReview:
    case TaskStatus.Review:
      return 'waiting';
    case TaskStatus.Completed:
    case KnowledgeTurnStatus.Answered:
    case DeckStatus.Ready:
      return 'completed';
    case TaskStatus.Cancelled:
    case TaskStatus.Failed:
    case AssistantTurnStatus.Aborted:
    case AssistantTurnStatus.TimedOut:
    case AssistantTurnStatus.Interrupted:
    case KnowledgeTurnStatus.Stopped:
    case DeckStatus.Incomplete:
      return 'stopped';
    default:
      return 'active';
  }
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
  if (item.kind === 'delegation') return delegationProblem(item.status);
  return item.problem && ERROR_COPY[item.problem] + C.recover[item.kind];
}

export function progressOf(item: CollaborationDTO) {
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
    case 'delegation':
      return item.queuePosition ? C.queued(item.queuePosition) : C.state[item.status];
  }
}
export function kindOf(item: CollaborationDTO) {
  return item.kind === 'knowledge_conversation' ? 'knowledge' : item.kind;
}
export function openCollaboration(item: CollaborationDTO, inboxId?: string) {
  if (item.kind === 'task')
    return openWorkspaceTab(item.conversationId, { kind: 'task', id: item.id, title: item.title, inboxId });
  openWorkspaceTab(item.conversationId, { kind: kindOf(item), id: item.id, title: item.title });
}
