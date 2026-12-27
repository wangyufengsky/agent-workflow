import type { BusinessReference, CollaborationDTO, WorkReference } from '@aw/shared';
import { useNavigate, useRouter } from '@tanstack/react-router';
import { ROUTES } from '../../app/routes.ts';
import { COLLABORATION_COPY as C } from '../../copy/collaboration.ts';
import { openCollaboration } from './collaboration-status.ts';
import { knowledgePositions, taskSteps, useDeckPages } from './work-position.ts';
import { revealConversation } from './workspace-state.ts';

export type Work = Exclude<CollaborationDTO, { kind: 'specialist' }>;

export function businessSelection(ref: BusinessReference, title: string, position?: string) {
  return { ref, label: [C.kindLabel[ref.kind], title, position ?? C.workOverview].join(' · ') };
}

export function workSelection(item: Work) {
  const { kind, id, title } = item;
  if (kind !== 'task' && kind !== 'deck' && kind !== 'knowledge_conversation' && kind !== 'delegation')
    return businessSelection({ kind, id }, title);
  const label =
    kind === 'task'
      ? C.step(item.key, title)
      : kind === 'deck'
        ? C.page(title)
        : kind === 'knowledge_conversation'
          ? C.answer(title)
          : C.childResult(title);
  return { ref: { kind, id }, label };
}

// 主聊天和子聊天共用主页。侧栏里的工作台操作必须定位到实际发起方。
export function useVisitWorkOwner() {
  const navigate = useNavigate();
  const router = useRouter();
  return (conversation: string) => {
    const { pathname, search } = router.state.location;
    if (pathname !== ROUTES.home || search.conversation !== conversation)
      void navigate({ to: ROUTES.home, search: { conversation, original: true } });
  };
}

export function useOpenWork() {
  const navigate = useNavigate();
  const visit = useVisitWorkOwner();
  return (
    item:
      | CollaborationDTO
      | Extract<WorkReference, { kind: 'deck' | 'task' | 'knowledge_conversation' }>
      | BusinessReference,
    {
      beside,
      source,
      position,
      inboxId,
    }: { beside?: boolean; source?: HTMLElement; position?: WorkReference | undefined; inboxId?: string } = {},
  ) => {
    const { id } = item;
    if (!('conversationId' in item)) position = item;
    else if (beside || inboxId || item.kind === 'specialist' || (item.kind === 'delegation' && item.removed)) {
      const { conversationId } = item;
      if (item.kind === 'specialist') revealConversation(conversationId, source ?? null);
      openCollaboration(
        item,
        item.kind === 'task' ? (inboxId ?? item.questions[0]?.id ?? item.inboxIds[0]) : undefined,
        position,
      );
      visit(conversationId);
      return;
    }
    const state = { workVisit: crypto.randomUUID() };
    switch (item.kind) {
      case 'git_review': {
        const ref = position?.kind === 'git_review' ? position : undefined;
        return void navigate({
          to: ROUTES.gitReview,
          params: { reviewId: id },
          search: { reportTab: ref?.tab, findingId: ref?.findingId },
          state,
        });
      }
      case 'design': {
        const ref = position?.kind === 'design' ? position : undefined;
        return void navigate({
          to: ROUTES.designWorkbench,
          params: { designId: id },
          search: { targetKind: ref?.targetKind, targetId: ref?.targetId },
          state,
        });
      }
      case 'initiative':
        return void navigate({
          to: ROUTES.initiative,
          params: { initiativeId: id },
          search: { itemId: position?.kind === 'initiative' ? position.itemId : undefined },
          state,
        });
      case 'batch':
        return void navigate({
          to: ROUTES.batch,
          params: { batchId: id },
          search: { taskId: position?.kind === 'batch' ? position.taskId : undefined },
          state,
        });
      case 'schedule':
        return void navigate({
          to: ROUTES.schedule,
          params: { scheduleId: id },
          search: { runId: position?.kind === 'schedule' ? position.runId : undefined },
          state,
        });
      case 'delegation':
        return void navigate({ to: ROUTES.home, search: { conversation: item.childId, original: true } });
      case 'deck':
        return void navigate({
          to: ROUTES.pptDeck,
          params: { deckId: id },
          search: { slide: (position?.kind === 'deck' && position.slideId) || useDeckPages.getState()[id]?.slideId },
        });
      case 'knowledge_conversation': {
        const target =
          position?.kind === 'knowledge_conversation' && position.turnId
            ? { turn: position.turnId, cite: position.cite }
            : undefined;
        return void navigate({
          to: ROUTES.knowledgeConversation,
          params: { conversationId: id },
          search: target ?? knowledgePositions.get(id) ?? {},
          ...(target && { state: { workVisit: crypto.randomUUID() } }),
        });
      }
      case 'task':
        if (position?.kind === 'task' && position.nodeId)
          return void navigate({ to: ROUTES.node, params: { taskId: id, nodeId: position.nodeId } });
        return void navigate({ to: ROUTES.task, params: { taskId: id }, search: taskSteps.get(id) ?? {} });
    }
  };
}
