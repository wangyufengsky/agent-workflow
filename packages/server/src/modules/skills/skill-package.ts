import { buffer } from 'node:stream/consumers';
import { crc32 } from 'node:zlib';
import { SKILL_FILE } from '@aw/builtin';
import {
  AppError,
  SKILL_PACKAGE_MAX_BYTES,
  SKILL_PACKAGE_MAX_FILES,
  type SkillFile,
  type SkillPackage,
  USER_SKILL_MAX_CHARS,
} from '@aw/shared';
import { fromBufferPromise, getFileNameLowLevel } from 'yauzl';
import { invalidPackage } from './skill-error.ts';
import { parseSkillMarkdown } from './skill-markdown.ts';

export function checkSize(size: number, count: number, path: string) {
  if (size > SKILL_PACKAGE_MAX_BYTES || count > SKILL_PACKAGE_MAX_FILES) throw invalidPackage('size', path);
}

export function checkPath(path: string) {
  if (/[\\:\0]/.test(path) || path.split('/').some((part) => part === '' || part === '.' || part === '..'))
    throw invalidPackage('path', path);
}

// 在写文件前找出同名项和文件/目录冲突，不依赖 ZIP 项的先后顺序。
export function checkFiles(files: SkillFile[], directories = new Set<string>()) {
  const names = new Set<string>();
  let size = 0;
  for (const { path, data } of files) {
    checkPath(path);
    size += Buffer.byteLength(data, 'base64');
    checkSize(size, files.length, path);
    if (names.has(path) || directories.has(path)) throw invalidPackage('conflict', path);
    names.add(path);
    let offset = path.indexOf('/');
    while (offset !== -1) {
      const directory = path.slice(0, offset);
      if (names.has(directory)) throw invalidPackage('conflict', path);
      directories.add(directory);
      offset = path.indexOf('/', offset + 1);
    }
  }
}

export async function unzipSkill(zip: string, filename: string) {
  checkSize(Buffer.byteLength(zip, 'base64'), 1, filename);
  const files: SkillFile[] = [];
  const directories = new Set<string>();
  let size = 0;
  try {
    const archive = await fromBufferPromise(Buffer.from(zip, 'base64'), { lazyEntries: true, decodeStrings: false });
    try {
      for await (const entry of archive.eachEntry()) {
        // 沿用 yauzl 的字符集和 Unicode 路径解析。相对路径统一交给 checkPath，报错保留包内文件名。
        const path = getFileNameLowLevel(entry.generalPurposeBitFlag, entry.fileNameRaw, entry.extraFields, true);
        const kind = (entry.externalFileAttributes >>> 16) & 0o170000;
        if (kind !== 0 && kind !== 0o100000 && kind !== 0o040000) throw invalidPackage('link', path);
        if (path.endsWith('/')) {
          const directory = path.slice(0, -1);
          checkPath(directory);
          directories.add(directory);
          continue;
        }
        size += entry.uncompressedSize;
        checkSize(size, files.length + 1, path);
        // yauzl 逐块核对实际展开字节与声明的大小，额外核对内容校验和。
        const bytes = await buffer(await archive.openReadStreamPromise(entry));
        if (crc32(bytes) !== entry.crc32) throw invalidPackage('checksum', path);
        files.push({ path, data: bytes.toString('base64') });
      }
    } finally {
      archive.close();
    }
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw invalidPackage('zip', filename, String(error));
  }
  return skillPackages(files, filename, undefined, directories);
}

export function readSkillSource(bytes: Buffer, path: string) {
  let source: string;
  try {
    source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw invalidPackage('utf8', path);
  }
  if (source.length > USER_SKILL_MAX_CHARS) throw invalidPackage('length', path);
  return source;
}

export function skillPackages(
  files: SkillFile[],
  origin?: string,
  projectId?: string,
  directories?: Set<string>,
): SkillPackage[] {
  checkFiles(files, directories);
  const roots = new Map<string, SkillPackage>();
  for (const { path, data } of files) {
    if (path !== SKILL_FILE && !path.endsWith('/' + SKILL_FILE)) continue;
    const prefix = path.slice(0, -SKILL_FILE.length);
    const source = readSkillSource(Buffer.from(data, 'base64'), path);
    const { name } = parseSkillMarkdown(source, path);
    const location = [origin, prefix.slice(0, -1)].filter(Boolean).join('/');
    roots.set(prefix, { name, source, files: [], origin: location || SKILL_FILE, projectId });
  }
  if (!roots.size) throw invalidPackage('missing', SKILL_FILE);
  // 多个入口分别交给用户选择；子包的文件不属于父入口。
  for (const file of files) {
    let prefix = file.path.slice(0, file.path.lastIndexOf('/') + 1);
    while (prefix !== '' && !roots.has(prefix))
      prefix = prefix.slice(0, prefix.lastIndexOf('/', prefix.length - 2) + 1);
    const item = roots.get(prefix);
    const path = file.path.slice(prefix.length);
    if (item !== undefined && path !== SKILL_FILE) item.files.push({ path, data: file.data });
  }
  return [...roots.values()];
}
