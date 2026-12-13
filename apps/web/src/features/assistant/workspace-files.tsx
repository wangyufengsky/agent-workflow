import { ATTACHMENTS_PER_INPUT_MAX, ErrorCode, type WorkspaceFile } from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { useCallback, useDeferredValue, useLayoutEffect, useRef, useState } from 'react';
import { ApiError } from '../../api/client.ts';
import { ErrorState } from '../../components/error-state.tsx';
import { DEV_COPY as C } from '../../copy/assistant-workbench.ts';
import { ATTACHMENTS_COPY } from '../../copy/attachments.ts';
import { COMMON_COPY } from '../../copy/common.ts';
import { useUiStore } from '../../state/ui.store.ts';
import { useAttachmentDraft } from '../attachments/use-attachment-draft.ts';
import s from './workspace.module.css';
import {
  addReference,
  currentTab,
  type DevelopmentConversation,
  fileQuery,
  filesQuery,
  locateFile,
  openFile,
  openPanel,
  openWorkspaceTab,
  revealConversation,
  updateWorkbench,
  useTabScroll,
  useWorkbench,
} from './workspace-state.ts';

type Props = { conversation: DevelopmentConversation };
function Directory({ conversation: c, path, q }: { path: string; q: string } & Props) {
  const data = useQuery(filesQuery(c, path, q));
  const { tree = [], locate } = useWorkbench(c.id);
  if (data.isError) return <ErrorState error={data.error} onRetry={() => void data.refetch()} />;
  if (data.isPending) return <p className="hint">{COMMON_COPY.loading}</p>;
  if (!data.data.items.length) return <p className="hint">{C.empty}</p>;
  return (
    <ul className={s.tree}>
      {data.data.items.map((item) => {
        const opened = tree.includes(item.path);
        return (
          <li key={item.path}>
            <button
              type="button"
              title={item.path}
              ref={
                locate === item.path
                  ? (node) => {
                      if (node) {
                        node.focus();
                        node.scrollIntoView({ block: 'nearest' });
                        updateWorkbench(c.id, { locate: '' });
                      }
                    }
                  : undefined
              }
              aria-expanded={item.directory ? opened : undefined}
              onClick={() => {
                if (!item.directory) openFile(c.id, item.path, undefined, c.workspace.id);
                else
                  updateWorkbench(c.id, { tree: opened ? tree.filter((p) => p !== item.path) : [...tree, item.path] });
              }}
            >
              {item.directory ? (opened ? '▾ ' : '▸ ') : ''}
              {q ? item.path : item.path.split('/').at(-1)}
            </button>
            {item.directory && opened && <Directory conversation={c} path={item.path} q="" />}
          </li>
        );
      })}
    </ul>
  );
}

