import {
  type AssistantCommand,
  type AssistantConversationDTO,
  type ModelEffort,
  PermissionMode,
  type SendAssistantMessageRequest,
} from '@aw/shared';
import { useNavigate, useRouter, useRouterState } from '@tanstack/react-router';
import { useRef } from 'react';
import { create } from 'zustand';
import { ROUTES } from '../../app/routes.ts';
import { useUiStore } from '../../state/ui.store.ts';
import { useCreateConversation, useSendMessage } from './assistant.queries.ts';
import { useAssistantPage } from './assistant-page.ts';
import { originalSession } from './reading-position.ts';
import { updateWorkbench, workspaceFiles } from './workspace-state.ts';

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

/**
 * Sends a message with the page the user is on (15 §2) and shows its conversation: on the home page the page itself
 * shows it (`/?conversation=`, D112), elsewhere the panel does. It goes to `conversation`, or to a new one when that
 * is undefined. The composers, the welcome suggestions and the home page share it.
 */
export function useAsk() {
  const page = useAssistantPage();
  const onDesktop = window.location.pathname === '/companion';
  const onHome = useRouterState({ select: (s) => s.location.pathname === ROUTES.home });
  const router = useRouter();
  const navigate = useNavigate();
  const create = useCreateConversation();
  const send = useSendMessage();
  const draftTarget = useRef<AssistantConversationDTO | undefined>(undefined);

  const sendTo = (
    target: AssistantConversationDTO,
    text: string,
    attachmentIds: readonly string[],
    skillIds: readonly string[],
    onSent?: () => void,
    command?: AssistantCommand,
    delivery?: Pick<SendAssistantMessageRequest, 'delivery' | 'deliverySource'>,
  ) => {
    const refs = workspaceFiles(target.id);
    const message = {
      id: target.id,
      text,
      context: page,
      ...(refs.length ? { workspaceFiles: refs } : {}),
      ...(command ? { command } : {}),
      ...delivery,
      ...(skillIds.length === 0 ? {} : { skillIds: [...skillIds] }),
      ...(attachmentIds.length === 0 ? {} : { attachmentIds: [...attachmentIds] }),
    };
    const sent = () => {
      if (draftTarget.current) useDraftPreferences.setState({ [target.projectId ?? '']: undefined });
      draftTarget.current = undefined;
      if (refs.length)
        updateWorkbench(target.id, { refs: workspaceFiles(target.id).filter((ref) => !refs.includes(ref)) });
      onSent?.();
    };
    if (onHome) {
      // Only once the message is accepted: the input that sent it keeps the text and shows why it was not.
      send.mutate(message, {
        onSuccess: () => {
          sent();
          useUiStore.setState({ activeConversationId: target.id });
          // The assistant's `open_page` / `open_form` SSE event may already have navigated (or opened the panel via
          // `followAssistant` while a lazy route is loading) before this HTTP response settles; stay out of its way.
          if (router.state.location.pathname === ROUTES.home && !useUiStore.getState().assistantOpen) {
            void navigate({ to: ROUTES.home, search: (s) => ({ projectId: s.projectId, ...originalSession(target) }) });
          }
        },
      });
      return;
    }
    send.mutate(message, {
      onSuccess: () => {
        sent();
        useUiStore.setState({ assistantOpen: !onDesktop, activeConversationId: target.id });
      },
    });
  };
  /** `attachmentIds`: files sent with the message (30 §2). */
  const ask = (
    text: string,
    conversation: AssistantConversationDTO | undefined,
    onSent?: () => void,
    attachmentIds: readonly string[] = [],
    projectId: string | null = null,
    skillIds: readonly string[] = [],
    permissionMode: PermissionMode = PermissionMode.Ask,
    command?: AssistantCommand,
  ) => {
    const modelPreference = useDraftPreferences.getState()[projectId ?? '']?.modelPreference ?? null;
    if (conversation !== undefined) sendTo(conversation, text, attachmentIds, skillIds, onSent, command);
    else if (
      draftTarget.current?.projectId === projectId &&
      draftTarget.current?.permissionMode === permissionMode &&
      draftTarget.current.modelPreference?.model === modelPreference?.model &&
      draftTarget.current.modelPreference?.variant === modelPreference?.variant
    )
      sendTo(draftTarget.current, text, attachmentIds, skillIds, onSent, command);
    else
      create.mutate(
        { projectId, permissionMode, modelPreference },
        {
          onSuccess: (c) => {
            draftTarget.current = c;
            sendTo(c, text, attachmentIds, skillIds, onSent, command);
          },
        },
      );
  };
  return {
    ask,
    sendTo,
    isPending: create.isPending || send.isPending,
    error: create.isError ? create.error : send.isError ? send.error : null,
  };
}
