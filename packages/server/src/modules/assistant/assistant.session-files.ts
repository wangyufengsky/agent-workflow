import { AppError, ErrorCode, GitTreeEntryType, SESSION_SOURCE_CHARS, type SessionScope } from '@aw/shared';
import { z } from 'zod';
import { readFile, readTree } from '../git/index.ts';
export const sessionDenied = () =>
  new AppError(ErrorCode.AssistantSessionScope, 'Conversation access is not authorized or its source changed');
function permittedPath(path: string) {
  const segments = path.split('/');
  return !(
    path.length > 384 ||
    /[\\:\0\r\n]/.test(path) ||
    segments.some(
      (part) =>
        !part ||
        part.startsWith('.') ||
        /^(?:id_(?:rsa|dsa|ecdsa|ed25519)|credentials?|secrets?|auth|opencode|passwords?|private[-_]?key|tokens?)(?:[._-]|$)|\.(?:pem|key|pfx|p12|jks|kdbx)$/i.test(
          part,
        ),
    )
  );
}
export async function snapshot(repo: string, commit: string, path: string) {
  if (!permittedPath(path)) throw sessionDenied();
  const parent = path.slice(0, Math.max(0, path.lastIndexOf('/')));
  const item = (await readTree(repo, commit, parent, { pinned: true })).find((f) => f.path === path);
  if (
    !item ||
    item.symlink ||
    item.type !== GitTreeEntryType.Blob ||
    item.size === null ||
    item.size > SESSION_SOURCE_CHARS * 4
  )
    throw sessionDenied();
  const file = await readFile(repo, commit, path, { pinned: true });
  if (!('content' in file) || typeof file.content !== 'string' || file.content.length > SESSION_SOURCE_CHARS)
    throw sessionDenied();
  return file.content;
}

export const inspectArgs = z.strictObject({
  action: z.enum(['detail', 'list', 'material', 'directory', 'search', 'read']).optional(),
  requestId: z.string().min(1).max(160).optional(),
  before: z.int().positive().optional(),
  offset: z.int().nonnegative().optional(),
  path: z.string().min(1).max(384).optional(),
  query: z.string().trim().min(1).max(120).optional(),
  start: z.int().positive().optional(),
  lines: z.int().positive().max(100).optional(),
});
export type Inspection = z.infer<typeof inspectArgs>;

const contains = (roots: string[] | undefined, path: string) =>
  roots?.some((root) => path === root || path.startsWith(root + '/'));
function visible(scope: SessionScope, path: string) {
  return permittedPath(path) && contains(scope.directories, path) && contains(scope.returnDirectories, path);
}
export async function validateDirectories(repo: string, commit: string, scope: SessionScope) {
  for (const root of scope.returnDirectories ?? []) if (!visible(scope, root)) throw sessionDenied();
  for (const root of new Set([...(scope.directories ?? []), ...(scope.returnDirectories ?? [])])) {
    if (!permittedPath(root)) throw sessionDenied();
    const parent = root.slice(0, Math.max(0, root.lastIndexOf('/')));
    const entry = (await readTree(repo, commit, parent, { pinned: true })).find((e) => e.path === root);
    if (!entry || entry.symlink || entry.type !== GitTreeEntryType.Tree) throw sessionDenied();
  }
}
async function committedText(repo: string, commit: string, path: string) {
  const file = await readFile(repo, commit, path, { pinned: true });
  return 'content' in file && typeof file.content === 'string' ? file.content : undefined;
}

// Git 对象读取不跟随工作区链接，不展开用户输入为 pathspec，也不接受新的 ref。
export async function readLines(
  repo: string,
  commit: string,
  scope: SessionScope,
  path: string,
  start = 1,
  lines = 40,
) {
  if (!visible(scope, path)) throw sessionDenied();
  const parent = path.slice(0, Math.max(0, path.lastIndexOf('/')));
  const entry = (await readTree(repo, commit, parent, { pinned: true })).find((e) => e.path === path);
  if (!entry || entry.symlink || entry.type !== GitTreeEntryType.Blob) throw sessionDenied();
  const text = await committedText(repo, commit, path);
  if (text === undefined) throw sessionDenied();
  const rows = text.split(/\r?\n/u);
  if (rows.at(-1) === '') rows.pop();
  if (start > rows.length) throw sessionDenied();
  let end = start - 1,
    size = 0;
  for (const row of rows.slice(start - 1, start - 1 + lines)) {
    size += Buffer.byteLength(row) + 1;
    if (size > 6000) break;
    end++;
  }
  if (end < start) throw sessionDenied();
  return {
    path,
    commit,
    start,
    end,
    text: rows.slice(start - 1, end).join('\n'),
    next: end < rows.length ? end + 1 : null,
  };
}

export async function scanDirectory(repo: string, commit: string, scope: SessionScope, inspection: Inspection) {
  const { path, action, offset = 0, query } = inspection;
  if (!path || !visible(scope, path) || (action === 'search' && !query)) throw sessionDenied();
  const recursive = action === 'search';
  const entries = (await readTree(repo, commit, path, { recursive, pinned: true })).filter(
    (e) =>
      !e.symlink && visible(scope, e.path) && (e.type === GitTreeEntryType.Blob || e.type === GitTreeEntryType.Tree),
  );
  // 单次最多打开 24 个文本对象。返回每个文件第一次命中的行号，正文需另按行取证。
  const results: { path: string; line?: number; type: GitTreeEntryType }[] = [];
  let index = offset,
    size = 0;
  while (index < entries.length && index < offset + 24 && results.length < 12 && size < 3600) {
    const e = entries[index++];
    if (!e) break;
    if (recursive && query) {
      const text = await committedText(repo, commit, e.path);
      if (text === undefined) continue;
      const pos = text.indexOf(query);
      if (pos === -1) continue;
      results.push({ path: e.path, type: e.type, line: text.slice(0, pos).split('\n').length });
    } else results.push({ path: e.path, type: e.type });
    size += Buffer.byteLength(e.path) + 72;
  }
  return { commit, results, next: index < entries.length ? index : null };
}