function Code({
  conversation: c,
  path,
  file,
}: { path: string; file: Extract<WorkspaceFile, { kind: 'text' }> } & Props) {
  const text = useRef<HTMLTextAreaElement>(null);
  const numbers = useRef<HTMLPreElement>(null);
  const tab = currentTab(useWorkbench(c.id));
  const position = tab?.kind === 'file' ? tab.position : undefined;
  const scroll = useTabScroll(c.id);
  const attach = useCallback(
    (area: HTMLTextAreaElement | null) => {
      text.current = area;
      return scroll(area);
    },
    [scroll],
  );
  useLayoutEffect(() => {
    const area = text.current;
    if (!position || !area) return;
    const lines = area.value.split('\n');
    const before = lines.slice(0, position.line - 1).reduce((offset, line) => offset + line.length + 1, 0);
    const offset = before + Math.min(position.column - 1, lines[position.line - 1]?.length ?? 0);
    area.focus();
    area.setSelectionRange(offset, offset + 1);
    const height = Number.parseFloat(getComputedStyle(area).lineHeight);
    area.scrollTop = Math.max(0, height * (position.line - 1) - area.clientHeight / 2);
    const index = lines.slice(0, position.line - 1).length + 1;
    start(index);
    end(index);
    // 仅当次跳转定位，返回标签时按退出时的滚动与选区恢复。
    if (tab?.kind === 'file') openWorkspaceTab(c.id, { ...tab, position: undefined });
  }, [position, c.id, tab]);
  const [from, start] = useState(1);
  const [to, end] = useState(1);
  const refs = useWorkbench(c.id).refs ?? [];
  const full = useAttachmentDraft(refs.length, c.id).items.length + refs.length >= ATTACHMENTS_PER_INPUT_MAX;
  const lines = file.content.split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  const invalid = from < 1 || to < from || to > lines.length || !Number.isInteger(from) || !Number.isInteger(to);
  const add = (selected: boolean) => {
    addReference(c.id, {
      workspaceId: c.workspace.id,
      path,
      version: file.version,
      ...(selected ? { lines: { from, to } } : {}),
    });
    revealConversation(c.id, text.current);
    useUiStore.getState().focusHomeInput();
  };
  function select() {
    const el = text.current;
    if (!el || el.selectionStart === el.selectionEnd) return;
    const lineAt = (offset: number) => el.value.slice(0, offset).split('\n').length;
    start(lineAt(el.selectionStart));
    end(lineAt(el.selectionEnd - 1));
  }
  return (
    <>
      <details className={s.citation}>
        <summary>{C.cite}</summary>
        <div className={s.tools}>
          <input
            type="number"
            className="input"
            min={1}
            max={lines.length}
            aria-label={C.first}
            value={from || ''}
            onChange={(e) => start(Number(e.target.value))}
          />
          <span>–</span>
          <input
            type="number"
            className="input"
            min={from}
            max={lines.length}
            aria-label={C.last}
            value={to || ''}
            onChange={(e) => end(Number(e.target.value))}
          />
          <button type="button" className="btn sm" disabled={invalid || full} onClick={() => add(true)}>
            {C.add}
          </button>
          <button type="button" className="btn sm" disabled={full} onClick={() => add(false)}>
            {C.all}
          </button>
        </div>
        {full && <span role="status">{ATTACHMENTS_COPY.tooMany}</span>}
        {invalid && lines.length > 0 && <span role="status">{C.invalid}</span>}
      </details>
      <div className={s.code}>
        <pre aria-hidden ref={numbers}>
          {lines.map((_, i) => i + 1).join('\n')}
        </pre>
        <textarea
          aria-label={C.file}
          ref={attach}
          readOnly
          wrap="off"
          value={file.content}
          onSelect={select}
          onScroll={(e) => {
            if (numbers.current) numbers.current.scrollTop = e.currentTarget.scrollTop;
          }}
        />
      </div>
    </>
  );
}

function Preview({ conversation: c, path, onLocate }: { path: string; onLocate(): void } & Props) {
  const result = useQuery(fileQuery(c, path));
  const reveal = window.aw;
  return (
    <>
      <div className={s.tools}>
        <button type="button" className="btn sm" onClick={() => openPanel(c.id, 'files')}>
          {C.back}
        </button>
        <button type="button" className="btn sm" onClick={onLocate}>
          {C.locate}
        </button>
        <button
          type="button"
          className="btn sm"
          onClick={() => {
            openWorkspaceTab(c.id, { kind: 'diff', workspaceId: c.workspace.id, path, side: 'unstaged', turn: false });
          }}
        >
          {C.showDiff}
        </button>
        {reveal && result.isSuccess && (
          <button
            type="button"
            className="btn sm"
            onClick={() => void reveal.revealInFinder(`${c.workspace.directory}/${path}`)}
          >
            {C.show}
          </button>
        )}
      </div>
      <strong>{path}</strong>
      {result.isPending ? (
        <p className="hint">{COMMON_COPY.loading}</p>
      ) : result.isError ? (
        <ErrorState
          error={result.error}
          message={
            result.error instanceof ApiError && result.error.code === ErrorCode.AttachmentSourceInvalid
              ? C.missing
              : undefined
          }
          onRetry={() => void result.refetch()}
        />
      ) : result.data.kind === 'text' ? (
        <Code key={result.data.version} conversation={c} file={result.data} path={path} />
      ) : (
        <p className="hint">{result.data.kind === 'large' ? C.large(result.data.size) : C.binary}</p>
      )}
    </>
  );
}
export function WorkspaceFiles({ conversation: c }: Props) {
  const view = useWorkbench(c.id);
  const query = view.query ?? '';
  const scroll = useTabScroll(c.id);
  const q = useDeferredValue(query.trim());
  const tab = currentTab(view);
  const path = tab?.kind === 'file' ? tab.path : undefined;
  return (
    <div className={s.column}>
      {path ? (
        <Preview
          key={path}
          conversation={c}
          path={path}
          onLocate={() => {
            locateFile(c.id, path);
          }}
        />
      ) : (
        <>
          <input
            className="input"
            aria-label={C.search}
            placeholder={C.search}
            value={query}
            onChange={(e) => updateWorkbench(c.id, { query: e.target.value })}
          />
          <p className="hint">{C.choose}</p>
          <div ref={scroll} className={s.scroll}>
            <Directory conversation={c} path="" q={q} />
          </div>
        </>
      )}
    </div>
  );
}
