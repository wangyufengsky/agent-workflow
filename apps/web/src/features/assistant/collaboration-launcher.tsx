import type { AssistantConversationDTO } from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useRef } from 'react';
import { ROUTES } from '../../app/routes.ts';
import { useTextDraft } from '../../state/use-text-draft.ts';
import { conversationsQuery, useCreateConversation } from './assistant.queries.ts';
import { MaterialForm } from './collaboration-materials.tsx';
import { TransferDialog } from './task-transfer.tsx';
import { useTransferRequest, useWorkOpener, type WorkRequest } from './transfer-request.ts';
import { openWorkspaceTab } from './workspace-state.ts';

function Launcher({ request }: { request: WorkRequest }) {
  const conversation = useQuery(conversationsQuery).data?.find((c) => c.id === request.id);
  const { kind, projectId, seq } = request;
  const [draft] = useTextDraft('assistant:' + (request.id ?? 'new:' + (projectId ?? '')));
  const text = request.text ?? draft;
  const create = useCreateConversation();
  const owner = useRef(conversation);
  const navigate = useNavigate();
  const opener = useWorkOpener(request.opener);
  // 首次提交才创建主对话。一次提交失败后重新核对仍沿用同一个来源。
  async function ensureConversation(selected?: string | null): Promise<AssistantConversationDTO> {
    if (!owner.current) owner.current = await create.mutateAsync({ projectId: selected ?? null });
    return owner.current;
  }
  function close() {
    if (useTransferRequest.getState().request !== request) return false;
    useTransferRequest.setState({ request: null });
    return true;
  }
  function started() {
    if (!close()) return;
    opener.current = null;
    if (owner.current && (!request.id || window.location.pathname !== ROUTES.home))
      void navigate({ to: ROUTES.home, search: { conversation: owner.current.id } });
  }
  if (kind === 'task')
    return (
      <TransferDialog
        conversation={conversation}
        projectId={projectId}
        seq={seq}
        text={text}
        ensureConversation={ensureConversation}
        close={close}
        started={(task) => {
          if (owner.current) openWorkspaceTab(owner.current.id, { kind, id: task.id, title: task.title });
          started();
        }}
      />
    );
  return (
    <MaterialForm
      kind={kind}
      conversation={conversation}
      projectId={projectId}
      seq={seq}
      text={text}
      ensureConversation={ensureConversation}
      close={close}
      started={started}
    />
  );
}
export function CollaborationLauncher() {
  const request = useTransferRequest((s) => s.request);
  return request && <Launcher request={request} />;
}
