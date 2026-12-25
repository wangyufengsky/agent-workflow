import { mkdtemp, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { AppError, ErrorCode } from '@aw/shared';
import type { Logger } from '../../core/logger.ts';
import {
  listTrialRoots,
  prepareTrial,
  type RepoLocks,
  removeTrial,
  runGit,
  trialDirectory,
  trialJournalSchema,
} from '../git/index.ts';

/** A detached trial worktree never creates a task branch or writes to the user's checkout. */
export async function createRuntimeWorktree(root: string, repoPath: string, baseline: string, locks: RepoLocks) {
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(baseline))
    throw new AppError(ErrorCode.ValidationFailed, 'A module trial needs a full commit ID');
  async function createRoot() {
    return mkdtemp(join(await trialDirectory(root), 'trial-'));
  }
  const trial = await prepareTrial({ createRoot, name: 'checkout', locks }, repoPath);
  try {
    await locks.run(trial.repoPath, async () => {
      trial.assertSource();
      await runGit(['worktree', 'add', '--detach', '--', trial.path, baseline], { cwd: trial.repoPath });
      await trial.record(baseline);
    });
  } catch (error) {
    await trial.remove();
    throw error;
  }
  return {
    path: trial.path,
    baseCommit: baseline.toLowerCase(),
    assertCheckout: trial.assertCheckout,
    remove: trial.remove,
  };
}

export async function recoverRuntimeWorktrees(root: string, locks: RepoLocks, log: Logger): Promise<void> {
  for (const { root: scratch } of await listTrialRoots(root, 'module-trials', log)) {
    try {
      const files = await readdir(scratch);
      const journal = files.includes('journal.json')
        ? JSON.parse(await readFile(join(scratch, 'journal.json'), 'utf8'))
        : { repoPath: await readFile(join(scratch, 'repository'), 'utf8') };
      await removeTrial({ root: scratch, name: 'checkout', locks }, trialJournalSchema.parse(journal));
    } catch (error) {
      const code = error instanceof AppError ? error.code : 'unavailable';
      log.warn({ code, scratch }, 'module runtime checkout recovery failed');
    }
  }
}
