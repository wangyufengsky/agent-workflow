import { createHash } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import type { z } from 'zod';

export const digest = (content: Buffer) => `sha512-${createHash('sha512').update(content).digest('base64')}`;

export const packageLink = /(?:^|\/)node_modules\/(?:@[^/]+\/)?[^/]+$/u;

// 以最近一层 node_modules 定位包根，作用域名与包名一起用于保留提示。
export function packageOwner(path: string) {
  return /^(?:[^/]+\/)*node_modules\/(?:@[^/]+\/)?[^@./][^/]*\//u.exec(path)?.[0];
}

export type PackageFiles = {
  cwd: string;
  hashes: Map<string, string>;
  blocked: Map<string, string>;
};

// Git 已逐文件列出安装路径，不会进入链接目录。额外读取的锁、归档和缓存索引还要核实整个路径。
export async function contents(file: string, listed = false) {
  try {
    if (!(await lstat(file)).isFile() || (!listed && (await realpath(file)) !== file)) return;
    return await readFile(file);
  } catch (error) {
    // 缓存被逐出、文件被移走或权限变化时无法证明来源。保留对应路径，其余包仍可核验。
    if (
      error instanceof Error &&
      'code' in error &&
      ['ENOENT', 'EACCES', 'EPERM', 'ENOTDIR', 'ELOOP', 'EISDIR'].includes(String(error.code))
    )
      return;
    throw error;
  }
}

export async function jsonFile<T>(file: string, schema: z.ZodType<T>) {
  const data = await contents(file);
  if (!data) return;
  try {
    return schema.safeParse(JSON.parse(data.toString())).data;
  } catch (error) {
    if (error instanceof SyntaxError) return;
    throw error;
  }
}

// 缺少可信来源时按包汇总，能核对来源时只列出无法重建的具体路径。限制同时打开的文件数。
export async function verifyPackage(
  { cwd, hashes, blocked }: PackageFiles,
  owner: string,
  files: string[],
  expected: ReadonlyMap<string, string> | undefined,
) {
  if (!expected) {
    for (const path of files) blocked.set(path, owner);
    return;
  }
  // 包安装钩子另建的整棵目录没有归档证据。按新增目录聚合，已有目录中的改写仍指向原文件。
  const roots = new Set([...expected.keys()].map((name) => name.split('/', 1)[0]));
  const batch = 16;
  for (let i = 0; i < files.length; i += batch) {
    await Promise.all(
      files.slice(i, i + batch).map(async (path) => {
        const name = path.slice(owner.length);
        const hash = expected.get(name);
        const data = hash && (await contents(join(cwd, path), true));
        if (data && digest(data) === hash) hashes.set(path, hash);
        else {
          const root = name.split('/', 1)[0];
          blocked.set(path, root && !roots.has(root) && name.includes('/') ? `${owner}${root}/` : path);
        }
      }),
    );
  }
}
