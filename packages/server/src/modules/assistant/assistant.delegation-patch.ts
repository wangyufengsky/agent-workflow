import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type DelegationSource, DiffFileStatus } from '@aw/shared';
import { gitProcessEnvironment, parseNameStatus, parseNumstat, runGit } from '../git/index.ts';

const DIFF_STATUS_CODE: Record<DiffFileStatus, string> = {
  [DiffFileStatus.Added]: 'A ',
  [DiffFileStatus.Modified]: 'M ',
  [DiffFileStatus.Deleted]: 'D ',
  [DiffFileStatus.Renamed]: 'R ',
};

// git add -f 的新文件可能被临时索引忽略，但它们已经不是未跟踪文件。
// 按 Git 转义路径后的整行比较模式、完整对象 ID 和路径。关闭重命名配对，避免额外文件干扰匹配。
async function includesStagedChanges(directory: string, snapshot: NodeJS.ProcessEnv) {
  const raw = (env: NodeJS.ProcessEnv) =>
    runGit(['diff-index', '--cached', '--raw', '--no-abbrev', '--no-renames', '--no-color', 'HEAD', '--'], {
      cwd: directory,
      env,
      encoding: 'latin1',
    });
  const staged = await raw(gitProcessEnvironment());
  if (!staged.stdout) return true;
  const included = new Set((await raw(snapshot)).stdout.split('\n'));
  return staged.stdout.split('\n').every((entry) => included.has(entry));
}

// 同一份临时索引给出文件、统计、冲突预检和实际补丁。不触碰子树自己的暂存区。
export async function delegationPatch(directory: string, baseSha: string, cleanup?: { verifyStaged: boolean }) {
  const temp = await mkdtemp(join(tmpdir(), 'aw-delegation-index-'));
  try {
    const env = { ...gitProcessEnvironment(), GIT_INDEX_FILE: join(temp, 'index') };
    const options = { cwd: directory, env, verbatim: true };
    await runGit(['read-tree', 'HEAD'], options);
    await runGit(['add', '-A'], options);
    const diff = (...args: string[]) => [
      'diff',
      '--no-ext-diff',
      '--no-textconv',
      '-M',
      '--cached',
      ...args,
      baseSha,
      '--',
    ];
    const [names, counts, changes] = await Promise.all([
      runGit(diff('--name-status', '-z'), options),
      runGit(diff('--numstat', '-z'), options),
      // --binary 也会生成普通文本块，其中的非 UTF-8 内容必须逐字节透传给 git apply。
      runGit(diff('--binary', '--full-index'), { ...options, encoding: 'latin1' }),
    ]);
    const statMap = parseNumstat(counts.stdout);
    const files = parseNameStatus(names.stdout).map((entry) => {
      const stat = statMap.get(entry.path);
      return {
        code: DIFF_STATUS_CODE[entry.status],
        path: entry.path,
        ...(entry.oldPath !== undefined && { oldPath: entry.oldPath }),
        original: false,
        ...(stat && stat.additions !== null && { additions: stat.additions }),
        ...(stat && stat.deletions !== null && { deletions: stat.deletions }),
      };
    });
    const stagedIncluded = cleanup?.verifyStaged && (await includesStagedChanges(directory, env));
    return { files, patch: Buffer.from(changes.stdout, 'latin1'), stagedIncluded };
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

export function patchRevision(
  jobId: string,
  baseline: string,
  head: string | null,
  patch: Buffer,
  target: DelegationSource,
) {
  return createHash('sha256')
    .update(JSON.stringify([jobId, baseline, head, target.revision, target.head]))
    .update(patch)
    .digest('hex');
}

export async function canApply(directory: string, patch: Buffer, reverse = false) {
  if (patch.length === 0) return true;
  const result = await runGit(['apply', '--check', '--whitespace=nowarn', ...(reverse ? ['--reverse'] : [])], {
    cwd: directory,
    input: patch,
    okExitCodes: [0, 1],
  });
  return result.exitCode === 0;
}
