export { type BoundCheckout, type BoundCheckoutDeps, boundCheckout, specialistLaunch } from './git.bound-checkout.ts';
export {
  assertWritableCheckout,
  checkoutIdentity,
  mergeSource,
  type ResolveCheckout,
  type ResolvedCheckout,
  registeredCheckoutIdentity,
} from './git.checkout.ts';
export {
  backendCommitter,
  commitsExist,
  type GitOptions,
  type GitResult,
  gitFailure,
  gitProcessEnvironment,
  installGitProcessEnvironment,
  runGit,
} from './git.cli.ts';
export { withGitCommitTree } from './git.commit-tree.ts';
export {
  diffChangeFile,
  diffCommits,
  diffCommitsFile,
  diffStaged,
  diffUnstaged,
  diffWorktree,
  diffWorktreeFile,
  fileChangedBetween,
  limitDiff,
  parseNameStatus,
  parseNumstat,
  pathsOutsideDiffScope,
} from './git.diff.ts';
export { initRepository, listUnignoredFiles } from './git.init.ts';
export { matchesCheckoutHead, matchesLinkedCheckout, readCheckoutHead } from './git.linked-checkout.ts';
export { createRepoLocks, type RepoLocks } from './git.lock.ts';
export { beforeArgs, type LogFilter, readCommit, readLog, readRevisions } from './git.log.ts';
export {
  branchExists,
  readCheckedOutBranch,
  readDefaultBranch,
  readGitVersion,
  readHead,
  readOriginUrl,
  readRepoRoot,
  resolveCommit,
} from './git.queries.ts';
export { distance, fetchAll, type GitRef, isAncestor, listBranches, mergeBase } from './git.refs.ts';
export { fetchRemote, type GitNetwork, isPushRejected, originEnv, pushToOrigin } from './git.remote.ts';
export { locateOpencodeShell, locateShell } from './git.shell.ts';
export {
  hasMergeHead,
  readConfiguredIdentity,
  readFetchedAt,
  readIdentity,
  readOperation,
  readStatus,
  unmergedFiles,
  type WorkTreeStatus,
} from './git.status.ts';
export { readFile, readTree } from './git.tree.ts';
export {
  listTrialRoots,
  prepareTrial,
  removeTrial,
  trialCheckoutMatcher,
  trialDirectory,
  trialJournalSchema,
} from './git.trials.ts';
export { type GitWorktree, listWorktrees } from './git.worktrees.ts';
export {
  commit,
  createBranch,
  deleteBranch,
  fastForward,
  hasStagedChanges,
  isValidBranchName,
  readUpstream,
  stage,
  switchBranch,
  unstage,
} from './git.write.ts';
