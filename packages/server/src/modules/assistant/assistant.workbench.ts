import { createHash } from 'node:crypto';
import { lstat, readdir, readFile, stat } from 'node:fs/promises';
import { relative, resolve, sep } from 'node:path';
import {
  AppError,
  ATTACHMENT_BYTES_MAX,
  ATTACHMENTS_PER_INPUT_MAX,
  AttachmentLimit,
  compactAssistantOp,
  ErrorCode,
  getAssistantTodosOp,
  getWorkspaceChangesOp,
  getWorkspaceDiffOp,
  listCompactionsOp,
  listWorkspaceFilesOp,
  readWorkspaceFileOp,
  type SendAssistantMessageRequest,
  type WorkspaceDiffSide,
  type WorkspaceFile,
  type WorkspaceReference,
} from '@aw/shared';
import { implement } from '../../core/operations/operations.ts';
import { linesOf, locateRepoFile } from '../../core/repo-files.ts';
import { attachmentText } from '../attachments/index.ts';
import { diffChangeFile, limitDiff, parseNumstat, readStatus, runGit } from '../git/index.ts';
import type { AssistantService, AssistantServiceDeps } from './assistant.service.ts';

type Dependencies = Pick<AssistantServiceDeps, 'locks' | 'projects' | 'attachments'>;
type Scope = { id: string; workspaceId: string };
const invalid = (path: string, reason: string) =>
  new AppError(ErrorCode.AttachmentSourceInvalid, 'The workspace file is unavailable', { path, reason });

async function ignored(cwd: string, paths: string[]) {
  if (!paths.length) return new Set<string>();
  const { stdout } = await runGit(['check-ignore', '--stdin', '-z'], {
    cwd,
    input: `${paths.join('\0')}\0`,
    okExitCodes: [0, 1],
  });
  return new Set(stdout.split('\0').filter(Boolean));
}

async function locate(cwd: string, path: string, kind: 'directory' | 'file') {
  const entry = await locateRepoFile(cwd, path, kind);
  if (typeof entry === 'string') throw invalid(path, entry);
  if (path !== entry.relativePath) throw invalid(path, 'outside');
  if (path) {
    // 链接目标也必须在可见文件范围内；先由 locateRepoFile 核对根目录。
    const target = relative(cwd, entry.real).split(sep).join('/');
    if ((await ignored(cwd, [...new Set([path, target])])).size) throw invalid(path, 'ignored');
  }
  return entry;
}

async function listFiles(cwd: string, path = '', q = '', mode?: 'paths') {
  if (mode === 'paths' || q.trim()) {
    const query = q.trim().toLowerCase();
    const { stdout } = await runGit(['ls-files', '--cached', '--others', '--exclude-standard', '-z'], { cwd });
    const results = [
      ...new Set(stdout.split('\0').filter((name) => name && (!query || name.toLowerCase().includes(query)))),
    ];
    return { items: results.map((path) => ({ path, directory: false })) };
  }
  const dir = await locate(cwd, path, 'directory');
  const children = (await readdir(dir.real, { withFileTypes: true }))
    .filter((child) => child.name !== '.git' && (child.isFile() || child.isDirectory() || child.isSymbolicLink()))
    .map((child) => ({ path: path ? `${path}/${child.name}` : child.name, directory: child.isDirectory() }));
  const hidden = await ignored(
    cwd,
    children.map((child) => child.path),
  );
  return {
    items: children
      .filter((child) => !hidden.has(child.path))
      .sort((a, b) => Number(b.directory) - Number(a.directory) || a.path.localeCompare(b.path)),
  };
}

export async function read(cwd: string, path: string): Promise<WorkspaceFile> {
  const { real } = await locate(cwd, path, 'file');
  return readContent(real, path);
}

async function readContent(real: string, path: string): Promise<WorkspaceFile> {
  const { size } = await stat(real);
  if (size > ATTACHMENT_BYTES_MAX) return { kind: 'large', size };
  const bytes = await readFile(real);
  try {
    return {
      kind: 'text',
      content: attachmentText(bytes, path),
      version: createHash('sha256').update(bytes).digest('hex'),
    };
  } catch (err) {
    if (err instanceof AppError && err.code === ErrorCode.AttachmentInvalidType) return { kind: 'binary' };
    throw err;
  }
}

function underLock<T>(
  conversations: AssistantService,
  deps: Dependencies,
  { id, workspaceId }: Scope,
  run: (cwd: string) => Promise<T>,
) {
  const { projectId } = conversations.workspaceOf(id, workspaceId);
  const project = deps.projects.getRecord(projectId);
  return deps.locks.run(project.repoPath, () => run(conversations.workspaceOf(id, workspaceId).directory));
}

