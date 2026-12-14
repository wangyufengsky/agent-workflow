import {
  type AssistantConversationDTO,
  type DevelopmentDelivery,
  type DevelopmentSuggestion,
  PermissionMode,
  DevelopmentRole as Role,
  type TranscriptEntry,
  type TranscriptEntryKind,
} from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Button } from '../../components/button.tsx';
import { Dialog } from '../../components/dialog.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { COMMON_COPY } from '../../copy/common.ts';
import { DIRECT_COPY as C, DEVELOPMENT_COPY } from '../../copy/development.ts';
import { useUpdateConversation } from './assistant.queries.ts';
import s from './development.module.css';
import { useDelivery } from './development-delivery.tsx';
import { WorkspaceDialog } from './development-workspaces.tsx';
import { startWork } from './transfer-request.ts';
import { useAsk, useDraftPreference } from './use-ask.ts';
import { changesQuery, type DevelopmentConversation, inWorkspace } from './workspace-state.ts';

type Mode = 'auto' | 'task' | typeof Role.Readonly | typeof Role.Build;
type SendOptions = {
  permissionMode?: PermissionMode | undefined;
  attachments?: readonly string[] | undefined;
  skills?: readonly string[] | undefined;
  sent?: (() => void) | undefined;
  fromSuggestion?: boolean;
};
type Request = {
  role: Role;
  text: string;
  permissionMode: PermissionMode;
  send: (target: AssistantConversationDTO, delivery?: DevelopmentDelivery) => void;
};

function ContinueDialog({
  conversation,
  request,
  close,
  commit,
}: {
  conversation: DevelopmentConversation;
  request: Request;
  close: () => void;
  commit: boolean;
}) {
  const status = useQuery(changesQuery(conversation));
  const branch = status.data?.branch ?? null;
  const delivery = useDelivery(branch, null, commit ? 'commit' : 'local');
  return (
    <Dialog
      open
      title={C.confirm}
      onOpenChange={close}
      footer={
        <>
          <Button onClick={close}>{COMMON_COPY.cancel}</Button>
          <Button
            variant="primary"
            disabled={!delivery.value || !status.data || conversation.busy}
            onClick={() => {
              request.send(conversation, delivery.value);
              close();
            }}
          >
            {commit ? C.commit : C.start}
          </Button>
        </>
      }
    >
      <div className={s.content}>
        <pre className={s.files}>{request.text}</pre>
        <code>{conversation.workspace.directory}</code>
        {status.isError && <ErrorState error={status.error} onRetry={() => void status.refetch()} />}
        {status.data && (
          <strong>
            {branch ?? DEVELOPMENT_COPY.detached} · {DEVELOPMENT_COPY.dirty(status.data.files.length)}
          </strong>
        )}
        {delivery.fields}
      </div>
    </Dialog>
  );
}

/** 主输入框、侧栏和建议卡共用发送流程。确认前不创建对话、分支或任务。 */
export function useDevelopment(
  conversation: AssistantConversationDTO | undefined,
  projectId: string | null,
  commit = false,
) {
  const chat = useAsk();
  const [preference] = useDraftPreference(projectId);
  const update = useUpdateConversation();
  const key = conversation?.id ?? projectId;
  const [selection, select] = useState<{ key: string | null; mode: Mode }>();
  const mode = selection?.key === key ? selection.mode : 'auto';
  const [request, setRequest] = useState<Request>();
  const close = () => setRequest(undefined);
  function start(
    role: Role,
    text: string,
    {
      permissionMode = conversation?.permissionMode ?? PermissionMode.Ask,
      attachments = [],
      skills = [],
      sent,
      fromSuggestion,
    }: SendOptions = {},
  ) {
    const send = (target: AssistantConversationDTO, delivery?: DevelopmentDelivery) => {
      const withoutContext = fromSuggestion && conversation?.id !== target.id && !target.continuation;
      const submit = (c: AssistantConversationDTO) =>
        chat.sendTo(
          c,
          text,
          withoutContext ? [] : attachments,
          withoutContext ? [] : skills,
          () => {
            select(undefined);
            sent?.();
          },
          undefined,
          delivery,
        );
      if (target.agent?.role === role) submit(target);
      else update.mutate({ id: target.id, agentId: role }, { onSuccess: submit });
    };
    if (conversation?.workspace && role !== Role.Build) send(conversation);
    else setRequest({ role, text, permissionMode, send });
  }
  function ask(...args: Parameters<typeof chat.ask>) {
    const [text, source, sent, attachments, project, skills, permission, command] = args;
    if (mode === 'auto' || command) return chat.ask(...args);
    if (mode === 'task') {
      select(undefined);
      return startWork({
        kind: 'task',
        id: source?.id,
        projectId: source ? source.projectId : (project ?? null),
        text,
      });
    }
    start(mode, text, { permissionMode: permission, attachments, skills, sent });
  }
  return {
    ask,
    start,
    isPending: chat.isPending || update.isPending,
    error: update.error ?? chat.error,
    control: (
      <select
        className={s.mode}
        aria-label={C.mode}
        value={mode}
        disabled={conversation?.busy || chat.isPending || update.isPending}
        onChange={(e) => select({ key, mode: e.target.value as Mode })}
      >
        {(['auto', Role.Readonly, Role.Build, 'task'] as const).map((value) => (
          <option key={value} value={value}>
            {C[value]}
          </option>
        ))}
      </select>
    ),
    dialog:
      request &&
      (inWorkspace(conversation) ? (
        <ContinueDialog conversation={conversation} request={request} commit={commit} close={close} />
      ) : (
        <WorkspaceDialog
          source={conversation}
          agentId={request.role}
          initialProjectId={projectId}
          launch={{ ...request, modelPreference: conversation ? conversation.modelPreference : preference }}
          close={close}
        />
      )),
  };
}

export function DevelopmentProposal({
  conversation,
  suggestion,
  seq,
  user,
}: {
  conversation: AssistantConversationDTO;
  suggestion: DevelopmentSuggestion;
  seq: number;
  user: Extract<TranscriptEntry, { kind: typeof TranscriptEntryKind.UserMessage }>['data'] | undefined;
}) {
  const action = useDevelopment(conversation, conversation.projectId);
  const { requirement, reason, recommendation } = suggestion;
  const start = (role: Role) =>
    action.start(role, requirement, {
      fromSuggestion: true,
      attachments: user?.attachments?.map((a) => a.id),
      skills: user?.skills?.map((s) => s.id),
    });
  const direct = recommendation === 'direct';
  const disabled = conversation.busy || action.isPending;
  return (
    <section className={s.block}>
      <strong>{C.suggest(direct ? C.build : C.task)}</strong>
      <span>{reason}</span>
      <span>{requirement}</span>
      <div className={s.row}>
        <Button
          size="sm"
          variant={direct ? 'primary' : 'secondary'}
          disabled={disabled}
          onClick={() => start(Role.Build)}
        >
          {C.build}
        </Button>
        <Button
          size="sm"
          variant={direct ? 'secondary' : 'primary'}
          disabled={disabled}
          onClick={() =>
            startWork({ kind: 'task', id: conversation.id, projectId: conversation.projectId, text: requirement, seq })
          }
        >
          {C.task}
        </Button>
        <Button size="sm" disabled={disabled} onClick={() => start(Role.Plan)}>
          {C.plan}
        </Button>
      </div>
      {action.dialog}
      {action.error && <ErrorState error={action.error} />}
    </section>
  );
}
