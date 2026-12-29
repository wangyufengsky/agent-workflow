import {
  type AssistantConversationDTO,
  closeAssistantTerminalOp,
  createAssistantTerminalOp,
  listAssistantTerminalsOp,
  updateAssistantTerminalOp,
  writeAssistantTerminalOp,
} from '@aw/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { callOperation } from '../../api/client.ts';
import { queryKeys } from '../../api/query-keys.ts';
import { Button } from '../../components/button.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { TERMINAL_COPY as C } from '../../copy/terminal.ts';
import s from '../terminal/terminal.module.css';
import { TerminalSurface } from '../terminal/terminal-surface.tsx';
import { closeTab, currentTab, openWorkspaceTab, tabKey, useWorkbench } from './workspace-state.ts';

type Props = {
  conversation: AssistantConversationDTO;
  list: ReturnType<typeof useTerminals>;
  onClose: () => void;
  onAttach: (file: File) => void;
  onSendText: (text: string) => void;
};
export function useTerminals(id: string, activeId: string | undefined, enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.assistantTerminals(id, activeId),
    enabled,
    queryFn: async () => (await callOperation(listAssistantTerminalsOp, { id, activeId })).items,
  });
}

export function TerminalPanel(props: Props) {
  const {
    list,
    conversation: { id },
  } = props;
  const client = useQueryClient();
  const [version, reload] = useState(0);
  const view = useWorkbench(id);
  const current = currentTab(view);
  const select = (terminalId: string) => openWorkspaceTab(id, { kind: 'terminal', id: terminalId });
  const start = useMutation({
    mutationFn: () => callOperation(createAssistantTerminalOp, { id }),
    onSuccess: async (t) => {
      select(t.id);
      await client.invalidateQueries({ queryKey: queryKeys.assistantTerminals(id) });
    },
  });
  // 只处理本次目录跳转。普通新标签没有终端 ID，仍须保留选择和新建入口。
  const workspaceId = props.conversation.workspace?.id;
  useEffect(() => {
    if (current?.kind !== 'terminal' || !current.selectRunning || list.isFetching || !list.isSuccess || start.isPending)
      return;
    const running = list.data.filter((t) => t.running && t.workspaceId === workspaceId);
    openWorkspaceTab(
      id,
      running.length === 1 && running[0]
        ? { kind: 'terminal', id: running[0].id }
        : { kind: 'terminal', selectRunning: false },
    );
  }, [current, id, list.data, list.isFetching, list.isSuccess, start.isPending, workspaceId]);
  const active = current?.kind === 'terminal' ? list.data?.find((t) => t.id === current.id) : undefined;
  const ref = { id, terminalId: active?.id ?? '' };
  const add = (
    <Button size="sm" pending={start.isPending} onClick={() => start.mutate()}>
      {C.new}
    </Button>
  );
  return (
    <section className={s.panel} aria-label={C.title}>
      <div className={s.row}>
        <strong>{C.title}</strong>
        <span className="grow" />
        {active &&
          list.data
            ?.filter((t) => !view.tabs.some((tab) => tab.kind === 'terminal' && tab.id === t.id))
            .map((t) => (
              <Button key={t.id} size="sm" onClick={() => select(t.id)}>
                {t.title}
              </Button>
            ))}
        {active && add}
        <Button variant="ghost" size="sm" onClick={props.onClose}>
          {C.collapse}
        </Button>
      </div>
      {(list.error || start.error) && (
        <ErrorState error={list.error ?? start.error} onRetry={() => void list.refetch()} />
      )}
      {active ? (
        <TerminalSurface
          key={active.id + version}
          terminal={active}
          retry={() => reload(version + 1)}
          onAttach={props.onAttach}
          onSendText={props.onSendText}
          font={current?.kind === 'terminal' ? (current.font ?? 13) : 13}
          onFont={(font) => openWorkspaceTab(id, { kind: 'terminal', id: active.id, font })}
          path={`/assistant/conversations/${encodeURIComponent(id)}/terminals/${encodeURIComponent(active.id)}/output`}
          actions={{
            refresh: () => client.invalidateQueries({ queryKey: queryKeys.assistantTerminals(id) }),
            write: (data) => callOperation(writeAssistantTerminalOp, { ...ref, data }),
            update: (fields) => callOperation(updateAssistantTerminalOp, { ...ref, ...fields }),
            close: async () => {
              await callOperation(closeAssistantTerminalOp, ref);
              closeTab(id, tabKey({ kind: 'terminal', id: active.id }));
            },
          }}
        />
      ) : list.data ? (
        <div className={s.empty}>
          <small>{current?.kind === 'terminal' && current.id ? C.unavailable : C.empty}</small>
          {list.data.map((t) => (
            <Button key={t.id} onClick={() => select(t.id)}>
              {t.title}
            </Button>
          ))}
          {add}
        </div>
      ) : list.isPending ? (
        <span role="status">{C.loading}</span>
      ) : null}
    </section>
  );
}