/** 图片和 Office 文件没有行号。仍从当前会话绑定的工作区读取，沿用文件树的可见性与附件解析。 */
export function snapshotWorkspaceFile(
  conversations: AssistantService,
  deps: Dependencies,
  scope: Scope & { path: string },
) {
  return underLock(conversations, deps, scope, async (cwd) => {
    const { projectId } = conversations.workspaceOf(scope.id, scope.workspaceId);
    const file = await locate(cwd, scope.path, 'file');
    return deps.attachments.snapshotProjectFile(
      { projectId, path: scope.path },
      { workspaceId: scope.workspaceId, file },
    );
  });
}

async function snapshot(cwd: string, ref: WorkspaceReference) {
  const file = await read(cwd, ref.path);
  if (file.kind !== 'text' || file.version !== ref.version)
    throw new AppError(ErrorCode.WorkspaceFileChanged, 'Workspace file changed', { path: ref.path });
  if (!ref.lines) return file.content;
  const lines = linesOf(file.content);
  if (ref.lines.to > lines.length) throw invalid(ref.path, 'lines');
  return `${lines.slice(ref.lines.from - 1, ref.lines.to).join('\n')}\n`;
}

/** 发送时从会话实际目录核对所有选区，统一进入原附件预算和历史。 */
export async function prepareAssistantMessage<
  T extends Pick<SendAssistantMessageRequest, 'id' | 'attachmentIds' | 'workspaceFiles'>,
>(conversations: AssistantService, deps: Dependencies, input: T) {
  const { workspaceFiles, ...message } = input;
  const ids = message.attachmentIds ?? [];
  // 原消息已有独立快照，目录释放后仍可交接。另行指定的工作区附件必须核对来源。
  const sent = new Set(ids.length ? conversations.listAttachments(input.id).map((item) => item.id) : []);
  for (const id of ids) {
    if (sent.has(id)) continue;
    const { origin } = deps.attachments.get(id);
    if (origin && 'workspaceId' in origin && origin.workspaceId)
      conversations.workspaceOf(input.id, origin.workspaceId);
  }
  const first = workspaceFiles?.[0];
  if (!workspaceFiles || !first) return message;
  if (ids.length + workspaceFiles.length > ATTACHMENTS_PER_INPUT_MAX)
    throw new AppError(ErrorCode.AttachmentTooLarge, 'Too many attachments', {
      reason: AttachmentLimit.Count,
      limit: ATTACHMENTS_PER_INPUT_MAX,
    });
  const workspace = conversations.workspaceOf(input.id, first.workspaceId);
  if (workspaceFiles.some((ref) => ref.workspaceId !== workspace.id)) throw invalid(first.path, 'outside');
  const snapshots = await underLock(conversations, deps, { id: input.id, workspaceId: workspace.id }, (cwd) =>
    Promise.all(workspaceFiles.map(async (ref) => ({ ref, text: await snapshot(cwd, ref) }))),
  );
  const saved = await Promise.all(
    snapshots.map(({ ref, text }) => deps.attachments.saveWorkspaceFile(workspace.projectId, ref, text)),
  );
  return { ...message, attachmentIds: [...ids, ...saved.map((file) => file.id)] };
}

const UNTRACKED_STAT_MAX_BYTES = 1024 * 1024;
type NumstatEntry = { additions: number | null; deletions: number | null };
type LineStats = { additions: number; deletions: number };
const isUnmerged = (code: string) => code.includes('U') || code === 'AA' || code === 'DD';

async function numstatMap(cwd: string, args: string[]): Promise<Map<string, NumstatEntry>> {
  const { stdout } = await runGit(args, { cwd });
  return parseNumstat(stdout);
}

function combineNumstat(staged: NumstatEntry | undefined, unstaged: NumstatEntry | undefined): LineStats | undefined {
  if (!staged && !unstaged) return undefined;
  if (staged?.additions === null || staged?.deletions === null) return undefined;
  if (unstaged?.additions === null || unstaged?.deletions === null) return undefined;
  return {
    additions: (staged?.additions ?? 0) + (unstaged?.additions ?? 0),
    deletions: (staged?.deletions ?? 0) + (unstaged?.deletions ?? 0),
  };
}

async function countUntrackedLines(cwd: string, path: string): Promise<LineStats | undefined> {
  try {
    const fullPath = resolve(cwd, path);
    const info = await lstat(fullPath);
    if (!info.isFile() || info.size > UNTRACKED_STAT_MAX_BYTES) return undefined;
    const bytes = await readFile(fullPath);
    if (bytes.includes(0)) return undefined;
    if (bytes.length === 0) return { additions: 0, deletions: 0 };
    let additions = 0;
    for (const byte of bytes) {
      if (byte === 0x0a) additions += 1;
    }
    if (bytes[bytes.length - 1] !== 0x0a) additions += 1;
    return { additions, deletions: 0 };
  } catch {
    // 未跟踪文件在 status 与 stat 之间可能被移除、改为目录或不可读，跳过统计而不中断变更列表。
    return undefined;
  }
}

