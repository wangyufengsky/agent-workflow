import {
  ASSISTANT_CONTEXT_MAX_CHARS,
  type AssistantConversationDTO,
  ATTACHMENTS_PER_INPUT_MAX,
  ErrorCode,
  looksLikeOffice,
  StatusTone,
  snapshotAssistantContextOp,
  WORKSPACE_REFERENCES_MAX,
} from '@aw/shared';
import { useIsMutating, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  createContext,
  type DragEvent,
  type ReactNode,
  type RefObject,
  useContext,
  useImperativeHandle,
  useRef,
  useState,
} from 'react';
import { ApiError, callOperation } from '../../api/client.ts';
import { ErrorState } from '../../components/error-state.tsx';
import { IconButton } from '../../components/icon-button.tsx';
import { toast } from '../../components/toast.tsx';
import { ASSISTANT_COPY } from '../../copy/assistant.ts';
import { DEV_COPY } from '../../copy/assistant-workbench.ts';
import { ATTACHMENTS_COPY } from '../../copy/attachments.ts';
import { dropFilesInto } from '../attachments/attachment-bar.tsx';
import { snapshotProjectFile } from '../attachments/attachments.api.ts';
import { isImageAttachment, useAttachmentDraft } from '../attachments/use-attachment-draft.ts';
import { useAssistantPage } from './assistant-page.ts';
import s from './conversation-references.module.css';
import { type FileRoot, portablePath, rootLabel } from './file-scope.ts';
import {
  addReference,
  addWorkReference,
  fileQuery,
  inWorkspace,
  revealConversation,
  useWorkbench,
  type WorkSelection,
} from './workspace-state.ts';

const C = ASSISTANT_COPY.context;
type FileCitation = { kind: 'file'; root: FileRoot; path: string };
type Citation =
  | FileCitation
  | { kind: 'attachment'; file: File }
  | { kind: 'message' | 'card'; text: string }
  | { kind: 'work'; selection: WorkSelection };
type Cite = (citation: Citation, source: HTMLElement) => void;

const Target = createContext<RefObject<Cite | null> | null>(null);

// 主页和侧栏可能同时展示同一会话。引用只聚焦发起处的输入框，草稿仍按会话共享。
export function ReferenceScope({ children }: { children: ReactNode }) {
  const target = useRef<Cite>(null);
  return <Target.Provider value={target}>{children}</Target.Provider>;
}
export const useReferenceTarget = () => useContext(Target);

export function QuoteButton({
  citation,
  label = C.quoteCard,
  className,
}: {
  citation: Citation;
  label?: string;
  className?: string | undefined;
}) {
  const target = useReferenceTarget();
  if (!target) return null;
  return (
    <IconButton
      label={label}
      icon="quote"
      className={className ?? s.card}
      onClick={(event) => {
        // 摘要行中的引用不改变折叠状态。
        event.preventDefault();
        event.stopPropagation();
        target.current?.(citation, event.currentTarget);
      }}
    />
  );
}

const fileType = 'application/x-aw-conversation-file';
// 拖动只在当前窗口有效，系统拖放数据里不写路径和文件内容。
let dragged: { id: string; file: FileCitation } | undefined;
export function draggableFile(id: string, root: FileRoot, path: string) {
  return {
    draggable: true,
    'aria-description': C.drag,
    onDragStart(event: DragEvent) {
      dragged = { id, file: { kind: 'file', root, path } };
      event.dataTransfer.setData(fileType, 'file');
      event.dataTransfer.effectAllowed = 'copy';
    },
    onDragEnd() {
      dragged = undefined;
    },
  };
}

const readingKey = (id?: string) => ['quote-file', id];

/** 文件版本尚未读回时也占用一个引用位置，并阻止主页或侧栏抢先发送不完整的草稿。 */
export function useComposerFiles(id: string | undefined, reserved = 0) {
  const view = useWorkbench(id ?? '');
  const reading = useIsMutating({ mutationKey: readingKey(id) });
  const draft = useAttachmentDraft(reserved, id);
  return {
    ...draft,
    reading: reading > 0,
    blocked: draft.blocked || reading > 0,
    full: reserved + draft.items.length >= ATTACHMENTS_PER_INPUT_MAX,
    refsFull: (view.refs?.length ?? 0) + reading >= WORKSPACE_REFERENCES_MAX,
  };
}

