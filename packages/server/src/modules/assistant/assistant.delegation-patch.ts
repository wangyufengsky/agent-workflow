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

// 同一份临时索引给出文件、统计、冲突预检和实际补丁。不触碰子树自己的暂存区。
export async function delegationPatch(directory: string, baseSha: string) {
  const temp = await mkdtemp(join(tmpdir(), 'aw-delegation-index-'));
  try {
    const env = { ...gitProcessEnvironment(), GIT_INDEX_FILE: join(temp, 'index') };
    const options = { cwd: directory, env, verbatim: true };
    await runGit(['read-tree', 'HEAD'], options);
    await runGit(['add', '-A'], options);
    const diff = (...args: string[]) =>
      runGit(['diff', '--no-ext-diff', '--no-textconv', '-M', '--cached', ...args, baseSha, '--'], options);
    const [names, counts, changes] = await Promise.all([
      diff('--name-status', '-z'),
      diff('--numstat', '-z'),
      diff('--binary', '--full-index'),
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
    return { files, patch: changes.stdout };
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

export function patchRevision(
  jobId: string,
  baseline: string,
  head: string | null,
  patch: string,
  target: DelegationSource,
) {
  return createHash('sha256')
    .update(JSON.stringify([jobId, baseline, head, target.revision, target.head]))
    .update(patch)
    .digest('hex');
}

export async function canApply(directory: string, patch: string, reverse = false) {
  if (!patch) return true;
  const result = await runGit(['apply', '--check', '--whitespace=nowarn', ...(reverse ? ['--reverse'] : [])], {
    cwd: directory,
    input: patch,
    okExitCodes: [0, 1],
  });
  return result.exitCode === 0;
}
