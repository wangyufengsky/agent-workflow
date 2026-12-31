import {
  API_PREFIX,
  AttemptKind,
  DevelopmentWorkspaceStatus,
  isDesignAttemptKind,
  type ServerEvent,
  ServerEventType,
  type SshSelection,
  SshState,
  serverEventSchema,
  specialistTool,
  TranscriptEntryKind,
} from '@aw/shared';
import type { QueryClient } from '@tanstack/react-query';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { ROUTES } from '../app/routes.ts';
import {
  conversationTranscript,
  updateConfirmation,
  updateConversation,
} from '../features/assistant/assistant.queries.ts';
import { refreshCollaborations } from '../features/assistant/collaboration.queries.ts';
import { transfersQuery } from '../features/assistant/task-transfer.queries.ts';
import { followServer, updateWorkbench } from '../features/assistant/workspace-state.ts';
import {
  appendTranscript,
  attemptTranscript,
  refreshAttempts,
  updateAttempt,
} from '../features/attempts/attempt.queries.ts';
import { connectCompanionEvents } from '../features/companion/companion-events.ts';
import { refreshGitReview } from '../features/git/git.queries.ts';
import { updateInbox } from '../features/inbox/inbox.queries.ts';
import { refreshInitiatives } from '../features/initiatives/initiatives.queries.ts';
import { refreshKnowledge } from '../features/knowledge/knowledge.queries.ts';
import { refreshDecks } from '../features/ppt/ppt.queries.ts';
import { appendFrame } from '../features/preview/preview.queries.ts';
import { refreshSchedules } from '../features/schedules/schedules.queries.ts';
import { removeTask, updateNode, updateTask } from '../features/tasks/tasks.queries.ts';
import { setReportFailure } from '../features/workbench/workbench.queries.ts';
import { useUiStore } from '../state/ui.store.ts';
import { apiToken } from './client.ts';
import { queryKeys } from './query-keys.ts';
import { refreshServerQueries } from './refresh-server-queries.ts';

const DECK_ATTEMPT_KINDS: readonly AttemptKind[] = [AttemptKind.DeckOutline, AttemptKind.DeckSlides];

/** Quality and usage figures are read again whenever what they count changed (19 §3). */
const refreshInsights = (qc: QueryClient) => qc.invalidateQueries({ queryKey: queryKeys.insightsAll });

