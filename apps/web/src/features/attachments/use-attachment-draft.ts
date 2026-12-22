import {
  ATTACHMENT_BYTES_MAX,
  ATTACHMENTS_PER_INPUT_MAX,
  type AttachmentDTO,
  type AttachmentFormat,
  imageMimeByFormat,
  OFFICE_ATTACHMENT_BYTES_MAX,
  type SnapshotProjectFileRequest,
} from '@aw/shared';
import { useRef, useState } from 'react';
import { ATTACHMENTS_COPY as C } from '../../copy/attachments.ts';
import { createDraftList } from '../../state/use-text-draft.ts';
import { removeAttachment, snapshotProjectFile, tooLargeError, uploadAttachment } from './attachments.api.ts';

const IMAGE_NAME_RE = /\.(png|jpe?g|webp|gif)$/i;

/**
 * Names the backend may read as Word or Excel (39 §4). Only for the size checked before uploading and the
 * card's「正在读取…」: the backend decides by content.
 */
export const looksLikeOffice = (name: string) => /\.(docx|docm|xlsx|xlsm)$/i.test(name);

/** Whether an attachment should render as an image preview; prefers the backend format when known. */
export function isImageAttachment(attachment: { name: string; format?: AttachmentFormat | undefined }): boolean {
  if (attachment.format !== undefined) return imageMimeByFormat[attachment.format] !== undefined;
  return IMAGE_NAME_RE.test(attachment.name);
}

const looksLikeImageFile = (file: File) => file.type.startsWith('image/') || IMAGE_NAME_RE.test(file.name);

/** One attachment of the input being written: uploading, ready to send, or failed with the backend's error. */
export type DraftAttachment =
  | { key: string; name: string; state: 'uploading'; previewUrl?: string | undefined }
  | { key: string; name: string; state: 'ready'; attachment: AttachmentDTO; previewUrl?: string | undefined }
  | { key: string; name: string; state: 'failed'; error: unknown };

const revokePreviewUrl = (item: DraftAttachment | undefined) => {
  if (item !== undefined && item.state !== 'failed' && item.previewUrl !== undefined) {
    URL.revokeObjectURL(item.previewUrl);
  }
};

const useDraftItems = createDraftList<DraftAttachment>();

/**
 * The attachments of one input (30 §2): uploaded as soon as they are picked, sent with the text, then cleared. Like
 * the text they live in memory only; one never sent is removed by the backend's cleanup (30 §4).
 */
export function useAttachmentDraft(reservedSlots = 0, conversationId?: string) {
  const [items, setItems] = useDraftItems(conversationId);
  const [notice, setNotice] = useState<string>();
  const pending = useRef(new Set<string>());
  const availableSlots = ATTACHMENTS_PER_INPUT_MAX - reservedSlots;

  const settle = (key: string, next: DraftAttachment) =>
    setItems((list) => list.map((item) => (item.key === key ? next : item)));

  function track(
    name: string,
    work: () => Promise<AttachmentDTO>,
    onReady?: (attachment: AttachmentDTO) => void,
    previewUrl?: string,
  ): void {
    const key = crypto.randomUUID();
    pending.current.add(key);
    setItems((list) => [
      ...list,
      { key, name, state: 'uploading', ...(previewUrl === undefined ? {} : { previewUrl }) },
    ]);
    work().then(
      (attachment) => {
        // 移除正在生成的快照后，迟到的响应不能重开预览；未引用的原件由附件清理回收。
        if (!pending.current.delete(key)) {
          if (previewUrl !== undefined) URL.revokeObjectURL(previewUrl);
          return;
        }
        const keepPreview = previewUrl !== undefined && isImageAttachment(attachment);
        if (previewUrl !== undefined && !keepPreview) URL.revokeObjectURL(previewUrl);
        settle(key, { key, name: attachment.name, state: 'ready', attachment, ...(keepPreview ? { previewUrl } : {}) });
        onReady?.(attachment);
      },
      (error: unknown) => {
        if (previewUrl !== undefined) URL.revokeObjectURL(previewUrl);
        if (pending.current.delete(key)) settle(key, { key, name, state: 'failed', error });
      },
    );
  }

  /** 选择、拖放和粘贴使用同一条上传链路。 */
  function addFiles(files: readonly File[]): void {
    const room = availableSlots - items.length;
    setNotice(files.length > room ? C.tooMany : undefined);
    for (const file of files.slice(0, Math.max(room, 0))) {
      const limit = looksLikeOffice(file.name) ? OFFICE_ATTACHMENT_BYTES_MAX : ATTACHMENT_BYTES_MAX;
      if (file.size > limit) {
        setItems((list) => [
          ...list,
          { key: crypto.randomUUID(), name: file.name, state: 'failed', error: tooLargeError(limit) },
        ]);
      } else {
        const previewUrl = looksLikeImageFile(file) ? URL.createObjectURL(file) : undefined;
        track(file.name, () => uploadAttachment(file), undefined, previewUrl);
      }
    }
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
  return {
    items,
    notice,
    addFiles,
    addProjectFile,
    /** 应用生成的文字快照复用上传中、失败、预览和清理行为；不会绕过每条消息的数量上限。 */
    addSnapshot(name: string, work: () => Promise<AttachmentDTO>, onReady: (attachment: AttachmentDTO) => void): void {
      if (items.length >= availableSlots) {
        setNotice(C.tooMany);
        return;
      }
      setNotice(undefined);
      track(name, work, onReady);
    },
    /** An uploaded one is deleted on the server too, so adding and removing files does not pile them up there. */
    remove(key: string): void {
      pending.current.delete(key);
      const item = items.find((i) => i.key === key);
      revokePreviewUrl(item);
      setItems((list) => list.filter((i) => i.key !== key));
      if (item?.state !== 'ready') return;
      removeAttachment(item.attachment.id).catch(() => setNotice(C.removeFailed));
    },
    clear: () => {
      pending.current.clear();
      for (const item of items) revokePreviewUrl(item);
      setItems([]);
      setNotice(undefined);
    },
    /** Ids to send, in order. */
    ids: ready,
    /** Something is still uploading or failed: the input waits until it is removed (30 §2). */
    blocked: ready.length !== items.length,
  };
}
export type AttachmentDraft = ReturnType<typeof useAttachmentDraft>;
