import { lstatSync, realpathSync } from 'node:fs';
import { mkdir, open, readdir, rename, rmdir, unlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { AppError, ErrorCode, fullGitCommitShaSchema } from '@aw/shared';
import { z } from 'zod';
import type { Logger } from '../../core/logger.ts';
import { checkoutIdentity, registeredCheckoutIdentity } from './git.checkout.ts';
import { runGit } from './git.cli.ts';
import { matchesLinkedCheckout } from './git.linked-checkout.ts';
import type { RepoLocks } from './git.lock.ts';
import { gitPath } from './git.status.ts';

type TrialKind = 'module-trials' | 'runtime-checks';

function isTrialId(kind: TrialKind, id: string) {
  return kind === 'module-trials'
    ? /^trial-[A-Za-z0-9]+$/.test(id)
    : /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id);
}

// 只保留应用数据目录下两种试运行布局。其他仓库中同名的 checkout 或 worktree 不属于本服务。
export function trialCheckoutMatcher(dataDir: string) {
  const base = realpathSync.native(dataDir);
  return (directory: string) => {
    const [kind, id, name, extra] = relative(base, directory).split(sep);
    if (!id || extra !== undefined) return false;
    if (kind === 'module-trials') return isTrialId(kind, id) && name === 'checkout';
    return kind === 'runtime-checks' && isTrialId(kind, id) && name === 'worktree';
  };
}

const pathSchema = z.string().min(1).refine(isAbsolute);
const legacy = z.strictObject({
  version: z.literal(1),
  repoPath: pathSchema,
  source: z.string().min(1),
  identity: z.string().min(1).nullable(),
});
const current = legacy.extend({ version: z.literal(2), baseline: fullGitCommitShaSchema.nullable() });
export const trialJournalSchema = z.union([current, legacy, z.strictObject({ repoPath: pathSchema })]);
type Trial = {
  root: string;
  name: 'checkout' | 'worktree';
  locks: RepoLocks;
  env?: NodeJS.ProcessEnv;
};

const changed = () => new AppError(ErrorCode.AssistantWorkspaceUnavailable, 'The trial checkout changed');

// Windows 临时目录可带 8.3 短名。和项目登记的 fs.promises.realpath 及 Git 一样取磁盘长名。
// 上层目录可包含别名，试运行的根目录本身必须是真实目录。
function canonical(directory: string) {
  if (!lstatSync(directory).isDirectory()) throw changed();
  return realpathSync.native(directory);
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
  if (relative(root, realpathSync.native(root)) !== '') throw changed();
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
  const journal: z.infer<typeof current> = { version: 2, repoPath, source, identity: null, baseline: null };
  const file = join(input.root, 'journal.json');
  await writeFile(file, JSON.stringify(journal), { flag: 'wx' });
  function assertSource() {
    if (checkoutIdentity(repoPath) !== source || trialPath(input) !== path) throw changed();
  }
  function assertCheckout() {
    assertSource();
    if (!journal.identity || checkoutIdentity(path) !== journal.identity) throw changed();
    requireBaseline(repoPath, path, journal.baseline);
  }
  return {
    path,
    repoPath,
    assertSource,
    assertCheckout,
    async record(baseline: string) {
      assertSource();
      // 以创建命令指定的提交为准。检出钩子或外部操作可能已改写 HEAD。
      journal.baseline = baseline.toLowerCase();
      journal.identity = await registeredCheckoutIdentity(repoPath, path, null);
      assertCheckout();
      const temporary = join(input.root, 'journal.pending');
      await writeFile(temporary, JSON.stringify(journal), { flag: 'wx' });
      await rename(temporary, file);
      assertCheckout();
    },
    remove: () => removeTrial(input, journal),
  };
}

function requireBaseline(repoPath: string, path: string, baseline: string | null) {
  if (!baseline || !matchesLinkedCheckout(repoPath, path, { detached: baseline })) throw changed();
}

// 两种旧记录都没存原始提交。只信该检出 HEAD 从全零开始的创建记录，日志缺失或已截断时留下现场。
async function legacyBaseline(path: string) {
  const file = await gitPath(path, 'logs/HEAD');
  if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) throw changed();
  const log = await open(file, 'r');
  try {
    // 只读两个最长 64 位的 Git 对象 ID 和分隔符，不扫描历史或输出身份信息。
    const { buffer, bytesRead } = await log.read(Buffer.alloc(130));
    const fields = buffer.toString('utf8', 0, bytesRead).split(' ', 3);
    const sha = fields[1];
    if (
      fields.length < 3 ||
      !sha ||
      !fullGitCommitShaSchema.safeParse(sha).success ||
      fields[0] !== '0'.repeat(sha.length)
    )
      throw changed();
    return sha;
  } finally {
    await log.close();
  }
}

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
    if (!identity || ('version' in journal && journal.identity !== identity)) throw changed();
    const recorded = 'baseline' in journal;
    const baseline = recorded ? journal.baseline : await legacyBaseline(path);
    if (!recorded) {
      // 即使不用 --force，Git 也会丢弃忽略文件。旧检出只回收可证明干净的一份。
      const status = await runGit(
        ['--no-optional-locks', 'status', '--porcelain', '--ignored', '--untracked-files=all'],
        {
          cwd: path,
        },
      );
      if (status.stdout) throw changed();
    }
    if (checkoutIdentity(repoPath) !== source || checkoutIdentity(path) !== identity) throw changed();
    requireBaseline(repoPath, path, baseline);
    await runGit(['worktree', 'remove', ...(recorded ? ['--force'] : []), '--', path], {
      cwd: repoPath,
      ...(env && { env }),
    });
  });
  // 只移除已知的记录文件和空目录，保留清理途中出现的其他内容。
  await unlink(join(root, metadata));
  await rmdir(root);
}
