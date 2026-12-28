import {
  type AssistantConversationDTO,
  ATTACHMENT_BYTES_MAX,
  ATTACHMENTS_PER_INPUT_MAX,
  ErrorCode,
  type WorkspaceFile,
} from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ApiError, getImageDataUrl } from '../../api/client.ts';
import { ErrorState } from '../../components/error-state.tsx';
import { Markdown } from '../../components/markdown.tsx';
import { ASSISTANT_COPY } from '../../copy/assistant.ts';
import { DEV_COPY as C } from '../../copy/assistant-workbench.ts';
import { ATTACHMENTS_COPY } from '../../copy/attachments.ts';
import { COMMON_COPY } from '../../copy/common.ts';
import { useUiStore } from '../../state/ui.store.ts';
import { useAttachmentDraft } from '../attachments/use-attachment-draft.ts';
import { projectsQuery } from '../projects/projects.queries.ts';
import { assistantFilesQuery, assistantFileUrl } from './assistant.queries.ts';
import {
  getCachedWorkspaceHighlight,
  type HighlightLine,
  highlightWorkspaceFile,
  isMarkdownFile,
} from './code-highlight.ts';
import { OfficeContent } from './file-card.tsx';
import { imageType, officeKind } from './file-display.ts';
import { type FileRoot, generated, portablePath, repositoryRoot, rootKey } from './file-scope.ts';
import { FileTree } from './file-tree.tsx';
import s from './workspace.module.css';
import {
  addReference,
  currentTab,
  locateFile,
  openPanel,
  openWorkspaceTab,
  previewQuery,
  revealConversation,
  updateWorkbench,
  useTabScroll,
  useWorkbench,
} from './workspace-state.ts';

type Props = { conversation: AssistantConversationDTO };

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

