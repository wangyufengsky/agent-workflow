import { readFile } from 'node:fs/promises';
import {
  AppError,
  type DiffFile,
  DiffSide,
  ErrorCode,
  FINDING_PROBLEM_HINT,
  FindingProblemCode,
  type GitFindingInput,
  GitReviewTarget,
  type GitReviewTargetInput,
} from '@aw/shared';
import { linesOf, locateRepoFile } from '../../core/repo-files.ts';
import { diffCommits, diffWorktree, mergeBase, mergeSource, type ResolvedCheckout, runGit } from '../git/index.ts';

/** 启动时冻结比较基准（27 §4.2）。to 为空时相对所选工作树读取未提交改动。 */
export type ResolvedTarget = {
  target: GitReviewTarget;
  label: string;
  from: string;
  to: string | null;
  /** The commit's parent compared with (1-based); null for other targets. */
  parent: number | null;
  files: DiffFile[];
};

const short = (sha: string) => sha.slice(0, 7);

async function commitOf(repo: string, ref: string): Promise<string> {
  const { stdout, exitCode } = await runGit(
    ['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`],
    {
      cwd: repo,
      okExitCodes: [0, 1],
    },
  );
  if (exitCode !== 0) throw new AppError(ErrorCode.NotFound, `${ref} is not a commit`, { object: ref });
  return stdout.trim();
}

/** The parent a commit is compared with (1-based), or the empty tree for a root commit. */
async function parentOf(repo: string, sha: string, parent: number): Promise<string> {
  const { stdout } = await runGit(['rev-list', '--parents', '-n', '1', sha], { cwd: repo });
  const parents = stdout.trim().split(' ').slice(1);
  if (parents.length === 0) {
    return (await runGit(['hash-object', '-t', 'tree', '/dev/null'], { cwd: repo })).stdout.trim();
  }
  const base = parents[parent - 1];
  if (base === undefined) throw new AppError(ErrorCode.NotFound, `${sha} has no parent ${parent}`, { object: sha });
  return base;
}

export async function resolveTarget(
  { directory: repo, head, branch }: ResolvedCheckout,
  defaultBranch: string,
  input: GitReviewTargetInput,
): Promise<ResolvedTarget> {
  switch (input.kind) {
    case GitReviewTarget.Worktree: {
      if (head === null) throw new AppError(ErrorCode.GitBaseBranchNotFound, 'Workspace has no commit', { branch });
      return {
        target: input.kind,
        label: branch ?? short(head),
        from: head,
        to: null,
        parent: null,
        files: await diffWorktree(repo, head),
      };
    }
    case GitReviewTarget.Commit: {
      const to = await commitOf(repo, input.sha);
      const from = await parentOf(repo, to, input.parent ?? 1);
      return {
        target: input.kind,
        label: short(to),
        from,
        to,
        parent: input.parent ?? 1,
        files: await diffCommits(repo, from, to),
      };
    }
    case GitReviewTarget.Branch: {
      const { sha: to } = await mergeSource(repo, input.branch);
      const from = await mergeBase(repo, await commitOf(repo, 'refs/heads/' + defaultBranch), to);
      return {
        target: input.kind,
        label: input.branch,
        from,
        to,
        parent: null,
        files: await diffCommits(repo, from, to),
      };
    }
    case GitReviewTarget.Range: {
      const to = await commitOf(repo, input.to);
      const from = await mergeBase(repo, await commitOf(repo, input.from), to);
      return {
        target: input.kind,
        label: `${input.from}..${input.to}`,
        from,
        to,
        parent: null,
        files: await diffCommits(repo, from, to),
      };
    }
    case GitReviewTarget.Compare: {
      const [from, to] = await Promise.all([commitOf(repo, input.from), commitOf(repo, input.to)]);
      return {
        target: input.kind,
        label: `${short(from)} → ${short(to)}`,
        from,
        to,
        parent: null,
        files: await diffCommits(repo, from, to),
      };
    }
  }
}

/** How the reviewer reads the diff (its first message, 27 §4.3). */
export function readCommands(target: ResolvedTarget): string {
  if (target.target === GitReviewTarget.Compare) {
    return `- \`git diff -M ${target.from} ${target.to}\`\n- Read the old and new source with \`git show ${target.from}:<old-path>\` and \`git show ${target.to}:<new-path>\`.`;
  }
  if (target.to !== null) return `- \`git diff ${target.from} ${target.to}\` (one file: add \`-- <path>\`)`;
  return [
    `- \`git diff ${target.from}\` for tracked files (staged and unstaged changes together)`,
    '- untracked files are new: read them whole with the read tool',
  ].join('\n');
}

/** Lines of a file in a commit, or in the worktree when `rev` is null; undefined when it does not exist there. */
async function lineCount(repo: string, rev: string | null, path: string): Promise<number | undefined> {
  let text: string;
  if (rev === null) {
    const file = await locateRepoFile(repo, path);
    if (typeof file === 'string') return undefined;
    text = await readFile(file.real, 'utf8');
  } else {
    const result = await runGit(['show', `${rev}:${path}`], { cwd: repo, okExitCodes: [0, 128], verbatim: true });
    if (result.exitCode !== 0) return undefined;
    text = result.stdout;
  }
  return linesOf(text).length;
}

/** `submit_findings` validation (27 §4.4): files of the reviewed diff, lines inside the side they name. */
export async function validateFindings(
  repo: string,
  target: Pick<ResolvedTarget, 'from' | 'to' | 'files'>,
  findings: readonly GitFindingInput[],
): Promise<void> {
  const paths = new Map(target.files.map((f) => [f.path, f]));
  const problems: Array<{ index: number; code: FindingProblemCode; hint: string; lineCount?: number }> = [];
  for (const [index, finding] of findings.entries()) {
    const file =
      paths.get(finding.path) ??
      (finding.side === DiffSide.Old ? target.files.find((f) => f.oldPath === finding.path) : undefined);
    if (!file) {
      problems.push({ index, code: FindingProblemCode.PathNotInDiff, hint: FINDING_PROBLEM_HINT.PATH_NOT_IN_DIFF });
      continue;
    }
    if (finding.line === undefined) continue;
    const rev = finding.side === DiffSide.Old ? target.from : target.to;
    const lines = await lineCount(repo, rev, finding.side === DiffSide.Old ? (file.oldPath ?? file.path) : file.path);
    const end = finding.end_line ?? finding.line;
    if (lines === undefined || end < finding.line || end > lines) {
      problems.push({
        index,
        code: FindingProblemCode.LineOutOfRange,
        hint: FINDING_PROBLEM_HINT.LINE_OUT_OF_RANGE,
        ...(lines === undefined ? {} : { lineCount: lines }),
      });
    }
  }
  if (problems.length > 0) {
    throw new AppError(ErrorCode.GitReviewFindingsInvalid, 'Some findings do not match the reviewed diff', {
      problems,
      files: [...paths.keys()],
    });
  }
}
