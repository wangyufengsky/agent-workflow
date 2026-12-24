import {
  gitBranchesOp,
  gitChangeFileOp,
  gitChangesOp,
  gitCommitOp,
  gitCreateBranchOp,
  gitCreateCommitOp,
  gitCreatePullRequestOp,
  gitDeleteBranchOp,
  gitDiffFileOp,
  gitDiffOp,
  gitFetchOp,
  gitFileOp,
  gitLogOp,
  gitMergeOp,
  gitMergeWithAiOp,
  gitPullOp,
  gitPushOp,
  gitPushPreviewOp,
  gitStageOp,
  gitStatusOp,
  gitSwitchBranchOp,
  gitTreeOp,
  gitUnstageOp,
  listWorktreesOp,
  pruneWorktreesOp,
} from '@aw/shared';
import { implement } from '../../core/operations/operations.ts';
import type { RepositoryService } from './repository.service.ts';
import type { RepositoryWrites } from './repository.write.ts';

export function repositoryOperations(repository: RepositoryService, writes: RepositoryWrites) {
  return [
    implement(gitStatusOp, (target) => repository.status(target)),
    implement(gitBranchesOp, async (target) => ({ items: await repository.branches(target) })),
    implement(gitLogOp, ({ ref, limit, cursor, author, search, before, ...target }) =>
      repository.log(target, ref, limit, cursor, { author, search, before }),
    ),
    implement(gitCommitOp, ({ sha, parent, ...target }) => repository.commit(target, sha, parent)),
    implement(gitDiffOp, ({ from, to, ...target }) => repository.diff(target, from, to)),
    implement(gitDiffFileOp, ({ from, to, path, ...target }) => repository.diffFile(target, from, to, path)),
    implement(gitTreeOp, async ({ ref, path, ...target }) => ({ items: await repository.tree(target, ref, path) })),
    implement(gitFileOp, ({ ref, path, ...target }) => repository.file(target, ref, path)),
    implement(gitFetchOp, ({ id }, execution) => repository.fetch(id, execution)),
    implement(gitChangesOp, (target) => repository.changes(target)),
    implement(gitChangeFileOp, ({ path, side, ...target }) => repository.changeFile(target, path, side === 'staged')),
    implement(gitStageOp, (target, execution) => writes.stage(target, target.paths, execution)),
    implement(gitUnstageOp, (target, execution) => writes.unstage(target, target.paths, execution)),
    implement(gitCreateCommitOp, (target, execution) => writes.commit(target, target.message, execution)),
    implement(gitPushPreviewOp, ({ id, branch }) => writes.pushPreview(id, branch)),
    implement(gitPushOp, ({ id, branch }, execution) => writes.push(id, branch, execution)),
    implement(gitPullOp, (target, execution) => writes.pull(target, execution)),
    implement(gitCreateBranchOp, ({ name, startPoint, switch: andSwitch, ...target }, execution) =>
      writes.createBranch(target, name, startPoint, andSwitch, execution),
    ),
    implement(gitSwitchBranchOp, (target, execution) => writes.switchBranch(target, target.branch, execution)),
    implement(gitDeleteBranchOp, ({ id, name, force }, execution) => writes.deleteBranch(id, name, force, execution)),
    implement(gitMergeOp, ({ id, ...input }, execution) => writes.merge(id, input, execution)),
    implement(gitMergeWithAiOp, ({ id, source, target }, execution) =>
      writes.mergeWithAi(id, source, target, execution),
    ),
    implement(gitCreatePullRequestOp, ({ id, ...input }, execution) => writes.createPullRequest(id, input, execution)),
    implement(listWorktreesOp, async ({ id }) => ({ items: await repository.worktrees(id) })),
    implement(pruneWorktreesOp, async ({ id }, execution) => ({ items: await repository.prune(id, execution) })),
  ];
}