/** How each SSE event updates the cache; events are invalidation hints and increments, the queries stay the source of truth. */
async function applyEvent(qc: QueryClient, event: ServerEvent): Promise<void> {
  switch (event.type) {
    case ServerEventType.SshActivity: {
      const { conversationId, serverId, state } = event.data;
      const key = queryKeys.sshSelection(conversationId);
      if (
        state === SshState.Running &&
        window.location.pathname === ROUTES.home &&
        new URLSearchParams(window.location.search).get('conversation') === conversationId &&
        !useUiStore.getState().assistantOpen
      ) {
        const server = qc.getQueryData<SshSelection>(key)?.items.find((s) => s.id === serverId);
        followServer(conversationId, serverId, server?.name, event.data.kind, event.data.operationId);
      }
      return refreshServerQueries(qc, key);
    }
    case ServerEventType.SshUpdated:
      return refreshServerQueries(qc, queryKeys.ssh);
    case ServerEventType.SettingsUpdated:
      // Attempts carry no cost in the offline environment (D181), so pages already showing them follow the switch.
      if (event.data.keys.includes('network.offline')) await refreshAttempts(qc);
      return qc.invalidateQueries({ queryKey: queryKeys.settings });
    case ServerEventType.ModelSlotsUpdated:
      qc.setQueryData(queryKeys.modelSlots, event.data);
      return;
    case ServerEventType.RuntimeUpdated:
      qc.setQueryData(queryKeys.runtime, event.data);
      // Whether models are available, and which MCP servers are connected, depends on the runtime.
      await Promise.all([
        refreshServerQueries(qc, queryKeys.environment),
        qc.invalidateQueries({ queryKey: queryKeys.opencodeConnection }),
        qc.invalidateQueries({ queryKey: queryKeys.externalMcp }),
      ]);
      return;
    case ServerEventType.AttemptUpdated:
      await updateAttempt(qc, event.data.attempt);
      // A research turn's progress line and status are part of its knowledge conversation (18 §4).
      if (event.data.attempt.kind === AttemptKind.Research) await refreshKnowledge(qc);
      // A PPT's progress line and status come from its AI work's attempt (23 §4.3).
      if (DECK_ATTEMPT_KINDS.includes(event.data.attempt.kind)) await refreshDecks(qc);
      if (isDesignAttemptKind(event.data.attempt.kind)) await qc.invalidateQueries({ queryKey: queryKeys.designs });
      // A task's active attempts (and their progress line) are part of its detail, their status of its preview's
      // sessions (29 §8.1).
      if (event.data.taskId !== null) {
        await qc.invalidateQueries({ queryKey: queryKeys.task(event.data.taskId), exact: true });
        await qc.invalidateQueries({ queryKey: queryKeys.previewSessions(event.data.taskId) });
      }
      if (event.data.nodeId !== null && event.data.taskId !== null) {
        await qc.invalidateQueries({ queryKey: queryKeys.node(event.data.taskId, event.data.nodeId) });
      }
      // Usage is counted per attempt, a knowledge question's too.
      return refreshInsights(qc);
    case ServerEventType.AttemptTranscript:
      return appendTranscript(qc, attemptTranscript(event.data.attemptId), event.data.entries);
    case ServerEventType.TaskUpdated:
      void refreshCollaborations(qc, 'task', event.data.id);
      void qc.invalidateQueries({ queryKey: transfersQuery.queryKey });
      await updateTask(qc, event.data);
      // The project page's AGENTS.md shows its task in progress, and the file once that task is merged (40 §7).
      await qc.invalidateQueries({ queryKey: queryKeys.agentsMd(event.data.project.id) });
      // Quality is counted over the tasks that ended.
      return refreshInsights(qc);
    case ServerEventType.TaskDeleted:
      void refreshCollaborations(qc, 'task', event.data.taskId);
      void qc.invalidateQueries({ queryKey: transfersQuery.queryKey });
      // Lists include schedules, whose runs may name it; its usage left the counts.
      await removeTask(qc, event.data.taskId);
      return refreshInsights(qc);
    case ServerEventType.NodeUpdated:
      void refreshCollaborations(qc, 'task', event.data.taskId);
      return updateNode(qc, event.data.taskId, event.data.node);
    case ServerEventType.PlanUpdated:
    case ServerEventType.DeliveryUpdated:
      void refreshCollaborations(qc, 'task', event.data.taskId);
      return qc.invalidateQueries({ queryKey: queryKeys.task(event.data.taskId), exact: true });
    case ServerEventType.InboxUpdated:
      if (event.data.item.taskId !== null) {
        void refreshCollaborations(qc, 'task', event.data.item.taskId);
        void refreshServerQueries(qc, queryKeys.task(event.data.item.taskId));
      } else if (event.data.item.attemptId !== null)
        void refreshCollaborations(qc, 'attempt', event.data.item.attemptId);
      await updateInbox(qc, event.data.blockingCount);
      // Questions and permission requests are counted as interruptions, a knowledge researcher's too.
      return refreshInsights(qc);
    case ServerEventType.SessionTimersUpdated:
      return refreshServerQueries(qc, queryKeys.sessionTimers);
    case ServerEventType.AssistantUpdated:
      // 其他窗口也可以释放目录。让仍在编辑的表单保留选择并及时提示改选。
      if (event.data.workspace?.status === DevelopmentWorkspaceStatus.Released)
        void refreshServerQueries(qc, queryKeys.developmentWorkspaces(event.data.workspace.projectId));
      void refreshCollaborations(qc, 'conversation', event.data.id);
      if (!event.data.busy) void qc.invalidateQueries({ queryKey: ['file-index', event.data.id] });
      await Promise.all([
        updateConversation(qc, event.data),
        qc.invalidateQueries({ queryKey: ['assistant-edits', event.data.id] }),
      ]);
      return;
    case ServerEventType.AssistantTranscript: {
      if (event.data.entries.some((e) => e.kind === TranscriptEntryKind.UserMessage))
        updateWorkbench(event.data.conversationId, { followed: false });
      const source = conversationTranscript(event.data.conversationId);
      if (event.data.entries.length) appendTranscript(qc, source, event.data.entries);
      if (event.data.refresh) void refreshServerQueries(qc, source.key);
      if (
        event.data.entries.some(
          (e) =>
            e.kind === TranscriptEntryKind.EntityRef ||
            ((e.kind === TranscriptEntryKind.ToolCall || e.kind === TranscriptEntryKind.ToolResult) &&
              specialistTool(e.data.tool)),
        )
      )
        void refreshCollaborations(qc, 'conversation', event.data.conversationId);
      if (event.data.entries.some((e) => e.kind === TranscriptEntryKind.ToolResult)) {
        const id = event.data.conversationId;
        await Promise.all([
          event.data.entries.some(
            (e) =>
              e.kind === TranscriptEntryKind.ToolResult && e.data.tool === 'todowrite' && e.data.status === 'completed',
          ) && refreshServerQueries(qc, queryKeys.assistantTodos(id)),
          qc.invalidateQueries({ queryKey: ['workspace', id] }),
          qc.invalidateQueries({ queryKey: ['context', 'assistant', id] }),
          qc.invalidateQueries({ queryKey: ['assistant-edits', id] }),
        ]);
      }
      // A file the assistant wrote shows as an attachment with its path on disk.
      if (event.data.entries.some((e) => e.kind === TranscriptEntryKind.Attachment)) {
        await refreshServerQueries(qc, queryKeys.assistantFiles(event.data.conversationId));
      }
      return;
    }
    case ServerEventType.KnowledgeUpdated:
      void refreshCollaborations(qc, 'knowledge_conversation', event.data.conversationId);
      return refreshKnowledge(qc);
    case ServerEventType.DeckUpdated:
      void refreshCollaborations(qc, 'deck', event.data.deckId);
      return refreshDecks(qc);
    case ServerEventType.DeckTemplatesUpdated:
      return qc.invalidateQueries({ queryKey: queryKeys.deckTemplates });
    case ServerEventType.DesignUpdated:
      void refreshCollaborations(qc, 'design', event.data.designId);
      await Promise.all([
        qc.invalidateQueries({ queryKey: queryKeys.knowledgeCitations }),
        qc.invalidateQueries({ queryKey: queryKeys.designs }),
        qc.invalidateQueries({ queryKey: queryKeys.knowledgeSourceOptions }),
      ]);
      return;
    case ServerEventType.GitReviewUpdated:
      void refreshCollaborations(qc, 'git_review', event.data.reviewId);
      return refreshGitReview(qc, event.data.projectId, event.data.reviewId);
    case ServerEventType.TeamAnalysisUpdated:
      return qc.invalidateQueries({ queryKey: queryKeys.team(event.data.projectId) });
    case ServerEventType.TeamScanUpdated:
      qc.setQueryData(queryKeys.teamScan(event.data.projectId), event.data);
      return;
    case ServerEventType.ScheduleUpdated:
      void refreshCollaborations(qc, 'schedule', event.data.scheduleId);
      await refreshSchedules(qc, event.data.scheduleId);
      return;
    case ServerEventType.InitiativeUpdated:
      void refreshCollaborations(qc, 'initiative', event.data.initiativeId);
      await refreshInitiatives(qc, event.data.initiativeId);
      return;
    case ServerEventType.PreviewUpdated:
      qc.setQueryData(queryKeys.preview(event.data.taskId), event.data);
      return;
    case ServerEventType.BrowserFrame:
      return appendFrame(qc, event.data);
    case ServerEventType.FunctionalTestUpdated:
      return qc.invalidateQueries({ queryKey: queryKeys.functionalTest(event.data.taskId) });
    case ServerEventType.BrowserTestUpdated:
      await Promise.all([
        qc.invalidateQueries({ queryKey: queryKeys.previewSessions(event.data.taskId) }),
        qc.invalidateQueries({ queryKey: queryKeys.browserTestActions(event.data.attemptId) }),
      ]);
      return;
    case ServerEventType.PersonalBrowserUpdated:
      return refreshServerQueries(qc, ['personal-browser']);
    case ServerEventType.BrowserTabUpdated:
      qc.setQueryData(queryKeys.userTab(event.data.tabId), event.data);
      return qc.invalidateQueries({ queryKey: queryKeys.userTabLogs(event.data.tabId) });
    case ServerEventType.AssistantBrowserUpdated:
      return qc.invalidateQueries({ queryKey: queryKeys.assistantBrowserControl(event.data.conversationId) });
    case ServerEventType.AssistantConfirmation:
      return 'input' in event.data
        ? updateConfirmation(qc, event.data)
        : refreshServerQueries(qc, queryKeys.assistantConfirmations(event.data.conversationId));
    // Requests of the assistant to the renderer, carried out by the shell (15 §6).
    case ServerEventType.AssistantNavigate:
      return useUiStore.getState().requestFromAssistant({ kind: 'navigate', target: event.data.target });
    case ServerEventType.AssistantOpenForm:
      return useUiStore
        .getState()
        .requestFromAssistant({ kind: 'form', form: event.data.form, values: event.data.values });
    case ServerEventType.AssistantRevealFile:
      return useUiStore.getState().requestFromAssistant({ kind: 'reveal', absolutePath: event.data.absolutePath });
    case ServerEventType.WorkbenchUpdated:
      return refreshServerQueries(qc, queryKeys.workbenchAll);
    case ServerEventType.WorkbenchReportDrafted:
      return setReportFailure(qc, event.data);
    case ServerEventType.WorkbenchReportFailed:
      setReportFailure(qc, event.data, event.data.error);
      return;
    case ServerEventType.AssistantExportDeck:
      return useUiStore
        .getState()
        .requestFromAssistant({ kind: 'export', deckId: event.data.deckId, format: event.data.format });
  }
}

/** Subscribes to `/api/v1/events`; EventSource reconnects by itself and sends `Last-Event-ID` (11 §11). */
export function useServerEvents(): void {
  const queryClient = useQueryClient();
  useEffect(() => {
    const companion = window.aw?.companion.surface === null ? undefined : connectCompanionEvents(queryClient);
    const source = new EventSource(`${API_PREFIX}/events?token=${encodeURIComponent(apiToken())}`);
    for (const { shape } of serverEventSchema.options) {
      const type = shape.type.value;
      source.addEventListener(type, (message) => {
        // The backend is a boundary: events are parsed with the shared schema.
        const event = serverEventSchema.parse({ type, data: JSON.parse(message.data) });
        companion?.event(event);
        void applyEvent(queryClient, event);
      });
    }
    source.addEventListener(ServerEventType.Resync, () => {
      void refreshServerQueries(queryClient);
      void companion?.resync();
    });
    return () => {
      source.close();
      companion?.close();
    };
  }, [queryClient]);
}
