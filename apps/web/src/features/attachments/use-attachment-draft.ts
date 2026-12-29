import {
  ATTACHMENT_BYTES_MAX,
  ATTACHMENTS_PER_INPUT_MAX,
  type AttachmentDTO,
  type AttachmentFormat,
  AttachmentSource,
  type ExcelVisibility,
  imageMimeByFormat,
  looksLikeOffice,
  OFFICE_ATTACHMENT_BYTES_MAX,
  type SnapshotProjectFileRequest,
} from '@aw/shared';
import { useMutationState, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { queryKeys } from '../../api/query-keys.ts';
import { ATTACHMENTS_COPY as C } from '../../copy/attachments.ts';
import { createDraftList } from '../../state/use-text-draft.ts';
import {
  addLocalFile,
  removeAttachment,
  setExcelVisibility,
  snapshotProjectFile,
  tooLargeError,
  uploadAttachment,
} from './attachments.api.ts';

const IMAGE_NAME_RE = /\.(png|jpe?g|webp|gif)$/i;

/** Whether an attachment should render as an image preview; prefers the backend format when known. */
export function isImageAttachment(attachment: { name: string; format?: AttachmentFormat | undefined }): boolean {
  if (attachment.format !== undefined) return imageMimeByFormat[attachment.format] !== undefined;
  return IMAGE_NAME_RE.test(attachment.name);
}

const looksLikeImageFile = (file: File) => file.type.startsWith('image/') || IMAGE_NAME_RE.test(file.name);

/** Reads a local image as a CSP-compatible `data:image/...` URL (`img-src 'self' data:` disallows `blob:`). */
function readImageDataUrl(file: File): Promise<string | undefined> {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = reader.result;
      resolve(typeof result === 'string' && result.startsWith('data:image/') ? result : undefined);
    };
    reader.onerror = () => resolve(undefined);
    reader.readAsDataURL(file);
  });
}

/** 服务端按内容判定为二进制后，草稿改为显示文件位置说明。 */
type Snapshot = AttachmentDTO | { attachment: AttachmentDTO; quote: string };

/** One attachment of the input being written: uploading, ready to send, or failed with the backend's error. */
export type DraftAttachment = { quote?: string; localPath?: string } & (
  | { key: string; name: string; state: 'uploading'; image?: boolean | undefined; previewUrl?: string | undefined }
  | { key: string; name: string; state: 'ready'; attachment: AttachmentDTO; previewUrl?: string | undefined }
  | { key: string; name: string; state: 'failed'; error: unknown }
);

const useDraftItems = createDraftList<DraftAttachment>();

function submittedIds(variables: unknown): readonly unknown[] {
  return variables &&
    typeof variables === 'object' &&
    'attachmentIds' in variables &&
    Array.isArray(variables.attachmentIds)
    ? variables.attachmentIds
    : [];
}

/**
 * The attachments of one input (30 §2): uploaded as soon as they are picked, sent with the text, then cleared. Like
 * the text they live in memory only; one never sent is removed by the backend's cleanup (30 §4).
 */
