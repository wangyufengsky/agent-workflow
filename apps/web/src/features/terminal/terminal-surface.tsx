import {
  API_PREFIX,
  type AssistantTerminalDTO,
  errorResponseSchema,
  StatusTone,
  type TerminalUpdate,
} from '@aw/shared';
import { useMutation } from '@tanstack/react-query';
import type { SearchAddon } from '@xterm/addon-search';
import type { Terminal } from '@xterm/xterm';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, apiToken } from '../../api/client.ts';
import { Button } from '../../components/button.tsx';
import { Dialog } from '../../components/dialog.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { toast } from '../../components/toast.tsx';
import { TERMINAL_COPY as C } from '../../copy/terminal.ts';
import s from './terminal.module.css';
import { extractRecentTerminalOutput, type TerminalBufferLine } from './terminal-output.ts';
import '@xterm/xterm/css/xterm.css';

function readRecentBufferText(term: Terminal | null, maxLines = 50): string {
  if (!term) return '';
  const buffer = term.buffer.active;
  const end = buffer.baseY + buffer.cursorY;
  const lines: TerminalBufferLine[] = [];
  for (let i = 0; i <= end; i++) {
    const line = buffer.getLine(i);
    if (!line) continue;
    lines.push({ text: line.translateToString(true), wrapped: line.isWrapped });
  }
  return extractRecentTerminalOutput(lines, maxLines);
}

type TerminalActions = {
  refresh(): Promise<unknown>;
  update(fields: Pick<TerminalUpdate, 'title' | 'size'>): Promise<unknown>;
  write(data: string): Promise<void>;
  close(): Promise<void>;
};