function Code({
  workspaceId,
  conversation: c,
  path,
  file,
}: { workspaceId?: string | undefined; path: string; file: Extract<WorkspaceFile, { kind: 'text' }> } & Props) {
  const text = useRef<HTMLTextAreaElement>(null);
  const numbers = useRef<HTMLPreElement>(null);
  const overlay = useRef<HTMLPreElement>(null);
  const tab = currentTab(useWorkbench(c.id));
  const position = tab?.kind === 'file' ? tab.position : undefined;
  const scroll = useTabScroll(c.id);
  const tokens = useFileHighlight(path, file.content);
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
    if (tab?.kind === 'file') openWorkspaceTab(c.id, { ...tab, position: undefined });
  }, [position, c.id, tab, syncScroll]);

  useLayoutEffect(() => {
    if (tokens && text.current) syncScroll(text.current);
  }, [tokens, syncScroll]);

  const [from, start] = useState(1);
  const [to, end] = useState(1);
  const refs = useWorkbench(c.id).refs ?? [];
  const full = useAttachmentDraft(refs.length, c.id).items.length + refs.length >= ATTACHMENTS_PER_INPUT_MAX;
  const rawLines = useMemo(() => file.content.split(/\r?\n/), [file.content]);
  const lines = rawLines.at(-1) === '' ? rawLines.slice(0, -1) : rawLines;
  const invalid = from < 1 || to < from || to > lines.length || !Number.isInteger(from) || !Number.isInteger(to);
  const add = (selected: boolean) => {
    if (!workspaceId) return;
    addReference(c.id, {
      workspaceId,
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
      {workspaceId && (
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
            aria-label={C.file}
            ref={attach}
            readOnly
            wrap="off"
            spellCheck={false}
            value={file.content}
            data-highlighted={tokens ? 'true' : undefined}
            onSelect={select}
            onScroll={(e) => syncScroll(e.currentTarget)}
          />
        </div>
      </div>
    </>
  );
}

function OutputImage({ id, path, mime, size }: { id: string; path: string; mime: string; size: number }) {
  const image = useQuery({
    queryKey: ['workspace', id, generated.source, 'file', path, 'image'],
    queryFn: () => getImageDataUrl(assistantFileUrl(id, path), mime),
    enabled: size <= ATTACHMENT_BYTES_MAX,
  });
  if (size > ATTACHMENT_BYTES_MAX) return <p className="hint">{C.large(size)}</p>;
  if (image.isPending) return <p className="hint">{COMMON_COPY.loading}</p>;
  if (image.isError) return <ErrorState error={image.error} />;
  return (
    <div className={s.scroll}>
      <img className={s.outputImage} src={image.data} alt={path} />
    </div>
  );
}

function Preview({ conversation: c, root, path }: Props & { root: FileRoot; path: string }) {
  const office = 'source' in root && officeKind(path);
  const markdown = isMarkdownFile(path);
  const tab = currentTab(useWorkbench(c.id));
  const position = tab?.kind === 'file' ? tab.position : undefined;
  const fileKey = `${rootKey(root)}:${path}`;
  const [modeByPath, setModeByPath] = useState<{ key: string; mode: 'preview' | 'source' } | null>(null);
  const mode = position ? 'source' : modeByPath?.key === fileKey ? modeByPath.mode : markdown ? 'preview' : 'source';

  useLayoutEffect(() => {
    if (markdown && position) setModeByPath({ key: fileKey, mode: 'source' });
  }, [markdown, position, fileKey]);

  const mime = 'source' in root && imageType(path);
  const result = useQuery({ ...previewQuery(c.id, root, path), enabled: !office && !mime });
  const projects = useQuery({ ...projectsQuery, enabled: 'projectId' in root });
  const files = useQuery({ ...assistantFilesQuery(c.id), enabled: 'source' in root });
  const base =
    'projectId' in root ? projects.data?.find((p) => p.id === root.projectId)?.repoPath : c.workspace?.directory;
  const output = files.data?.find((f) => portablePath(f.path) === path);
  const absolute = 'source' in root ? output?.absolutePath : base && portablePath(base) + '/' + path;
  const reveal = window.aw;
  return (
    <>
      <div className={s.tools}>
        <button type="button" className="btn sm" onClick={() => openPanel(c.id, 'files')}>
          {C.back}
        </button>
        <button type="button" className="btn sm" onClick={() => locateFile(c.id, root, path)}>
          {C.locate}
        </button>
        {'workspaceId' in root && (
          <button
            type="button"
            className="btn sm"
            onClick={() =>
              openWorkspaceTab(c.id, {
                kind: 'diff',
                workspaceId: root.workspaceId,
                path,
                side: 'unstaged',
                turn: false,
              })
            }
          >
            {C.showDiff}
          </button>
        )}
        {reveal && absolute && (result.isSuccess || office || mime) && (
          <button type="button" className="btn sm" onClick={() => void reveal.revealInFinder(absolute)}>
            {C.show}
          </button>
        )}
        {markdown && result.data?.kind === 'text' && (
          <fieldset className={s.modeSwitch} aria-label={C.fileViewMode}>
            <button
              type="button"
              className="btn sm"
              aria-pressed={mode === 'preview'}
              onClick={() => setModeByPath({ key: fileKey, mode: 'preview' })}
            >
              {C.previewMode}
            </button>
            <button
              type="button"
              className="btn sm"
              aria-pressed={mode === 'source'}
              onClick={() => setModeByPath({ key: fileKey, mode: 'source' })}
            >
              {C.sourceMode}
            </button>
          </fieldset>
        )}
      </div>
      <div className={s.previewTree}>
        <FileTree id={c.id} root={root} selected={path} />
      </div>
      <details className={s.filePath}>
        <summary title={absolute}>{path}</summary>
        <span>{absolute}</span>
      </details>
      {office ? (
        <div className={s.scroll}>
          <OfficeContent conversationId={c.id} path={path} />
        </div>
      ) : mime ? (
        output ? (
          <OutputImage id={c.id} path={path} mime={mime} size={output.size} />
        ) : files.isError ? (
          <ErrorState error={files.error} />
        ) : (
          <p className="hint">{files.isPending ? COMMON_COPY.loading : C.missing}</p>
        )
      ) : result.isPending ? (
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
        markdown && mode === 'preview' ? (
          <div className={s.markdownPreview}>
            <Markdown source={result.data.content} />
            <textarea aria-label={C.file} readOnly tabIndex={-1} className="sr" value={result.data.content} />
          </div>
        ) : (
          <Code
            key={result.data.version}
            conversation={c}
            file={result.data}
            path={path}
            workspaceId={'workspaceId' in root ? root.workspaceId : undefined}
          />
        )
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
  const search = c.workspace ? C.search : C.searchFiles;
  const repo = repositoryRoot(c.projectId, c.workspace?.id);
  const preview = tab?.kind === 'file' ? tab : undefined;
  const root = preview && 'source' in preview ? generated : repo;
  return (
    <div className={s.column}>
      {preview && root ? (
        <Preview conversation={c} root={root} path={preview.path} />
      ) : (
        <>
          <input
            className="input"
            aria-label={search}
            placeholder={search}
            value={query}
            onChange={(e) => updateWorkbench(c.id, { query: e.target.value })}
          />
          <p className="hint">
            {c.workspace && C.choose}
            {ASSISTANT_COPY.context.drag}
          </p>
          <div ref={scroll} className={s.scroll}>
            <FileTree id={c.id} root={generated} q={q} />
            {repo && <FileTree id={c.id} root={repo} q={q} />}
          </div>
        </>
      )}
    </div>
  );
}