const status = (cwd: string) => readStatus(cwd, { readOnly: true, includeUntracked: 'all' });
async function changes(cwd: string, originalPaths: string[]) {
  const { branch, commit, files } = await status(cwd);
  if (!files.length) return { branch, commit, files: [] };
  const original = new Set(originalPaths);
  const hasTracked = files.some((file) => file.code !== '??' && !isUnmerged(file.code));
  const [stagedStats, unstagedStats] = hasTracked
    ? await Promise.all([
        numstatMap(cwd, ['--no-optional-locks', 'diff', '--cached', '--numstat', '-z', '-M', '--diff-filter=u']),
        numstatMap(cwd, ['--no-optional-locks', 'diff', '--numstat', '-z', '-M', '--diff-filter=u']),
      ])
    : [new Map<string, NumstatEntry>(), new Map<string, NumstatEntry>()];
  const items = await Promise.all(
    files.map(async (file) => {
      const stats =
        file.code === '??'
          ? await countUntrackedLines(cwd, file.path)
          : isUnmerged(file.code)
            ? undefined
            : combineNumstat(stagedStats.get(file.path), unstagedStats.get(file.path));
      return {
        ...file,
        original: original.has(file.path) || (file.oldPath !== undefined && original.has(file.oldPath)),
        ...(stats ?? {}),
      };
    }),
  );
  return { branch, commit, files: items };
}
async function diff(cwd: string, path: string, side: WorkspaceDiffSide) {
  const file = (await status(cwd)).files.find((f) => f.path === path);
  if (!file) throw invalid(path, 'missing');
  if (side === 'conflict') {
    // 以单方版本作基线，避免三方 combined diff 不能在逐行查看器定位。
    const base = ['DU', 'UA'].includes(file.code) ? '--theirs' : '--ours';
    const { stdout } = await runGit(
      ['--literal-pathspecs', 'diff', '--no-ext-diff', '--no-textconv', base, '--', path],
      { cwd, verbatim: true },
    );
    return limitDiff(path, stdout);
  }
  return limitDiff(path, await diffChangeFile(cwd, path, side === 'staged', file.oldPath));
}

export function workbenchOperations(
  conversations: AssistantService,
  deps: Dependencies & Pick<AssistantServiceDeps, 'opencode'>,
) {
  const scoped = <T>(input: Scope, run: (cwd: string) => Promise<T>) => underLock(conversations, deps, input, run);
  function browse<T>(
    { id, workspaceId, projectId }: { id: string; workspaceId?: string | undefined; projectId?: string | undefined },
    run: (cwd: string) => Promise<T>,
  ) {
    if (workspaceId) return scoped({ id, workspaceId }, run);
    // 锁内再次核对会话，避免排队时改绑项目后仍读到原目录。
    function selectedProject() {
      const c = conversations.get(id);
      if (!projectId || c.workspace || c.projectId !== projectId)
        throw new AppError(ErrorCode.AssistantWorkspaceUnavailable, 'Project is not selected in this conversation', {
          id,
        });
      return deps.projects.getRepository(projectId).repoPath;
    }
    return deps.locks.run(selectedProject(), () => run(selectedProject()));
  }
  async function todos(id: string) {
    const { directory, sessionId } = conversations.contextSource(id);
    return { items: sessionId === null ? [] : await deps.opencode.sessionTodos({ directory, sessionId }) };
  }
  return [
    implement(listWorkspaceFilesOp, (input) => browse(input, (cwd) => listFiles(cwd, input.path, input.q, input.mode))),
    implement(readWorkspaceFileOp, (input) =>
      input.source === 'conversation'
        ? readContent(conversations.fileOf(input.id, input.path), input.path)
        : browse(input, (cwd) => read(cwd, input.path)),
    ),
    implement(getWorkspaceChangesOp, (input) =>
      browse(input, (cwd) =>
        changes(cwd, input.workspaceId ? conversations.workspaceOf(input.id, input.workspaceId).originalPaths : []),
      ),
    ),
    implement(getWorkspaceDiffOp, (input) => browse(input, (cwd) => diff(cwd, input.path, input.side))),
    implement(getAssistantTodosOp, ({ id }) => todos(id)),
    implement(listCompactionsOp, ({ id }) => conversations.listCompactions(id)),
    implement(compactAssistantOp, ({ id }) => conversations.compact(id)),
  ];
}
