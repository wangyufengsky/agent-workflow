import {
  type AssistantCommand,
  type AssistantConversationDTO,
  hostSkillName,
  type ModelEffort,
  PermissionMode,
  type SendAssistantMessageRequest,
} from '@aw/shared';
import { useMutationState, useQueryClient } from '@tanstack/react-query';
import { useNavigate, useRouter, useRouterState } from '@tanstack/react-router';
import { type RefObject, useLayoutEffect, useRef } from 'react';
import { create } from 'zustand';
import { queryKeys } from '../../api/query-keys.ts';
import { ROUTES } from '../../app/routes.ts';
import { useUiStore } from '../../state/ui.store.ts';
import type { AttachmentDraft } from '../attachments/use-attachment-draft.ts';
import { setSelected } from '../ssh/servers.queries.ts';
import { conversationsQuery, useCreateConversation, useSendMessage } from './assistant.queries.ts';
import { useAssistantPage } from './assistant-page.ts';
import { followReply, originalSession } from './reading-position.ts';
import { draftServers, selectedWork, updateWorkbench, workspaceFiles } from './workspace-state.ts';

/** 正文和侧栏共享未发出的会话选项。切到另一个项目时不能沿用原项目的授权。 */
type DraftOptions = { modelPreference?: ModelEffort | null; permissionMode?: PermissionMode };
const useDraftPreferences = create<Record<string, DraftOptions | undefined>>(() => ({}));
function saveDraft(key: string, patch: DraftOptions) {
  useDraftPreferences.setState((s) => ({ [key]: { ...s[key], ...patch } }));
}
export function useDraftPreference(projectId: string | null) {
  const key = projectId ?? '';
  const draft = useDraftPreferences((s) => s[key]?.modelPreference ?? null);
  return [draft, (modelPreference: ModelEffort | null) => saveDraft(key, { modelPreference })] as const;
}
export function useDraftPermission(projectId: string | null) {
  const key = projectId ?? '';
  const mode = useDraftPreferences((s) => s[key]?.permissionMode ?? PermissionMode.Ask);
  return [mode, (permissionMode: PermissionMode) => saveDraft(key, { permissionMode })] as const;
}

export function assistantDraftId(c: AssistantConversationDTO | undefined, projectId: string | null) {
  return c?.id ?? `new:${projectId ?? ''}`;
}

export function composerSubmission(
  input: RefObject<HTMLTextAreaElement | null>,
  files: AttachmentDraft,
  skillIds: string[],
  clearText: (key?: string) => void,
  clearSkills: (key?: string) => void,
): ComposerSubmission {
  return {
    attachmentIds: files.ids,
    attachmentsBlocked: files.blocked,
    skillIds,
    onAccepted(newId) {
      const editor = input.current;
      if (newId && editor && document.activeElement === editor)
        updateWorkbench(newId, { composerSelection: [editor.selectionStart, editor.selectionEnd] });
      clearText(newId && `assistant:${newId}`);
      files.accepted(newId);
      clearSkills(newId);
    },
  };
}

export type ComposerSubmission = {
  attachmentIds: string[];
  attachmentsBlocked: boolean;
  skillIds: string[];
  onAccepted: (newId?: string) => void;
};
type AskOptions = Partial<ComposerSubmission> & {
  command?: AssistantCommand;
  delivery?: Pick<SendAssistantMessageRequest, 'delivery' | 'deliverySource'>;
};

