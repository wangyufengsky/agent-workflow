import {
  API_PREFIX,
  type AssistantConversationDTO,
  type AssistantTerminalDTO,
  closeAssistantTerminalOp,
  createAssistantTerminalOp,
  errorResponseSchema,
  listAssistantTerminalsOp,
  StatusTone,
  updateAssistantTerminalOp,
  writeAssistantTerminalOp,
} from '@aw/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Terminal } from '@xterm/xterm';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, apiToken, callOperation } from '../../api/client.ts';
import { queryKeys } from '../../api/query-keys.ts';
import { Button } from '../../components/button.tsx';
import { Dialog } from '../../components/dialog.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { toast } from '../../components/toast.tsx';
import { TERMINAL_COPY as C } from '../../copy/terminal.ts';
import s from './terminal.module.css';
import { closeTab, currentTab, openWorkspaceTab, tabKey, useWorkbench } from './workspace-state.ts';
import '@xterm/xterm/css/xterm.css';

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
        <TerminalView retry={() => reload(version + 1)} key={active.id + version} {...props} terminal={active} />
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

function TerminalView({
  terminal: t,
  onAttach,
  onSendText,
  retry,
}: Props & { terminal: AssistantTerminalDTO; retry: () => void }) {
  const terminalId = t.id,
    id = t.conversationId;
  const client = useQueryClient();
  const container = useRef<HTMLDivElement>(null);
  const screen = useRef<Terminal | null>(null);
  const selectedTab = currentTab(useWorkbench(id));
  const font = selectedTab?.kind === 'terminal' ? (selectedTab.font ?? 13) : 13;
  const [selected, changeSelection] = useState(false);
  const [reportedDirectory, report] = useState<string>();
  const submission = useRef<'idle' | 'submitted' | 'line'>('idle');
  const [modal, show] = useState<'close' | 'rename' | 'command' | 'snippet'>();
  const [value, setValue] = useState('');
  const [failure, fail] = useState<unknown>();
  const currentFont = useRef(font);
  const queue = useRef(Promise.resolve());
  // 按顺序发送按键，不把输入放入 React Query 的缓存。
  const send = useCallback(
    (data: string) => {
      queue.current = queue.current
        .then(() => {
          if (/[\r\n]/u.test(data)) submission.current = 'submitted';
          return callOperation(writeAssistantTerminalOp, { id, terminalId, data });
        })
        .catch((error) => fail(error));
    },
    [id, terminalId],
  );
  const action = useMutation({
    mutationFn: async () => {
      if (modal === 'close') await callOperation(closeAssistantTerminalOp, { id, terminalId });
      if (modal === 'rename') await callOperation(updateAssistantTerminalOp, { id, terminalId, title: value });
      if (modal === 'snippet') onAttach(new File([value], C.snippet, { type: 'text/plain' }));
    },
    onSuccess: async () => {
      if (modal === 'close') closeTab(id, tabKey({ kind: 'terminal', id: terminalId }));
      await client.invalidateQueries({ queryKey: queryKeys.assistantTerminals(id) });
      show(undefined);
      setValue('');
    },
  });
  function open(kind: typeof modal, initial = '') {
    action.reset();
    setValue(initial);
    show(kind);
  }
  async function copy(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      toast(C.copied);
    } catch {
      toast(C.clipboardError, StatusTone.Danger);
    }
  }
  async function paste() {
    try {
      screen.current?.paste(await navigator.clipboard.readText());
      screen.current?.focus();
    } catch {
      toast(C.clipboardError, StatusTone.Danger);
    }
  }
  const resize = useRef<() => void>(() => {});
  useEffect(() => {
    const ctrl = new AbortController();
    const { signal } = ctrl;
    let observer: ResizeObserver | undefined;
    async function connect() {
      const [{ Terminal }, { FitAddon }] = await Promise.all([import('@xterm/xterm'), import('@xterm/addon-fit')]);
      const host = container.current;
      if (signal.aborted || !host) return;
      const theme = getComputedStyle(host);
      const term = new Terminal({
        fontSize: currentFont.current,
        cursorBlink: true,
        theme: {
          background: theme.getPropertyValue('--raised').trim(),
          foreground: theme.getPropertyValue('--ink').trim(),
          cursor: theme.getPropertyValue('--ink').trim(),
        },
      });
      const fit = new FitAddon();
      term.loadAddon(fit);
      term.open(host);
      screen.current = term;
      term.onSelectionChange(() => changeSelection(term.hasSelection()));
      if (t.running) {
        term.onData(send);
        // 提交后只在下一行可见时更新目录，避免构建日志每输出一行就启动一次系统查询。
        term.onLineFeed(() => {
          if (submission.current === 'submitted') submission.current = 'line';
        });
        term.onWriteParsed(() => {
          if (submission.current === 'line' && term.buffer.active.cursorX > 0) {
            submission.current = 'idle';
            void client.invalidateQueries({ queryKey: queryKeys.assistantTerminals(id) });
          }
        });
        term.parser.registerOscHandler(7, (value) => {
          const url = URL.parse(value);
          if (url?.protocol !== 'file:') return false;
          try {
            report(decodeURIComponent(url.pathname).replace(/^\/(?=[A-Za-z]:\/)/u, ''));
            return true;
          } catch {
            // 忽略无法解码的终端路径报告。
            return false;
          }
        });
        term.onResize((size) => void callOperation(updateAssistantTerminalOp, { id, terminalId, size }).catch(fail));
      }
      resize.current = () => fit.fit();
      observer = new ResizeObserver(() => fit.fit());
      observer.observe(host);
      fit.fit();
      term.focus();
      const url =
        API_PREFIX +
        '/assistant/conversations/' +
        encodeURIComponent(id) +
        '/terminals/' +
        encodeURIComponent(terminalId) +
        '/output';
      const res = await fetch(url, { headers: { Authorization: 'Bearer ' + apiToken() }, signal });
      if (!res.ok) throw new ApiError(res.status, errorResponseSchema.parse(await res.json()).error);
      if (!res.body) throw new Error('No terminal output');
      const reader = res.body.getReader();
      while (!signal.aborted) {
        const chunk = await reader.read();
        if (chunk.done) break;
        term.write(chunk.value);
      }
      if (!signal.aborted && t.running) void client.invalidateQueries({ queryKey: queryKeys.assistantTerminals(id) });
    }
    fail(null);
    void connect().catch((e) => {
      if (!signal.aborted) fail(e);
    });
    return () => {
      ctrl.abort();
      observer?.disconnect();
      screen.current?.dispose();
      screen.current = null;
    };
  }, [id, terminalId, send, t.running, client]);
  function zoom(delta: number) {
    const next = font + delta;
    openWorkspaceTab(id, { kind: 'terminal', id: terminalId, font: next });
    currentFont.current = next;
    if (screen.current) {
      screen.current.options.fontSize = next;
      resize.current();
    }
  }
  const path = t.currentDirectory ?? reportedDirectory ?? t.cwd;
  const source = t.currentDirectory ? C.currentDirectory : reportedDirectory ? C.reportedDirectory : C.launchDirectory;
  const titles = { close: C.closeTitle(t.title), rename: C.rename, command: C.command, snippet: C.review };
  return (
    <>
      <div className={s.row}>
        <small>{source}</small>
        <small className={s.path} title={path}>
          {path}
        </small>
        <small>{t.running ? C.running : C.ended(t.exitCode)}</small>
        <Button size="sm" variant="ghost" onClick={() => open('rename', t.title)}>
          {C.rename}
        </Button>
        <Button size="sm" variant="ghost" aria-label={C.zoomOut} disabled={font <= 8} onClick={() => zoom(-1)}>
          −
        </Button>
        <small>{C.font(font)}</small>
        <Button size="sm" variant="ghost" aria-label={C.zoomIn} disabled={font >= 36} onClick={() => zoom(1)}>
          ＋
        </Button>
        <Button size="sm" variant="ghost" onClick={() => open('close')}>
          {C.close}
        </Button>
      </div>
      {failure != null && <ErrorState error={failure} onRetry={retry} />}
      <div ref={container} className={s.view} />
      <div className={s.tools}>
        <Button size="sm" onClick={() => open('command')}>
          {C.command}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          disabled={!selected}
          onClick={() => void copy(screen.current?.getSelection() ?? '')}
        >
          {C.copy}
        </Button>
        <Button size="sm" variant="ghost" disabled={!t.running} onClick={() => void paste()}>
          {C.paste}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          disabled={!selected}
          onClick={() => open('snippet', screen.current?.getSelection())}
        >
          {C.attach}
        </Button>
        <Button size="sm" variant="ghost" disabled={!t.running} onClick={() => send('\x03')}>
          {C.interrupt}
        </Button>
        <Button size="sm" variant="ghost" disabled={!t.running} onClick={() => send('\x04')}>
          {C.exit}
        </Button>
        <small>{C.user}</small>
      </div>
      {modal && (
        <Dialog
          open
          title={titles[modal]}
          onOpenChange={(v) => {
            if (!v && !action.isPending) open(undefined);
          }}
          footer={
            <>
              <Button disabled={action.isPending} onClick={() => open(undefined)}>
                {C.cancel}
              </Button>
              {modal === 'command' ? (
                <>
                  <Button disabled={!value.trim()} onClick={() => void copy(value)}>
                    {C.copyCommand}
                  </Button>
                  <Button
                    disabled={!value.trim()}
                    onClick={() => {
                      onSendText(C.request(value));
                      open(undefined);
                    }}
                  >
                    {C.delegate}
                  </Button>
                  <Button
                    variant="primary"
                    disabled={!value.trim() || !t.running}
                    onClick={() => {
                      send(value + '\r');
                      open(undefined);
                      screen.current?.focus();
                    }}
                  >
                    {C.run}
                  </Button>
                </>
              ) : (
                <Button
                  variant={modal === 'close' ? 'danger' : 'primary'}
                  disabled={modal !== 'close' && !value.trim()}
                  pending={action.isPending}
                  onClick={() => action.mutate()}
                >
                  {modal === 'close' ? C.confirm : modal === 'rename' ? C.save : C.add}
                </Button>
              )}
            </>
          }
        >
          {modal === 'close' ? (
            <p>{C.confirmClose}</p>
          ) : modal === 'rename' ? (
            <label>
              {C.name}
              <input className="input" value={value} onChange={(e) => setValue(e.target.value)} />
            </label>
          ) : (
            <>
              <p>{modal === 'snippet' ? C.privacy : C.explain}</p>
              <textarea
                className="input"
                aria-label={modal === 'snippet' ? C.review : C.commandPrompt}
                rows={6}
                value={value}
                onChange={(e) => setValue(e.target.value)}
              />
            </>
          )}
          {action.error && <ErrorState error={action.error} />}
        </Dialog>
      )}
    </>
  );
}