export function useComposerReferences(
  input: RefObject<HTMLTextAreaElement | null>,
  c: AssistantConversationDTO | undefined,
  files: ReturnType<typeof useComposerFiles>,
  enabled: boolean,
) {
  const target = useReferenceTarget();
  const page = useAssistantPage();
  const [over, highlight] = useState(false);
  const client = useQueryClient();
  const view = useWorkbench(c?.id ?? '');
  const refs = view.refs ?? [];
  const location = async (root: FileRoot, path: string) => {
    const quote = C.locationOnly(rootLabel(root), portablePath(path));
    const attachment = await callOperation(snapshotAssistantContextOp, {
      source: { kind: 'selection', quote: 'file', text: quote, page },
    });
    return { attachment, quote };
  };
  const read = useMutation({
    mutationKey: readingKey(c?.id),
    mutationFn: async (path: string) => {
      if (!inWorkspace(c)) return;
      const file = await client.fetchQuery({ ...fileQuery(c, path), staleTime: 0 });
      if (file.kind === 'large') return toast(DEV_COPY.large(file.size), StatusTone.Danger);
      if (file.kind === 'binary') return files.addSnapshot(path, () => location({ workspaceId: c.workspace.id }, path));
      addReference(c.id, { workspaceId: c.workspace.id, path, version: file.version });
    },
  });
  const cite: Cite = (citation, source) => {
    if (!enabled || !c) return toast(C.wrongMode, StatusTone.Danger);
    if (citation.kind === 'attachment') files.addFiles([citation.file]);
    else if (citation.kind === 'file') {
      const { root, path } = citation;
      const name = portablePath(path).split('/').at(-1) ?? path;
      if ('workspaceId' in root && c.workspace?.id !== root.workspaceId) return;
      if ('projectId' in root && (c.workspace || root.projectId !== c.projectId)) return;
      // 预览器能显示的格式不一定能作为附件发送。页面明确标记只附位置，原草稿仍可发送。
      if (/\.(pdf|webp|gif|avif|pptx?)$/i.test(name)) {
        files.addSnapshot(name, () => location(root, path));
      } else if ('workspaceId' in root && !isImageAttachment({ name }) && !looksLikeOffice(name)) {
        if (files.refsFull && !refs.some((ref) => ref.path === path && !ref.lines))
          return toast(ATTACHMENTS_COPY.tooManyRefs, StatusTone.Danger);
        read.mutate(path);
      } else {
        files.addSnapshot(name, async () => {
          try {
            if ('projectId' in root) return await snapshotProjectFile({ projectId: root.projectId, path });
            return await callOperation(snapshotAssistantContextOp, {
              source:
                'workspaceId' in root
                  ? { kind: 'workspaceFile', id: c.id, workspaceId: root.workspaceId, path }
                  : { kind: 'conversationFile', id: c.id, path },
            });
          } catch (error) {
            if (error instanceof ApiError && error.code === ErrorCode.AttachmentInvalidType)
              return location(root, path);
            throw error;
          }
        });
      }
    } else if (citation.kind === 'work') {
      addWorkReference(c.id, citation.selection);
    } else {
      const text = citation.text.trim();
      if (!text) return;
      if (text.length > ASSISTANT_CONTEXT_MAX_CHARS)
        return toast(C.quoteLimit(ASSISTANT_CONTEXT_MAX_CHARS), StatusTone.Danger);
      files.addSnapshot(
        citation.kind === 'message' ? C.quoteText : C.quoteCard,
        () =>
          callOperation(snapshotAssistantContextOp, {
            source: { kind: 'selection', quote: citation.kind, text, page },
          }),
        { quote: text },
      );
    }
    const field = input.current;
    const rail = source.closest('aside');
    if (rail && !rail.contains(field)) {
      revealConversation(c.id, source);
      requestAnimationFrame(() => field?.focus({ preventScroll: true }));
    } else field?.focus({ preventScroll: true });
  };
  useImperativeHandle(c ? target : null, () => cite);
  const external = dropFilesInto(files);
  const accepts = (event: DragEvent) =>
    enabled && c && dragged?.id === c.id && event.dataTransfer.types.includes(fileType);
  return {
    feedback: files.reading ? (
      <span role="status" className="hint">
        {C.reading}
      </span>
    ) : (
      read.error && <ErrorState error={read.error} />
    ),
    fallback: enabled && (files.items.some((item) => item.quote) || view.workRefs?.length) ? C.quoteOnly : '',
    drop: {
      'data-quote-drop': over ? C.drop : undefined,
      onDragOver(event: DragEvent) {
        if (!accepts(event)) return external.onDragOver(event);
        event.preventDefault();
        event.dataTransfer.dropEffect = 'copy';
        highlight(true);
      },
      onDragLeave(event: DragEvent) {
        if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
        highlight(false);
      },
      onDrop(event: DragEvent<HTMLFormElement>) {
        highlight(false);
        if (!accepts(event) || !dragged) return external.onDrop(event);
        event.preventDefault();
        const { file } = dragged;
        dragged = undefined;
        cite(file, event.currentTarget);
      },
    },
  };
}
