import {
  type AssistantConversationDTO,
  ATTACHMENT_BYTES_MAX,
  ATTACHMENTS_PER_INPUT_MAX,
  ErrorCode,
  type WorkspaceFile,
} from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { useDeferredValue, useLayoutEffect, useState } from 'react';
import { ApiError, getImageDataUrl } from '../../api/client.ts';
import { ErrorState } from '../../components/error-state.tsx';
import { Markdown } from '../../components/markdown.tsx';
import { ASSISTANT_COPY } from '../../copy/assistant.ts';
import { DEV_COPY as C } from '../../copy/assistant-workbench.ts';
import { COMMON_COPY } from '../../copy/common.ts';
import { useUiStore } from '../../state/ui.store.ts';
import { useAttachmentDraft } from '../attachments/use-attachment-draft.ts';
import { projectsQuery } from '../projects/projects.queries.ts';
import { assistantFilesQuery, assistantFileUrl } from './assistant.queries.ts';
import { isMarkdownFile } from './code-highlight.ts';
import { OfficeContent } from './file-card.tsx';
import { imageType, officeKind } from './file-display.ts';
import { type FileRoot, generated, portablePath, repositoryRoot, rootKey } from './file-scope.ts';
import { FileTree } from './file-tree.tsx';
import { SourceText } from './source-text.tsx';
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

function Code({
  workspaceId,
  conversation: c,
  path,
  file,
}: { workspaceId?: string | undefined; path: string; file: Extract<WorkspaceFile, { kind: 'text' }> } & Props) {
  const refs = useWorkbench(c.id).refs ?? [];
  const full = useAttachmentDraft(refs.length, c.id).items.length + refs.length >= ATTACHMENTS_PER_INPUT_MAX;
  return (
    <SourceText
      id={c.id}
      path={path}
      content={file.content}
      full={full}
      cite={
        workspaceId
          ? (lines, source) => {
              addReference(c.id, { workspaceId, path, version: file.version, ...(lines && { lines }) });
              revealConversation(c.id, source);
              useUiStore.getState().focusHomeInput();
            }
          : undefined
      }
    />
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
