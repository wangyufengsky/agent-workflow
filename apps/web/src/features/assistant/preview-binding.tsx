import {
  AssistantBrowserMode,
  controlAssistantBrowserOp,
  getAssistantBrowserControlOp,
  handoffAssistantBrowserOp,
} from '@aw/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRouterState } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import { callOperation } from '../../api/client.ts';
import { queryKeys } from '../../api/query-keys.ts';
import { ROUTES } from '../../app/routes.ts';
import { Button } from '../../components/button.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { ASSISTANT_BROWSER_COPY as C } from '../../copy/assistant.ts';
import { TABS_COPY } from '../../copy/workspace-tabs.ts';
import { useUiStore } from '../../state/ui.store.ts';
import { conversationsQuery, PREVIEW_BINDING_SCOPE, useBindPreview } from './assistant.queries.ts';
import { BrowserActivityDrawer } from './browser-activity-drawer.tsx';
import { useWorkbench } from './workspace-state.ts';

function useSelectedConversation() {
  const conversations = useQuery(conversationsQuery);
  const selected = useUiStore((s) => s.activeConversationId);
  return (conversations.data?.find((conversation) => conversation.id === selected) ?? conversations.data?.[0])?.id;
}

/** 路由或对话切换即更新关联；助手浮层隐藏原生视图但不改变当前预览。 */
export function PreviewBinding() {
  const id = useSelectedConversation();
  const preview = useUiStore((s) => s.activePreview);
  const { mutate, error } = useBindPreview();
  const owner = useRouterState({
    select: (s) => (s.location.pathname === ROUTES.home ? s.location.search.conversation : undefined),
  });
  const view = useWorkbench(owner ?? '');
  const retained =
    preview?.hidden && owner === id && view.tabs.some((tab) => tab.kind === 'preview' && tab.id === preview.taskId);
  // 只有离开对话才清理旧所有者。切换可见性时先解绑会撤销已经授予的控制权。
  useEffect(() => {
    if (id !== undefined) return () => mutate({ id, preview: null });
  }, [id, mutate]);
  useEffect(() => {
    if (preview?.hidden && !retained) {
      useUiStore.getState().setActivePreview(null);
      return;
    }
    if (id !== undefined) mutate({ id, preview });
  }, [id, preview, retained, mutate]);
  return error === null ? null : <ErrorState error={error} />;
}

export function PreviewControl({ taskId, tabId }: { taskId: string; tabId: string }) {
  const id = useSelectedConversation();
  return id === undefined ? null : (
    <BrowserControlButton key={`${id}:${tabId}`} id={id} taskId={taskId} tabId={tabId} />
  );
}

function BrowserControlButton({ id, taskId, tabId }: { id: string; taskId: string; tabId: string }) {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const queryKey = [...queryKeys.assistantBrowserControl(id), tabId];
  const info = useQuery({ queryKey, queryFn: () => callOperation(getAssistantBrowserControlOp, { id, tabId }) });
  const mode = info.data?.mode ?? AssistantBrowserMode.Off;
  const control = useMutation({
    scope: PREVIEW_BINDING_SCOPE,
    mutationFn: async (action: 'enable' | 'stop' | 'take' | 'return') => {
      const selected = useUiStore.getState().activePreview;
      // 用户点停止后立即切到别的材料，排在关联更新后的撤销仍应生效。
      if (selected?.tabId !== tabId || selected.taskId !== taskId || (selected.hidden && action !== 'stop')) return;
      if (action === 'enable' || action === 'stop') {
        await callOperation(controlAssistantBrowserOp, { id, tabId, enabled: action === 'enable' });
      } else {
        await callOperation(handoffAssistantBrowserOp, { id, tabId, manual: action === 'take' });
      }
    },
    onSuccess: () => qc.invalidateQueries({ queryKey }),
  });
  const disabled = info.isPending || control.isPending;
  return (
    <>
      {mode === AssistantBrowserMode.Off ? (
        <Button
          size="sm"
          type="button"
          disabled={disabled}
          title={C.enableHelp}
          onClick={() => control.mutate('enable')}
        >
          {C.enable}
        </Button>
      ) : (
        <>
          <strong>{TABS_COPY.live}</strong>
          <span className="hint" aria-live="polite">
            {mode === AssistantBrowserMode.Assistant ? C.active : C.manual}
            {info.data?.action && ` · ${C.kinds[info.data.action]}`}
          </span>
          <Button
            size="sm"
            type="button"
            disabled={disabled}
            title={C.takeHelp}
            onClick={() => control.mutate(mode === AssistantBrowserMode.Assistant ? 'take' : 'return')}
          >
            {mode === AssistantBrowserMode.Assistant ? C.take : C.giveBack}
          </Button>
          <Button size="sm" type="button" variant="ghost" disabled={disabled} onClick={() => control.mutate('stop')}>
            {C.stop}
          </Button>
        </>
      )}
      <Button size="sm" type="button" variant="ghost" onClick={() => setOpen(true)}>
        {C.history}
      </Button>
      <BrowserActivityDrawer open={open} onOpenChange={setOpen} activity={info.data?.activity ?? []} />
      {info.isError && <ErrorState error={info.error} onRetry={() => void info.refetch()} />}
      {control.isError && <ErrorState error={control.error} />}
    </>
  );
}