export function useAttachmentDraft(reservedSlots = 0, conversationId?: string) {
  const cache = useQueryClient();
  // 发送消息、创建任务或组合计划时，待受理的原件都不能再改可见范围或随卡片一起删除。
  const submitted = useMutationState({
    filters: { status: 'pending' },
    select: ({ state }) => submittedIds(state.variables),
  });
  const isSubmitted = (id: string) => submitted.some((ids) => ids.includes(id));
  // 连续点击时，提交已登记，卡片可能还没重绘。操作原件前再读一次当前请求。
  const inUse = (id: string) =>
    isSubmitted(id) || cache.isMutating({ predicate: ({ state }) => submittedIds(state.variables).includes(id) }) > 0;
  const [items, setItems, accepted] = useDraftItems(conversationId);
  const [notice, setNotice] = useState<string>();
  const pending = useRef(new Set<string>());
  const availableSlots = ATTACHMENTS_PER_INPUT_MAX - reservedSlots;

  function update(key: string, apply: (item: DraftAttachment) => DraftAttachment) {
    setItems(
      (list) => list.map((item) => (item.key === key ? apply(item) : item)),
      (item) => item.key === key,
    );
  }
  const settle = (key: string, next: DraftAttachment) => update(key, () => next);

  function track(
    name: string,
    work: () => Promise<Snapshot>,
    {
      onReady,
      imageFile,
      localPath,
      replace,
      quote,
    }: {
      onReady?: (attachment: AttachmentDTO) => void;
      imageFile?: File;
      localPath?: string;
      replace?: string;
      quote?: string;
    } = {},
  ): void {
    const key = crypto.randomUUID();
    pending.current.add(key);
    const adding: DraftAttachment = {
      key,
      name,
      state: 'uploading',
      ...(imageFile && { image: true }),
      ...(localPath && { localPath }),
      ...(quote && { quote }),
    };
    setItems((list) =>
      replace === undefined ? [...list, adding] : list.map((item) => (item.key === replace ? adding : item)),
    );
    if (imageFile !== undefined) {
      void readImageDataUrl(imageFile).then((previewUrl) => {
        if (previewUrl === undefined) return;
        update(key, (item) => {
          if (item.state === 'failed') return item;
          if (item.state === 'ready' && !isImageAttachment(item.attachment)) return item;
          return { ...item, previewUrl };
        });
      });
    }
    work().then(
      (result) => {
        // 移除正在生成的快照后，迟到的响应不能重开预览；未引用的原件由附件清理回收。
        if (!pending.current.delete(key)) return;
        const { attachment, quote: excerpt } = 'attachment' in result ? result : { attachment: result, quote };
        const keepPreview = isImageAttachment(attachment);
        update(key, (item) => {
          const previewUrl = keepPreview && item.state !== 'failed' ? item.previewUrl : undefined;
          return {
            key,
            name: attachment.name,
            state: 'ready',
            attachment,
            ...(attachment.source === AttachmentSource.LocalFile && localPath && { localPath }),
            ...(excerpt && { quote: excerpt }),
            ...(previewUrl === undefined ? {} : { previewUrl }),
          };
        });
        onReady?.(attachment);
      },
      (error: unknown) => {
        if (pending.current.delete(key)) settle(key, { key, name, state: 'failed', error });
      },
    );
  }

  function addFile(file: File, replace?: string) {
    const localPath = window.aw?.getPathForFile(file);
    const options = replace === undefined ? {} : { replace };
    if (localPath) {
      track(file.name, () => addLocalFile(localPath), { ...options, localPath });
      return;
    }
    const limit = looksLikeOffice(file.name) ? OFFICE_ATTACHMENT_BYTES_MAX : ATTACHMENT_BYTES_MAX;
    if (file.size > limit) {
      track(file.name, () => Promise.reject(tooLargeError(limit)), options);
      return;
    }
    track(file.name, () => uploadAttachment(file), {
      ...options,
      ...(looksLikeImageFile(file) && { imageFile: file }),
    });
  }

  /** 选择、拖放和粘贴先取桌面路径，剪贴板截图与浏览器仍上传内容。 */
  function addFiles(files: readonly File[]): void {
    const room = availableSlots - items.length;
    setNotice(files.length > room ? C.tooMany : undefined);
    for (const file of files.slice(0, Math.max(room, 0))) addFile(file);
  }

  function addProjectFile(input: SnapshotProjectFileRequest): void {
    if (items.length >= availableSlots) {
      setNotice(C.tooMany);
      return;
    }
    setNotice(undefined);
    track(input.path.split('/').at(-1) ?? input.path, () => snapshotProjectFile(input));
  }

  const ready = items.flatMap((item) => (item.state === 'ready' ? [item.attachment.id] : []));
  const submitting = ready.some(isSubmitted);
  return {
    items,
    submitting,
    notice,
    addFiles,
    replaceFile(id: string, file: File) {
      const item = items.find((i) => i.state === 'ready' && i.attachment.id === id);
      if (!item || inUse(id)) return;
      addFile(file, item.key);
      removeAttachment(id).catch(() => setNotice(C.removeFailed));
    },
    addProjectFile,
    isSubmitted,
    setVisibility(item: Extract<DraftAttachment, { state: 'ready' }>, visibility: ExcelVisibility) {
      const { key, name, attachment } = item;
      if (pending.current.has(key) || inUse(attachment.id)) return;
      pending.current.add(key);
      settle(key, { key, name, state: 'uploading' });
      setExcelVisibility(attachment.id, visibility).then(
        (updated) => {
          cache.setQueryData(queryKeys.attachment(updated.id), updated);
          if (pending.current.delete(key)) settle(key, { ...item, attachment: updated });
        },
        (error: unknown) => {
          if (pending.current.delete(key)) settle(key, { key, name, state: 'failed', error });
        },
      );
    },
    /** 显式引用复用上传、失败、预览、数量上限与回收逻辑。草稿中的选区文字只保存在内存中。 */
    addSnapshot(
      name: string,
      work: () => Promise<Snapshot>,
      options?: { onReady?: (attachment: AttachmentDTO) => void; quote?: string },
    ): void {
      if (items.length >= availableSlots) {
        setNotice(C.tooMany);
        return;
      }
      setNotice(undefined);
      track(name, work, options);
    },
    /** An uploaded one is deleted on the server too, so adding and removing files does not pile them up there. */
    remove(key: string): void {
      pending.current.delete(key);
      const item = items.find((i) => i.key === key);
      setItems((list) => list.filter((i) => i.key !== key));
      if (item?.state !== 'ready' || inUse(item.attachment.id)) return;
      removeAttachment(item.attachment.id).catch(() => setNotice(C.removeFailed));
    },
    clear: () => {
      pending.current.clear();
      setItems([]);
      setNotice(undefined);
    },
    accepted(nextKey?: string) {
      accepted(nextKey, (item) => item.state !== 'ready' || !ready.includes(item.attachment.id));
    },
    /** Ids to send, in order. */
    ids: ready,
    /** 允许继续编辑，也可主动移除待受理的卡片。下一次提交不重复带走前一份资料。 */
    blocked: submitting || ready.length !== items.length,
  };
}
export type AttachmentDraft = ReturnType<typeof useAttachmentDraft>;
