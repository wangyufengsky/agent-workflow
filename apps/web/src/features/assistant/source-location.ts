import type { AssistantSource } from '@aw/shared';
import { useQueryClient } from '@tanstack/react-query';
import { useNavigate, useRouterState } from '@tanstack/react-router';
import { useCallback } from 'react';
import { ROUTES } from '../../app/routes.ts';
import { useUiStore } from '../../state/ui.store.ts';
import { gitReviewQuery } from '../git/git.queries.ts';
import { reviewSearch } from '../git/review-location.ts';

declare module '@tanstack/react-router' {
  interface HistoryState {
    // 回到助手给出的原文时收起面板。普通定位只标记一次访问，沿用主页接力规则。
    assistantReturn?: string;
    workVisit?: string;
  }
}

export function useSourceVisit() {
  return useRouterState({ select: (s) => s.location.state.workVisit ?? s.location.state.assistantReturn });
}

export function useSourceAnchor(id: string) {
  const hash = useRouterState({ select: (s) => s.location.hash });
  const visit = useSourceVisit();
  return useCallback(
    (el: HTMLElement | null) => {
      if (el && visit && hash === id) {
        el.dataset.assistantReturn = visit;
        el.focus({ preventScroll: true });
        el.scrollIntoView({ block: 'nearest' });
      }
    },
    [hash, visit, id],
  );
}

export function useReturnToSource() {
  const navigate = useNavigate(),
    qc = useQueryClient();
  return async (s: AssistantSource) => {
    const state = { assistantReturn: crypto.randomUUID() };
    switch (s.kind) {
      case 'knowledge':
        await navigate({
          to: ROUTES.knowledgeConversation,
          params: { conversationId: s.id },
          search: { turn: s.turnId, cite: s.citation },
          hash: 'knowledge-answer-' + s.turnId,
          state,
        });
        break;
      case 'question':
        await navigate({
          to: ROUTES.node,
          params: { taskId: s.id, nodeId: s.nodeId },
          search: { question: s.questionId },
          hash: 'source-question-' + s.questionId,
          state,
        });
        break;
      case 'test':
        await navigate({
          to: ROUTES.task,
          params: { taskId: s.id },
          search: { view: 'result' },
          hash: 'case-' + s.attemptId + '-' + s.step,
          state,
        });
        break;
      case 'execution':
        await navigate({
          to: ROUTES.task,
          params: { taskId: s.id },
          search: { view: 'result', testExecution: s.executionId, testReport: s.reportVersion },
          hash: 'execution-' + s.executionId,
          state,
        });
        break;
      case 'review': {
        const review = await qc.fetchQuery(gitReviewQuery(s.id));
        await navigate({
          to: ROUTES.gitProject,
          params: { projectId: review.projectId },
          search: { ...reviewSearch(review), reportTab: s.tab },
          hash: s.findingId ? 'finding-' + s.findingId : '',
          state,
        });
        break;
      }
      case 'design':
        await navigate({
          to: ROUTES.designWorkbench,
          params: { designId: s.id },
          search: { targetKind: s.targetKind, targetId: s.targetId, catalog: s.catalog },
          state,
        });
        break;
    }
    useUiStore.getState().setAssistantOpen(false);
  };
}
