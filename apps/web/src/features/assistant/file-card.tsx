import {
  type AssistantConversationDTO,
  AttachmentFormat,
  LOCAL_EXCEL_PREFIX,
  type TranscriptEntry,
  type TranscriptEntryKind,
  type XlsxMeta,
} from '@aw/shared';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { saveBytes } from '../../app/save-file.ts';
import { Button } from '../../components/button.tsx';
import { Dialog } from '../../components/dialog.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { Icon } from '../../components/icon.tsx';
import { Tabs } from '../../components/tabs.tsx';
import { toast } from '../../components/toast.tsx';
import { ASSISTANT_COPY as C } from '../../copy/assistant.ts';
import { ATTACHMENTS_COPY } from '../../copy/attachments.ts';
import { formatBytes } from '../../copy/common.ts';
import { EXCEL_COPY } from '../../copy/excel-script.ts';
import { SheetView, WordBody } from '../attachments/attachment-preview.tsx';
import { ExcelRunDetails } from '../excel/excel-run-details.tsx';
import { assistantFilePreviewQuery, assistantFilesQuery, fetchAssistantFile } from './assistant.queries.ts';
import cards from './cards.module.css';
import { FileLink } from './conversation-links.tsx';
import { QuoteButton } from './conversation-references.tsx';
import { fileDisplay, officeKind, VISIBLE_FILES } from './file-display.ts';
import { generated, portablePath } from './file-scope.ts';
import { useVisitWorkOwner } from './work-navigation.ts';
import { openWorkspaceTab } from './workspace-state.ts';

type Output = Extract<TranscriptEntry, { kind: typeof TranscriptEntryKind.Attachment }>;
type Conversation = Pick<AssistantConversationDTO, 'id' | 'projectId'>;
const fileName = (path: string) => path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1);

export function FileCards({ conversation, files }: { conversation: Conversation; files: Output[] }) {
  const [expanded, setExpanded] = useState(false);
  const visible = expanded ? files : files.slice(0, VISIBLE_FILES);
  return (
    <div className={cards.files}>
      {files.length > VISIBLE_FILES && (
        <button className={cards.bundle} type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          <span>{C.file.bundle(files.length)}</span>
          <span>
            {expanded ? C.file.collapse : C.file.expand(files.length - VISIBLE_FILES)}
            <Icon name="chevDown" size="sm" />
          </span>
        </button>
      )}
      {visible.map(({ seq, data }) => (
        <FileCard key={seq} conversation={conversation} data={data} />
      ))}
    </div>
  );
}

function FileCard({
  conversation: { id, projectId },
  data: { path, excel, updated, lost, remote },
}: {
  conversation: Conversation;
  data: Output['data'];
}) {
  const visit = useVisitWorkOwner();
  // 外层 ConversationLinks 已订阅本会话的目录，展开一组卡片无需重复请求。
  const files = useQuery({ ...assistantFilesQuery(id), enabled: false });
  const file = files.data?.find((f) => f.path === path);
  const removed = files.isSuccess && !files.isFetching && file === undefined;
  const [previewing, setPreviewing] = useState(false);
  const { kind, icon, tone } = fileDisplay(path);
  const name = fileName(path);
  const showDirectory = !excel?.structureOnly && !path.startsWith(LOCAL_EXCEL_PREFIX) && path !== name;
  const bridge = window.aw;
  const save = useMutation({
    mutationFn: async () => saveBytes(name, await fetchAssistantFile(id, path)),
    onSuccess: (saved) => {
      if (saved !== null && 'path' in saved) toast(C.file.saved(saved.path));
    },
  });
  const desktop = useMutation({ mutationFn: (action: () => Promise<void>) => action() });
  function open() {
    openWorkspaceTab(id, { kind: 'file', ...generated, path: portablePath(path) });
    visit(id);
  }
  return (
    <section className={`${cards.card} ${cards.result}`} aria-label={C.attachment} data-removed={removed}>
      <div className={cards.cardHead}>
        <span className={cards.tile} data-tone={tone} aria-hidden="true">
          <Icon name={icon} />
        </span>
        <div className={cards.cardHeading}>
          <div className={cards.meta}>
            <span>{C.file.kind[kind]}</span>
            {file && <span>{formatBytes(file.size)}</span>}
            {removed ? <span>{C.file.removed}</span> : updated && <span className={cards.chip}>{C.file.updated}</span>}
          </div>
          <div className={cards.fileName}>
            {file ? (
              <FileLink name={path} attachment>
                {name}
              </FileLink>
            ) : (
              name
            )}
          </div>
          {showDirectory && (
            <span className={`${cards.eyebrow} ellipsis`}>{portablePath(path).slice(0, -name.length)}</span>
          )}
        </div>
        {file && <QuoteButton citation={{ kind: 'file', root: generated, path }} />}
      </div>
      {excel && <ExcelRunDetails excel={excel} projectId={projectId} />}
      {remote && (
        <span className={`${cards.eyebrow} ellipsis`} title={remote.path}>
          {remote.name} · {remote.path}
        </span>
      )}
      {lost && lost.length > 0 && <p className="hint">{C.file.lost(lost)}</p>}
      <div className={`${cards.actions} ${cards.fileActions}`}>
        <Button size="sm" variant="primary" disabled={!file} onClick={open}>
          {C.file.workspace}
        </Button>
        {officeKind(path) && (
          <Button size="sm" disabled={!file} onClick={() => setPreviewing(true)}>
            {C.file.preview}
          </Button>
        )}
        <Button size="sm" icon="download" disabled={!file} pending={save.isPending} onClick={() => save.mutate()}>
          {C.file.save}
        </Button>
        {bridge && (
          <>
            <Button
              size="sm"
              variant="ghost"
              disabled={!file || desktop.isPending}
              onClick={() => file && desktop.mutate(() => bridge.openPath(file.absolutePath))}
            >
              {C.file.open}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={!file || desktop.isPending}
              onClick={() => file && desktop.mutate(() => bridge.revealInFinder(file.absolutePath))}
            >
              {C.file.reveal}
            </Button>
          </>
        )}
      </div>
      {files.isError && <ErrorState error={files.error} onRetry={() => void files.refetch()} />}
      {save.isError && <ErrorState error={save.error} />}
      {desktop.isError && <ErrorState error={desktop.error} />}
      {previewing && <FilePreview conversationId={id} path={path} onClose={() => setPreviewing(false)} />}
    </section>
  );
}

