import {
  AppError,
  ATTACHMENT_READ_MAX_CHARS,
  DIFF_FILE_MAX_BYTES,
  ErrorCode,
  type SshEditFile,
  type SshFilePage,
} from '@aw/shared';
import { utf8Page } from '../attachments/index.ts';
import { browse, fileProblem } from './ssh.sftp.ts';
import { sendFile, type Transfer } from './ssh.transfer.ts';

export type Edit = Pick<SshEditFile, 'version'> & (Pick<SshEditFile, 'oldText' | 'newText'> | { text: string });
export const readAgain = () =>
  new AppError(
    ErrorCode.SshFileVersion,
    'Use ssh_read_file on this target with forEdit=true. Supply page.path, page.version and exact unique oldText from that page.',
  );

function replace(original: string, edit: Edit) {
  if ('text' in edit) return edit.text;
  const { oldText, newText } = edit;
  const index = original.indexOf(oldText);
  if (index < 0 || original.lastIndexOf(oldText) !== index) throw readAgain();
  return original.slice(0, index) + newText + original.slice(index + oldText.length);
}

/** 编辑器拿完整文本。工具回执与侧栏自动预览仍按字节分页。 */
export function firstPage(page: SshFilePage) {
  if (page.kind !== 'text' || page.size <= ATTACHMENT_READ_MAX_CHARS) return page;
  const { text, next_cursor: next } = utf8Page(
    Buffer.from(page.text).subarray(0, ATTACHMENT_READ_MAX_CHARS),
    0,
    page.size,
  );
  return { ...page, text, next };
}

/** 重新读实际内容，提交同目录暂存文件前再次比对。冲突返回新版本，草稿留在调用方。 */
export async function editText(task: Transfer, scope: string, edit: Edit, direct: boolean): Promise<SshFilePage> {
  const { s, action, progress } = task;
  const read = () => browse(s, progress.path, false, 0, action.signal, { scope, fullText: true });
  let page = await read();
  if (page.kind !== 'text' || page.version !== edit.version) {
    progress.conflict = true;
    return page;
  }
  const text = replace(page.text, edit);
  const bytes = Buffer.from(text);
  if (bytes.length > DIFF_FILE_MAX_BYTES) throw fileProblem('The edited text exceeds the diff limit.');
  progress.totalBytes = bytes.length;
  if (text === page.text) {
    progress.completed = 1;
    return page;
  }
  const verify = async () => {
    page = await read();
    if (page.kind !== 'text' || page.version !== edit.version) {
      progress.conflict = true;
      throw readAgain();
    }
  };
  try {
    await sendFile(task, page.path, bytes, direct, verify);
  } catch (error) {
    if (progress.conflict) return page;
    throw error;
  }
  const saved = await read();
  if (saved.kind !== 'text' || saved.text !== text) progress.conflict = true;
  return saved;
}
/** 冲突后仅在两边都是完整预览时，展示最新文件与原提议的实际差异。 */
export function conflictDiff(
  original: SshFilePage | undefined,
  latest: SshFilePage,
  edit: Pick<SshEditFile, 'oldText' | 'newText' | 'version'>,
) {
  if (
    original?.kind !== 'text' ||
    latest.kind !== 'text' ||
    Buffer.byteLength(original.text) !== original.size ||
    Buffer.byteLength(latest.text) !== latest.size
  )
    return;
  if (original.text.indexOf(edit.oldText) !== original.text.lastIndexOf(edit.oldText)) return;
  return { oldText: latest.text, newText: replace(original.text, edit), latest: true };
}
