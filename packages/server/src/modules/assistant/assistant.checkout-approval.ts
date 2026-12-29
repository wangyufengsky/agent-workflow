import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  AppError,
  assistantGitTargetSchema,
  ErrorCode,
  followUpKnowledgeOp,
  GitCheckoutKind,
  GitReviewTarget,
  gitCheckoutTargetSchema,
  gitCreateBranchOp,
  gitCreateCommitOp,
  gitCreatePullRequestOp,
  gitDeleteBranchOp,
  gitFetchOp,
  gitMergeOp,
  gitMergeWithAiOp,
  gitPullOp,
  gitPushOp,
  gitReviewTargetInputSchema,
  gitSwitchBranchOp,
  hasCodeSource,
  isSshOperation,
  type OperationContract,
  OperationRisk,
  type PermissionMode,
  pruneWorktreesOp,
  startGitReviewOp,
} from '@aw/shared';
import { z } from 'zod';
import type { OperationImpl } from '../../core/operations/operations.ts';
import {
  assertWritableCheckout,
  diffStaged,
  listBranches,
  mergeSource,
  type ResolvedCheckout,
  readUpstream,
  resolveCommit,
  runGit,
} from '../git/index.ts';
import type { ProjectsService } from '../projects/index.ts';
import { withinMode } from './assistant.collaboration-scope.ts';

type Origin = { id: string; projectId: string | null; workspaceId: string | null };

export const checkoutApprovalSchema = z.strictObject({
  target: assistantGitTargetSchema,
  origin: z.string().nullable(),
  identity: z.string(),
  index: z.string().optional(),
  destination: z.string().optional(),
});
export type CheckoutApproval = z.infer<typeof checkoutApprovalSchema>;

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const targetFields = gitCheckoutTargetSchema.strip();

function referenceNames(operationId: string, input: Record<string, unknown>) {
  if (operationId === gitMergeOp.id || operationId === gitMergeWithAiOp.id) return [input.source, input.target];
  if (operationId === gitCreateBranchOp.id) return [input.startPoint];
  if (operationId === gitDeleteBranchOp.id) return [input.name];
  if (operationId === gitPushOp.id || operationId === gitSwitchBranchOp.id) return [input.branch];
  return [];
}

/** 按 Git 展开后的真实目的地比较。URL 可能含令牌，绝不进入确认卡、日志或数据库。 */
export async function gitDestination(directory: string, push: boolean) {
  const result = await runGit(['remote', 'get-url', ...(push ? ['--push'] : []), '--all', 'origin'], {
    cwd: directory,
    okExitCodes: [0, 2, 128],
    verbatim: true,
  });
  return hash(result.stdout);
}

async function destinations(
  op: string,
  directory: string,
  projectId: string,
  projects: Pick<ProjectsService, 'hostingTarget'>,
) {
  if (op === gitPushOp.id) return { remote: 'origin', destination: await gitDestination(directory, true) };
  if (op === gitCreatePullRequestOp.id) {
    const effective = await projects.hostingTarget(projectId);
    if (!effective)
      throw new AppError(ErrorCode.HostingNotConfigured, 'No hosting provider for this project', { id: projectId });
    return { remote: effective.ref.repo, destination: hash(JSON.stringify(effective)) };
  }
  if (op === gitFetchOp.id) {
    const remotes = await runGit(['remote', '-v'], { cwd: directory, verbatim: true });
    return { destination: hash(remotes.stdout) };
  }
  if (op === gitPullOp.id) {
    const upstream = await readUpstream(directory);
    if (upstream) {
      const { stdout } = await runGit(['remote', 'get-url', '--all', upstream.remote], {
        cwd: directory,
        okExitCodes: [0, 2, 128],
      });
      return { remote: upstream.remote, destination: hash(JSON.stringify([upstream, stdout])) };
    }
  }
  return {};
}