/** 助手生成的 Word 和 Excel 沿用附件预览（39 §8.2）。 */
function FilePreview({ conversationId, path, onClose }: { conversationId: string; path: string; onClose: () => void }) {
  const first = useQuery(assistantFilePreviewQuery(conversationId, path, undefined));
  const data = first.data;
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={fileName(path)}
      wide={officeKind(path) === AttachmentFormat.Xlsx}
      {...(data === undefined ? {} : { description: ATTACHMENTS_COPY.summary(data.meta) })}
      footer={<Button onClick={onClose}>{ATTACHMENTS_COPY.close}</Button>}
    >
      <OfficeContent conversationId={conversationId} path={path} />
    </Dialog>
  );
}

export function OfficeContent({ conversationId, path }: { conversationId: string; path: string }) {
  const first = useQuery(assistantFilePreviewQuery(conversationId, path, undefined));
  const data = first.data;
  return (
    <>
      {first.error !== null && <ErrorState error={first.error} />}
      {data === undefined ? (
        first.error === null && <p className="hint">{ATTACHMENTS_COPY.loading}</p>
      ) : (
        <>
          <p className="hint">
            {path.startsWith(LOCAL_EXCEL_PREFIX) ? EXCEL_COPY.privatePreview : ATTACHMENTS_COPY.officeNote}
          </p>
          {data.format === AttachmentFormat.Docx ? (
            <WordBody markdown={data.markdown} />
          ) : (
            <WorkbookTabs conversationId={conversationId} path={path} meta={data.meta} />
          )}
        </>
      )}
    </>
  );
}

function WorkbookTabs({ conversationId, path, meta }: { conversationId: string; path: string; meta: XlsxMeta }) {
  return (
    <Tabs
      items={meta.sheets.map((sheet) => ({
        value: sheet.name,
        label: sheet.hidden ? ATTACHMENTS_COPY.hiddenSheet(sheet.name) : sheet.name,
        content: <FileSheet conversationId={conversationId} path={path} sheet={sheet.name} />,
      }))}
    />
  );
}

function FileSheet({ conversationId, path, sheet }: { conversationId: string; path: string; sheet: string }) {
  const query = useQuery(assistantFilePreviewQuery(conversationId, path, sheet));
  if (query.error !== null) return <ErrorState error={query.error} />;
  if (query.data === undefined) return <p className="hint">{ATTACHMENTS_COPY.loading}</p>;
  // 请求指定的工作表时只显示工作簿。
  return query.data.format === AttachmentFormat.Xlsx ? <SheetView data={query.data.sheet} /> : null;
}
