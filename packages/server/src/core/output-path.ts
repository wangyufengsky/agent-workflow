import { existsSync, lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { dirname, extname, isAbsolute, relative, resolve } from 'node:path';
import { AppError, ErrorCode, LOCAL_EXCEL_PREFIX } from '@aw/shared';

/** 会话产物和桌面下载在写入时选取未占用的文件名。 */
export function newOutputPath(dir: string, path: string) {
  const wanted = resolve(dir, path);
  const outside = () =>
    new AppError(ErrorCode.ValidationFailed, `${path} is outside this conversation's files directory`, {
      issues: [{ path: ['file'], message: 'a path inside the files directory, such as report.docx' }],
    });
  const inside = relative(dir, wanted);
  if (inside === '' || !insideDir(dir, wanted) || inside.replaceAll('\\', '/').startsWith(LOCAL_EXCEL_PREFIX))
    throw outside();
  // 先验证最接近目标的已有目录，再创建缺少的子目录。
  let existing = dirname(wanted);
  while (!existsSync(existing)) existing = dirname(existing);
  if (!insideDir(dir, realpathSync(existing))) throw outside();
  mkdirSync(dirname(wanted), { recursive: true });
  const extension = extname(wanted);
  const stem = wanted.slice(0, wanted.length - extension.length);
  let absolutePath = wanted;
  // 无目标的符号链接也占用名称，不能被后续写入覆盖。
  for (let n = 2; lstatSync(absolutePath, { throwIfNoEntry: false }) !== undefined; n++) {
    absolutePath = `${stem} (${n})${extension}`;
  }

  return absolutePath;
}
export function insideDir(dir: string, path: string) {
  const rel = relative(dir, path);
  return !rel.startsWith('..') && !isAbsolute(rel);
}
export function localDestination(root: string) {
  const newFile = (name: string) => {
    const absolutePath = newOutputPath(root, name);
    return { absolutePath, path: relative(root, absolutePath) };
  };
  return {
    staging: root,
    newFile,
    directory: (name: string) => {
      const item = newFile(name);
      mkdirSync(item.absolutePath);
      return item.path;
    },
  };
}
