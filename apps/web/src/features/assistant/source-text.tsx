import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { DEV_COPY as C } from '../../copy/assistant-workbench.ts';
import { ATTACHMENTS_COPY } from '../../copy/attachments.ts';
import { getCachedWorkspaceHighlight, type HighlightLine, highlightWorkspaceFile } from './code-highlight.ts';
import s from './workspace.module.css';
import { currentTab, openWorkspaceTab, useTabScroll, useWorkbench } from './workspace-state.ts';

function useFileHighlight(path: string, content: string): HighlightLine[] | null {
  const tokenKey = `${path}\0${content.length}\0${content}`;
  const syncTokens = useMemo(() => getCachedWorkspaceHighlight(path, content), [path, content]);
  const [asyncResult, setAsyncResult] = useState<{ key: string; tokens: HighlightLine[] } | null>(null);

  useEffect(() => {
    if (syncTokens !== undefined) return;
    let cancelled = false;
    const load = async () => {
      const tokens = await highlightWorkspaceFile(path, content);
      if (!cancelled && tokens !== null) setAsyncResult({ key: tokenKey, tokens });
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [path, content, syncTokens, tokenKey]);

  if (syncTokens !== undefined) return syncTokens;
  return asyncResult?.key === tokenKey ? asyncResult.tokens : null;
}

type Range = { from: number; to: number };
/** 文件预览和远程编辑共用行号、高亮、选区与引用操作。写入和引用由对应的来源处理。 */
export function SourceText({
  id,
  path,
  content,
  label = C.file,
  full,
  cite,
  onChange,
  readOnly,
}: {
  id: string;
  path: string;
  content: string;
  label?: string;
  full: boolean;
  cite?: ((lines: Range | undefined, element: HTMLTextAreaElement | null) => void) | undefined;
  onChange?: (value: string) => void;
  readOnly?: boolean;
}) {
  const text = useRef<HTMLTextAreaElement>(null);
  const numbers = useRef<HTMLPreElement>(null);
  const overlay = useRef<HTMLPreElement>(null);
  const tab = currentTab(useWorkbench(id));
  const position = tab?.kind === 'file' ? tab.position : undefined;
  const scroll = useTabScroll(id);
  const tokens = useFileHighlight(path, content);
  const [focusLine, setFocusLine] = useState<number | undefined>(() => position?.line);

  const syncScroll = useCallback((area: HTMLTextAreaElement) => {
    if (numbers.current) numbers.current.scrollTop = area.scrollTop;
    if (overlay.current) {
      overlay.current.scrollTop = area.scrollTop;
      overlay.current.scrollLeft = area.scrollLeft;
    }
  }, []);

  const attach = useCallback(
    (area: HTMLTextAreaElement | null) => {
      text.current = area;
      const cleanup = scroll(area);
      if (area) syncScroll(area);
      return cleanup;
    },
    [scroll, syncScroll],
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
    syncScroll(area);
    const index = lines.slice(0, position.line - 1).length + 1;
    setFocusLine(index);
    start(index);
    end(index);
    // 仅当次跳转定位，返回标签时按退出时的滚动与选区恢复。
    if (tab?.kind === 'file') openWorkspaceTab(id, { ...tab, position: undefined });
  }, [position, id, tab, syncScroll]);

  useLayoutEffect(() => {
    if (tokens && text.current) syncScroll(text.current);
  }, [tokens, syncScroll]);

  const [from, start] = useState(1);
  const [to, end] = useState(1);
  const rawLines = useMemo(() => content.split(/\r?\n/), [content]);
  const lines = rawLines.at(-1) === '' ? rawLines.slice(0, -1) : rawLines;
  const invalid = from < 1 || to < from || to > lines.length || !Number.isInteger(from) || !Number.isInteger(to);
  function select() {
    const el = text.current;
    if (!el || el.selectionStart === el.selectionEnd) return;
    const lineAt = (offset: number) => el.value.slice(0, offset).split('\n').length;
    start(lineAt(el.selectionStart));
    end(lineAt(el.selectionEnd - 1));
  }
  return (
    <>
      {cite && (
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
            <button
              type="button"
              className="btn sm"
              disabled={invalid || full}
              onClick={() => cite({ from, to }, text.current)}
            >
              {C.add}
            </button>
            <button type="button" className="btn sm" disabled={full} onClick={() => cite(undefined, text.current)}>
              {C.all}
            </button>
          </div>
          {full && <span role="status">{ATTACHMENTS_COPY.tooManyRefs}</span>}
          {invalid && lines.length > 0 && <span role="status">{C.invalid}</span>}
        </details>
      )}
      <div className={s.code}>
        <pre aria-hidden="true" className={s.lineNumbers} ref={numbers}>
          {lines.map((_, i) => {
            const lineNo = i + 1;
            return (
              <span key={lineNo} className={s.lineNumber} data-focus={focusLine === lineNo ? 'true' : undefined}>
                {lineNo}
              </span>
            );
          })}
        </pre>
        <div className={s.codeLayer}>
          <pre aria-hidden="true" className={s.highlight} data-plain={tokens ? undefined : 'true'} ref={overlay}>
            {rawLines.map((rawLine, i) => {
              const lineNo = i + 1;
              const lineTokens = tokens?.[i];
              return (
                <span
                  // Line order matches textarea content line by line.
                  // biome-ignore lint/suspicious/noArrayIndexKey: line index is the line's identity
                  key={i}
                  className={s.codeLine}
                  data-focus={focusLine === lineNo ? 'true' : undefined}
                >
                  {lineTokens
                    ? lineTokens.map((token, k) => (
                        <span
                          // Tokens within a line never reorder.
                          // biome-ignore lint/suspicious/noArrayIndexKey: position is the token's identity
                          key={k}
                          style={token.color ? { color: token.color } : undefined}
                        >
                          {token.content}
                        </span>
                      ))
                    : rawLine}
                </span>
              );
            })}
          </pre>
          <textarea
            aria-label={label}
            ref={attach}
            readOnly={!onChange || readOnly}
            onChange={onChange ? (event) => onChange(event.currentTarget.value) : undefined}
            wrap="off"
            spellCheck={false}
            value={content}
            data-highlighted={tokens ? 'true' : undefined}
            onSelect={select}
            onScroll={(e) => syncScroll(e.currentTarget)}
          />
        </div>
      </div>
    </>
  );
}