/** 创建和发送共用一次提交。只有仍在看原草稿的输入框才跟随回复。 */
export function useAsk(
  conversation: AssistantConversationDTO | undefined,
  projectId: string | null = null,
  enabled = true,
) {
  const page = useAssistantPage();
  const onDesktop = window.location.pathname === '/companion';
  const onHome = useRouterState({ select: (s) => s.location.pathname === ROUTES.home });
  const router = useRouter();
  const navigate = useNavigate();
  const create = useCreateConversation();
  const cache = useQueryClient();
  const draftId = assistantDraftId(conversation, projectId);
  const send = useSendMessage(draftId);
  const pending = useMutationState({
    filters: { mutationKey: queryKeys.assistantSend, status: 'pending' },
    select: (m) => m.options.mutationKey?.[1],
  });
  // 切项目、切换为任务或离开后再回来，属于另一次编辑，不能继续沿用旧的跳转或重发目标。
  const editor = useRef<{
    draftId: string;
    retry?: { id: string; options: DraftOptions | undefined; servers?: ReturnType<typeof draftServers> };
  } | null>(null);
  useLayoutEffect(() => {
    editor.current = enabled ? { draftId } : null;
    return () => {
      editor.current = null;
    };
  }, [draftId, enabled]);

  function ask(text: string, { attachmentIds = [], skillIds = [], onAccepted, command, delivery }: AskOptions = {}) {
    const key = projectId ?? '';
    const options = useDraftPreferences.getState()[key];
    const origin = editor.current;
    const refs = workspaceFiles(draftId);
    const work = selectedWork(draftId);
    const servers = draftServers(draftId);
    const recipient = useUiStore.getState().assistantRecipient;

    // 首发还在等待时，用户也可以在会话列表中删除或归档刚建好的目标。
    function available(id: string) {
      return cache.getQueryData(conversationsQuery.queryKey)?.some((c) => c.id === id && !c.archived);
    }
    async function createChat() {
      if (origin?.retry && origin.retry.options === options && available(origin.retry.id)) return origin.retry.id;
      const target = await create.mutateAsync({
        projectId,
        permissionMode: options?.permissionMode ?? PermissionMode.Ask,
        modelPreference: options?.modelPreference ?? null,
      });
      if (origin) origin.retry = { id: target.id, options };
      return target.id;
    }

    async function createTarget() {
      const id = await createChat();
      const retry = origin?.retry;
      for (const old of retry?.servers ?? []) if (!servers.includes(old)) await setSelected(id, old, false);
      if (retry) retry.servers = servers;
      for (const server of servers) await setSelected(id, server, true);
      return id;
    }
    function accepted(target: AssistantConversationDTO) {
      const ui = useUiStore.getState();
      const sameOptions = useDraftPreferences.getState()[key] === options;
      const follow =
        (conversation || (sameOptions && available(target.id))) &&
        origin &&
        origin === editor.current &&
        ui.assistantRecipient === recipient &&
        (recipient
          ? ui.assistantOpen && recipient.id === draftId
          : onHome
            ? router.state.location.pathname === ROUTES.home && !ui.assistantOpen
            : onDesktop || ui.assistantOpen);
      const newId = follow && !conversation ? target.id : undefined;
      if (!conversation && servers.length)
        updateWorkbench(draftId, { sshDraft: draftServers(draftId).filter((s) => !servers.includes(s)) });
      if (origin) delete origin.retry;
      if (!conversation && sameOptions) useDraftPreferences.setState({ [key]: undefined });
      const workRefs = selectedWork(draftId).filter((w) => !work.includes(w));
      const remaining = workspaceFiles(draftId).filter((ref) => !refs.includes(ref));
      if (work.length || refs.length || (newId && workRefs.length))
        updateWorkbench(draftId, { workRefs: newId ? [] : workRefs, refs: remaining });
      if (newId && workRefs.length) updateWorkbench(newId, { workRefs });
      onAccepted?.(newId);
      if (!follow) return;
      followReply(target.id);
      if (recipient) {
        if (newId) useUiStore.setState({ assistantRecipient: { id: newId } });
        return;
      }
      useUiStore.setState({ activeConversationId: target.id });
      if (onHome && !conversation)
        void navigate({ to: ROUTES.home, search: (s) => ({ projectId: s.projectId, ...originalSession(target) }) });
    }

    const fixed = skillIds.filter((id) => !hostSkillName(id));
    const hostSkillNames = skillIds.flatMap((id) => hostSkillName(id) ?? []);
    send.mutate({
      id: conversation?.id ?? createTarget,
      onAccepted: accepted,
      text,
      context: page,
      ...(work.length && { workRefs: work.map((w) => w.ref) }),
      ...(refs.length && { workspaceFiles: refs }),
      ...(command && { command }),
      ...delivery,
      ...(fixed.length && { skillIds: fixed }),
      ...(hostSkillNames.length && { hostSkillNames }),
      ...(attachmentIds.length && { attachmentIds }),
    });
  }
  return { ask, isPending: pending.includes(draftId), error: send.error, reset: send.reset };
}
