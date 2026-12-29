import { constants } from 'node:fs';
import { open, realpath, stat } from 'node:fs/promises';
import { basename, isAbsolute } from 'node:path';
import { AppError, ATTACHMENT_BYTES_MAX, ErrorCode, looksLikeOffice, OFFICE_ATTACHMENT_BYTES_MAX } from '@aw/shared';

const unavailable = () => new AppError(ErrorCode.AttachmentSourceInvalid, 'Select the local file again');

/** 只授权所选普通文件。登记时解开路径别名，以后可替换内容，不跟随改指别处的链接。 */
export async function openLocalFile(path: string, selected = false) {
  if (!isAbsolute(path)) throw unavailable();
  try {
    const localPath = await realpath(path);
    if ((!selected && path !== localPath) || !(await stat(localPath)).isFile()) throw unavailable();
    const file = await open(localPath, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile()) throw unavailable();
      return { file, localPath, sizeBytes: info.size };
    } catch (error) {
      await file.close();
      throw error;
    }
  } catch {
    throw unavailable();
  }
}

/** 先看大小，只有可能保存快照的小文件才分配内容缓冲。 */
export async function selectedFile(path: string) {
  const { file, localPath, sizeBytes } = await openLocalFile(path, true);
  const name = basename(localPath);
  try {
    const limit = looksLikeOffice(name) ? OFFICE_ATTACHMENT_BYTES_MAX : ATTACHMENT_BYTES_MAX;
    if (sizeBytes > limit || /\.(jar|zip|pdf)$/i.test(name)) return { name, localPath, sizeBytes };
    const bytes = Buffer.alloc(sizeBytes);
    let offset = 0;
    while (offset < sizeBytes) {
      const chunk = await file.read(bytes, offset, sizeBytes - offset, offset);
      if (!chunk.bytesRead) throw unavailable();
      offset += chunk.bytesRead;
    }
    return { name, localPath, sizeBytes, bytes };
  } catch {
    throw unavailable();
  } finally {
    await file.close();
  }
}
