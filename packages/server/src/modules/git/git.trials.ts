import { lstatSync, realpathSync } from 'node:fs';
import { mkdir, readdir, rename, rmdir, unlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { AppError, ErrorCode } from '@aw/shared';
import { z } from 'zod';
import type { Logger } from '../../core/logger.ts';
import { checkoutIdentity, registeredCheckoutIdentity } from './git.checkout.ts';
import { runGit } from './git.cli.ts';
import type { RepoLocks } from './git.lock.ts';

type TrialKind = 'module-trials' | 'runtime-checks';

function isTrialId(kind: TrialKind, id: string) {
  return kind === 'module-trials'
    ? /^trial-[A-Za-z0-9]+$/.test(id)
    : /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id);
}

// 只保留应用数据目录下两种试运行布局。其他仓库中同名的 checkout 或 worktree 不属于本服务。
export function trialCheckoutMatcher(dataDir: string) {
  const base = realpathSync(dataDir);
  return (directory: string) => {
    const [kind, id, name, extra] = relative(base, directory).split(sep);
    if (!id || extra !== undefined) return false;
    if (kind === 'module-trials') return isTrialId(kind, id) && name === 'checkout';
    return kind === 'runtime-checks' && isTrialId(kind, id) && name === 'worktree';
  };
}

const pathSchema = z.string().min(1).refine(isAbsolute);
const current = z.strictObject({
  version: z.literal(1),
  repoPath: pathSchema,
  source: z.string().min(1),
  identity: z.string().min(1).nullable(),
});
export const trialJournalSchema = z.union([current, z.strictObject({ repoPath: pathSchema })]);
type Trial = {
  root: string;
  name: 'checkout' | 'worktree';
  locks: RepoLocks;
  env?: NodeJS.ProcessEnv;
};

const changed = () => new AppError(ErrorCode.AssistantWorkspaceUnavailable, 'The trial checkout changed');

// 系统临时目录的上层路径可包含别名，试运行的根目录本身必须是真实目录。
function canonical(directory: string) {
  if (!lstatSync(directory).isDirectory()) throw changed();
  return realpathSync(directory);
}

// 数据目录可整体重定向，但试运行子目录不能把创建与清理带到登记范围之外。
export async function trialDirectory(path: string) {
  await mkdir(path, { recursive: true });
  return canonical(path);
}

export async function listTrialRoots(base: string, kind: TrialKind, log: Logger) {
  try {
    const directory = await trialDirectory(base);
    const entries = await readdir(directory, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory() && isTrialId(kind, entry.name))
      .map(({ name }) => ({ name, root: join(directory, name) }));
  } catch {
    log.warn({ kind }, 'trial directory unavailable during recovery');
    return [];
  }
}

function trialRoot(path: string) {
  canonical(dirname(path));
  return canonical(path);
}

function trialPath({ root, name }: Trial) {
  if (relative(root, realpathSync(root)) !== '') throw changed();
  return join(root, name);
}

// 两类临时检出都在创建前写明来源，创建完成后在首次执行命令前原子替换记录。
export async function prepareTrial(
  options: Omit<Trial, 'root'> & { createRoot(): Promise<string> },
  repository: string,
) {
  const repoPath = canonical(repository);
  const source = checkoutIdentity(repoPath);
  if (!source) throw changed();
  const { createRoot, ...rest } = options;
  const input = { ...rest, root: trialRoot(await createRoot()) };
  if (checkoutIdentity(repoPath) !== source) {
    await rmdir(input.root);
    throw changed();
  }
  const path = trialPath(input);
  const journal: z.infer<typeof current> = { version: 1, repoPath, source, identity: null };
  const file = join(input.root, 'journal.json');
  await writeFile(file, JSON.stringify(journal), { flag: 'wx' });
  function assertSource() {
    if (checkoutIdentity(repoPath) !== source || trialPath(input) !== path) throw changed();
  }
  function beforeSpawn() {
    assertSource();
    if (journal.identity === null || checkoutIdentity(path) !== journal.identity) throw changed();
  }
  return {
    path,
    repoPath,
    assertSource,
    beforeSpawn,
    async record() {
      assertSource();
      journal.identity = await registeredCheckoutIdentity(repoPath, path, null);
      if (!journal.identity) throw changed();
      const temporary = join(input.root, 'journal.pending');
      await writeFile(temporary, JSON.stringify(journal), { flag: 'wx' });
      await rename(temporary, file);
      beforeSpawn();
    },
    remove: () => removeTrial(input, journal),
  };
}

// 旧记录没有物理身份，必须核对两端 Git 登记和实际 detached HEAD。新版只允许清理原登记检出。
export async function removeTrial(options: Trial, journal: z.infer<typeof trialJournalSchema>) {
  const input = { ...options, root: trialRoot(options.root) };
  const { root, name, locks, env } = input;
  const repoPath = canonical(journal.repoPath);
  const path = trialPath(input);
  const metadata = name === 'checkout' && !('version' in journal) ? 'repository' : 'journal.json';
  await locks.run(repoPath, async () => {
    const source = checkoutIdentity(repoPath);
    if (!source || ('version' in journal && journal.source !== source)) throw changed();
    const entries = await readdir(root);
    if (entries.some((entry) => entry !== name && entry !== metadata)) throw changed();
    if (!lstatSync(path, { throwIfNoEntry: false })) return;
    if ('version' in journal && (!journal.identity || checkoutIdentity(path) !== journal.identity)) throw changed();
    const identity = await registeredCheckoutIdentity(repoPath, path, null);
    if (!identity || ('version' in journal && journal.identity !== identity) || checkoutIdentity(repoPath) !== source)
      throw changed();
    await runGit(['worktree', 'remove', '--force', '--', path], { cwd: repoPath, ...(env && { env }) });
  });
  // 只移除已知的记录文件和空目录，保留清理途中出现的其他内容。
  await unlink(join(root, metadata));
  await rmdir(root);
}