/** 本地和远程 PTY 共用 xterm。切换页签只解除读取订阅，重新进入从服务端近期回显重建屏幕。 */
export function TerminalSurface({
  terminal: t,
  onAttach,
  onSendText,
  retry,
  actions,
  font,
  onFont,
  shared,
  path: outputPath,
}: {
  terminal: Omit<AssistantTerminalDTO, 'conversationId' | 'workspaceId'>;
  onAttach: (file: File) => void;
  onSendText?: (text: string) => void;
  retry: () => void;
  actions: TerminalActions;
  font: number;
  onFont: (font: number) => void;
  shared?: { readOnly: boolean; notice: string };
  path: string;
}) {
  const container = useRef<HTMLDivElement>(null);
  const screen = useRef<Terminal | null>(null);
  const search = useRef<SearchAddon | null>(null);
  const [finding, setFinding] = useState(false);
  const [needle, setNeedle] = useState('');
  const api = useRef(actions);
  api.current = actions;
  const readOnly = shared?.readOnly ?? false;
  const isShared = !!shared;
  const [scrolled, setScrolled] = useState(false);
  const observing = useRef(readOnly);
  observing.current = readOnly;
  useEffect(() => {
    const term = screen.current;
    if (!term) return;
    term.options.disableStdin = readOnly;
    if (!readOnly) term.focus();
  }, [readOnly]);
  const trackDirectory = onSendText !== undefined;
  const [selected, changeSelection] = useState(false);
  const [hasOutput, setHasOutput] = useState(false);
  const [reportedDirectory, report] = useState<string>();
  const submission = useRef<'idle' | 'submitted' | 'line'>('idle');
  const [modal, show] = useState<'close' | 'rename' | 'command' | 'snippet'>();
  const [value, setValue] = useState('');
  const [failure, fail] = useState<unknown>();
  const currentFont = useRef(font);
  const queue = useRef(Promise.resolve());
  // 按顺序发送按键，不把输入放入 React Query 的缓存。
  const send = useCallback((data: string) => {
    if (observing.current) return;
    // 一批按键沿用发出时的写入权。交回再接管也不能重放旧按键。
    const write = api.current.write;
    queue.current = queue.current
      .then(() => {
        if (/[\r\n]/u.test(data)) submission.current = 'submitted';
        return write(data);
      })
      .catch((error) => fail(error));
  }, []);
  const action = useMutation({
    mutationFn: async () => {
      if (modal === 'close') await actions.close();
      if (modal === 'rename') await actions.update({ title: value });
      if (modal === 'snippet') onAttach(new File([value], C.snippet, { type: 'text/plain' }));
    },
    onSuccess: async () => {
      await api.current.refresh();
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
    let palette: MutationObserver | undefined;
    async function connect() {
      const [{ Terminal }, { FitAddon }, { SearchAddon }] = await Promise.all([
        import('@xterm/xterm'),
        import('@xterm/addon-fit'),
        import('@xterm/addon-search'),
      ]);
      const host = container.current;
      if (signal.aborted || !host) return;
      const style = getComputedStyle(host);
      const colors = () => ({
        background: style.getPropertyValue('--raised').trim(),
        foreground: style.getPropertyValue('--ink').trim(),
        cursor: style.getPropertyValue('--ink').trim(),
      });
      const term = new Terminal({
        disableStdin: observing.current,
        fontSize: currentFont.current,
        cursorBlink: true,
        theme: colors(),
      });
      palette = new MutationObserver(() => {
        term.options.theme = colors();
      });
      palette.observe(document.documentElement, { attributeFilter: ['data-theme'] });
      const fit = new FitAddon();
      term.loadAddon(fit);
      search.current = new SearchAddon();
      term.loadAddon(search.current);
      term.open(host);
      screen.current = term;
      term.onSelectionChange(() => changeSelection(term.hasSelection()));
      if (t.running) {
        term.onData(send);
        // 提交后只在下一行可见时更新目录，避免构建日志每输出一行就启动一次系统查询。
        if (trackDirectory)
          term.onLineFeed(() => {
            if (submission.current === 'submitted') submission.current = 'line';
          });
        term.onWriteParsed(() => {
          setHasOutput(readRecentBufferText(term, 5).length > 0);
          if (submission.current === 'line' && term.buffer.active.cursorX > 0) {
            submission.current = 'idle';
            void api.current.refresh();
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
        term.onResize((size) => void api.current.update({ size }).catch(fail));
      }
      resize.current = () => fit.fit();
      observer = new ResizeObserver(() => fit.fit());
      observer.observe(host);
      fit.fit();
      if (isShared) {
        term.onScroll(() => {
          const buffer = term.buffer.active;
          setScrolled(buffer.viewportY < buffer.baseY);
        });
      } else term.focus();
      const url = API_PREFIX + outputPath;
      const res = await fetch(url, { headers: { Authorization: `Bearer ${apiToken()}` }, signal });
      if (!res.ok) throw new ApiError(res.status, errorResponseSchema.parse(await res.json()).error);
      if (!res.body) throw new Error('No terminal output');
      const reader = res.body.getReader();
      while (!signal.aborted) {
        const chunk = await reader.read();
        if (chunk.done) break;
        term.write(chunk.value);
        setHasOutput(true);
      }
      if (!signal.aborted && t.running) void api.current.refresh();
    }
    fail(null);
    void connect().catch((e) => {
      if (!signal.aborted) fail(e);
    });
    return () => {
      ctrl.abort();
      observer?.disconnect();
      palette?.disconnect();
      screen.current?.dispose();
      screen.current = null;
    };
  }, [isShared, outputPath, send, t.running, trackDirectory]);
  function zoom(delta: number) {
    const next = font + delta;
    onFont(next);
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
        <small>{path ? source : C.loginDirectory}</small>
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
      {finding && (
        <div className={s.row}>
          <input
            className="input grow"
            aria-label={C.find}
            placeholder={C.find}
            value={needle}
            onChange={(e) => {
              setNeedle(e.target.value);
              search.current?.findNext(e.target.value, { incremental: true });
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                search.current?.findNext(needle);
              }
              if (e.key === 'Escape') {
                setFinding(false);
                screen.current?.focus();
              }
            }}
          />
          <Button size="sm" onClick={() => search.current?.findPrevious(needle)}>
            {C.prev}
          </Button>
          <Button size="sm" onClick={() => search.current?.findNext(needle)}>
            {C.next}
          </Button>
        </div>
      )}
      <div ref={container} className={s.view} />
      {isShared && scrolled && (
        <Button size="sm" onClick={() => screen.current?.scrollToBottom()}>
          {C.latest}
        </Button>
      )}
      <div className={s.tools}>
        <Button size="sm" disabled={readOnly} onClick={() => open('command')}>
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
        <Button size="sm" variant="ghost" disabled={!t.running || readOnly} onClick={() => void paste()}>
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
        {!isShared && (
          <Button
            size="sm"
            variant="ghost"
            disabled={!hasOutput}
            onClick={() => open('snippet', readRecentBufferText(screen.current))}
          >
            {C.attachRecent}
          </Button>
        )}
        <Button size="sm" variant="ghost" disabled={!t.running || readOnly} onClick={() => send('\x03')}>
          {C.interrupt}
        </Button>
        <Button size="sm" variant="ghost" disabled={!t.running || readOnly} onClick={() => send('\x04')}>
          {C.exit}
        </Button>
        <Button size="sm" variant="ghost" icon="search" aria-pressed={finding} onClick={() => setFinding(!finding)}>
          {C.find}
        </Button>
        {!shared && <small>{C.user}</small>}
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
                  {onSendText && (
                    <Button
                      disabled={!value.trim()}
                      onClick={() => {
                        onSendText(C.request(value));
                        open(undefined);
                      }}
                    >
                      {C.delegate}
                    </Button>
                  )}
                  <Button
                    variant="primary"
                    disabled={!value.trim() || !t.running || readOnly}
                    onClick={() => {
                      send(`${value}\r`);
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
              <p>{modal === 'snippet' ? C.privacy : onSendText ? C.explain : (shared?.notice ?? C.personal)}</p>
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