export function createCheckoutApprovals(
  conversations: {
    development: {
      resolveForConversation(origin: Origin, projectId: string, workspaceId?: string): Promise<ResolvedCheckout>;
    };
    verifyOperation(id: string, contract: OperationContract): Origin & { permissionMode: PermissionMode };
  },
  projects: Pick<ProjectsService, 'getRepository' | 'hostingTarget'>,
  pruneTargets: import('../repository/index.ts').RepositoryService['pruneTargets'],
) {
  const { development } = conversations;
  async function capture(
    c: Origin,
    contract: OperationContract,
    input: Record<string, unknown>,
  ): Promise<CheckoutApproval | undefined> {
    if (hasCodeSource(contract) && contract.risk !== OperationRisk.Read && input.projectId !== undefined) {
      if (typeof input.projectId !== 'string')
        throw new AppError(ErrorCode.ValidationFailed, 'A workspace needs an AW project');
      const workspaceId = typeof input.workspaceId === 'string' ? input.workspaceId : undefined;
      const { identity, branch, head, isolated } = await development.resolveForConversation(
        c,
        input.projectId,
        workspaceId,
      );
      return {
        target: { projectId: input.projectId, ...(workspaceId && { workspaceId }), branch, head, isolated },
        origin: c.workspaceId,
        identity,
      };
    }
    if (
      contract.risk === OperationRisk.Read ||
      (!contract.id.startsWith('git.') && contract.id !== pruneWorktreesOp.id && contract.id !== startGitReviewOp.id)
    )
      return;
    const { id, checkout } = targetFields.parse(input);
    const review = contract.id === startGitReviewOp.id ? gitReviewTargetInputSchema.parse(input.target) : undefined;
    // 仓库交付没有 checkout 入参，仍需明确发起来源，不能拿项目主树的 HEAD 代替工作分支。
    const workspaceId = review
      ? review.kind === GitReviewTarget.Worktree
        ? review.workspaceId
        : undefined
      : checkout?.kind === GitCheckoutKind.Workspace
        ? checkout.workspaceId
        : !contract.input.shape.checkout && id === c.projectId
          ? (c.workspaceId ?? undefined)
          : undefined;
    const resolved = await development.resolveForConversation(c, id, workspaceId);
    const { directory, branch, head, identity, isolated } = resolved;
    const op = contract.id;
    if (!review)
      assertWritableCheckout(
        resolved,
        op === gitPullOp.id || op === gitSwitchBranchOp.id || (op === gitCreateBranchOp.id && input.switch === true),
      );
    const project = projects.getRepository(id);
    const names =
      review?.kind === GitReviewTarget.Commit
        ? [review.sha]
        : review?.kind === GitReviewTarget.Branch
          ? [review.branch, 'refs/heads/' + project.defaultBranch]
          : review?.kind === GitReviewTarget.Range || review?.kind === GitReviewTarget.Compare
            ? [review.from, review.to]
            : referenceNames(op, input);
    const refs = await Promise.all(
      names.map(async (value, i) => {
        const name = z.string().parse(value);
        if (review?.kind === GitReviewTarget.Branch && i === 0)
          return { name, sha: (await mergeSource(directory, name)).sha };
        if (op === gitSwitchBranchOp.id) {
          const branch = (await listBranches(directory)).find((b) => b.name === name);
          if (!branch) throw new AppError(ErrorCode.NotFound, 'No such branch', { object: name });
          return { name, sha: branch.commit };
        }
        if (i === 0 && (op === gitMergeOp.id || op === gitMergeWithAiOp.id))
          return { name, sha: (await mergeSource(directory, name)).sha };
        const local =
          op === gitDeleteBranchOp.id ||
          op === gitPushOp.id ||
          (i === 1 && (op === gitMergeOp.id || op === gitMergeWithAiOp.id));
        return { name, sha: await resolveCommit(directory, local ? 'refs/heads/' + name : name) };
      }),
    );
    const { remote, destination } = await destinations(
      op,
      op === gitPullOp.id ? directory : project.repoPath,
      id,
      projects,
    );
    let staged: string[] | undefined;
    let index: string | undefined;
    if (op === gitCreateCommitOp.id) {
      const files = await diffStaged(directory);
      staged = files.flatMap((file) => (file.oldPath ? [file.oldPath, file.path] : [file.path]));
      const { stdout } = await runGit(['ls-files', '--stage', '-z'], { cwd: directory, verbatim: true });
      index = hash(stdout);
    }
    return {
      target: {
        projectId: id,
        isolated,
        branch,
        head,
        ...(workspaceId && { workspaceId }),
        ...(staged && { staged }),
        ...(op === pruneWorktreesOp.id && { prune: pruneTargets(id).map(({ id, branch }) => ({ id, branch })) }),
        ...(refs.length > 0 && { refs }),
        ...(remote && { remote }),
      },
      origin: c.workspaceId,
      identity,
      ...(index && { index }),
      ...(destination && { destination }),
    };
  }

  /** 旧卡无 checkout，保留旧操作的主目录语义。手动确认与原生写入各自占用，只有同一活跃回合可以复用。 */
  function guarded(
    impl: OperationImpl,
    id: string,
    expected: CheckoutApproval | undefined,
    immediate: boolean,
    lifetime?: AbortSignal,
  ): OperationImpl {
    const source = hasCodeSource(impl.contract) || impl.contract.id === followUpKnowledgeOp.id;
    const ssh = isSshOperation(impl.contract.id);
    if (!ssh && !source && (impl.contract.risk === OperationRisk.Read || (!expected && !impl.contract.projectContext)))
      return impl;
    return {
      contract: impl.contract,
      run: async (raw) => {
        const parsed = impl.contract.input.parse(raw);
        const revalidate = async (phase?: 'launch', requiredMode?: PermissionMode) => {
          if (phase !== 'launch') lifetime?.throwIfAborted();
          const verify = () => {
            const current = conversations.verifyOperation(id, impl.contract);
            if (requiredMode && !withinMode(current.permissionMode, requiredMode))
              throw new AppError(ErrorCode.McpToolNotAllowed, 'Specialist permissions exceed the current conversation');
            return current;
          };
          const current = verify();
          if (!expected) return;
          const actual = await capture(current, impl.contract, parsed);
          // 专员读取现场和未提交审查都以启动时的工作树为准。允许同分支继续提交，
          // 仍比较实际分支、登记目录和权限，游离 HEAD、指定版本及写操作保留精确基准。
          if (
            actual &&
            expected.target.branch !== null &&
            (source ||
              (impl.contract.id === startGitReviewOp.id &&
                gitReviewTargetInputSchema.parse(parsed.target).kind === GitReviewTarget.Worktree))
          )
            actual.target.head = expected.target.head;
          // 逐棵清理会让已处理项目从清单中消失。新出现的候选不能借用上一次授权。
          if (
            actual?.target.prune &&
            expected.target.prune &&
            actual.target.prune.every((tree) =>
              expected.target.prune?.some((old) => old.id === tree.id && old.branch === tree.branch),
            )
          )
            actual.target.prune = expected.target.prune;
          if (!isDeepStrictEqual(expected, actual))
            throw new AppError(
              ErrorCode.AssistantWorkspaceUnavailable,
              'Git target, staged files or destination changed. Review the current target and request confirmation again.',
              { id: expected.target.projectId },
            );
          if (phase !== 'launch') lifetime?.throwIfAborted();
          verify();
        };
        if (source || ssh) await revalidate();
        // 确认可能晚于申请，审查只继承实际启动时会话的档位，不采纳模型或旧确认卡的权限值。
        const input =
          impl.contract.id === startGitReviewOp.id
            ? { ...parsed, permissionMode: conversations.verifyOperation(id, impl.contract).permissionMode }
            : raw;
        return impl.run(input, {
          ...((immediate || ssh) && { ownerId: id }),
          ...(ssh && { signal: lifetime }),
          revalidate,
        });
      },
    };
  }
  return { capture, guarded };
}
