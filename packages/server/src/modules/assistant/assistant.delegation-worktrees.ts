import {
  AppError,
  type ApplyDelegation,
  applyDelegationOp,
  type DelegationChanges,
  type DelegationSource,
  discardDelegationWorktreeOp,
  ErrorCode,
  getDelegationChangesOp,
  DevelopmentWorkspaceKind as Kind,
  DevelopmentRole as Role,
} from '@aw/shared';
import { eq } from 'drizzle-orm';
import { implement } from '../../core/operations/operations.ts';
import { assertWritableCheckout, readStatus, runGit, unmergedFiles } from '../git/index.ts';
import type { assistantDelegationsTable as jobs } from './assistant.collaboration.table.ts';
import { assertDelegationScope, denied, hasActiveDelegation } from './assistant.collaboration-scope.ts';
import { assertSource, sourceChanged } from './assistant.delegation-checkout.ts';
import { canApply, delegationPatch, patchRevision } from './assistant.delegation-patch.ts';
import { delegationSource } from './assistant.delegation-source.ts';
import type { AssistantService, AssistantServiceDeps } from './assistant.service.ts';
import { assistantConversationsTable as chats } from './assistant.table.ts';

type Job = typeof jobs.$inferSelect;
type Meta = NonNullable<ReturnType<AssistantService['development']['workspaceMeta']>>;
type Ref = Pick<ApplyDelegation, 'id' | 'delegationId'>;

const occupied = () => new AppError(ErrorCode.AssistantWorkspaceBusy, 'Delegation or its workspace is still active');
const conflict = () =>
  new AppError(
    ErrorCode.GitCommandFailed,
    'The child changes conflict with the destination. Resolve the differences before applying.',
  );

export function createDelegationWorktrees(
  { db, locks, projects, log }: Pick<AssistantServiceDeps, 'db' | 'locks' | 'projects' | 'log'>,
  assistant: AssistantService,
  find: (id: string) => Job | undefined,
) {
  const { development } = assistant;
  function workspaceIdOf(conversationId: string) {
    return (
      db.select({ workspaceId: chats.workspaceId }).from(chats).where(eq(chats.id, conversationId)).get()
        ?.workspaceId ?? null
    );
  }
  function ownedIsolatedMeta(job: Job, childWorkspaceId?: string | null, parentWorkspaceId?: string | null) {
    const child = childWorkspaceId === undefined ? workspaceIdOf(job.childId) : childWorkspaceId;
    if (!child || (job.checkout && (!job.checkout.isolated || child !== job.checkout.workspaceId))) return undefined;
    const parent = parentWorkspaceId === undefined ? workspaceIdOf(job.parentId) : parentWorkspaceId;
    if (parent === child) return undefined;
    const meta = development.workspaceMeta(child);
    return meta?.kind === Kind.Isolated && meta.directory === job.directory ? meta : undefined;
  }
  function active({ id, delegationId }: Ref) {
    const job = find(delegationId);
    if (!job || job.parentId !== id)
      throw new AppError(ErrorCode.AssistantDelegationMissing, 'Delegation does not belong to this conversation');
    const meta = ownedIsolatedMeta(job);
    if (!meta || meta.released) throw sourceChanged();
    development.active(meta.id, meta.projectId);
    return { job, meta };
  }
  function requireIdle(job: Job, meta: Meta) {
    if (job.finishedAt === null || assistant.get(job.childId).busy || hasActiveDelegation(db, meta.id))
      throw occupied();
  }
  function mayApply(job: Job, meta: Meta) {
    const parent = assistant.get(job.parentId);
    if (
      job.role !== Role.Build ||
      assistant.get(job.childId).agent?.role !== Role.Build ||
      (parent.agent && parent.agent.role !== Role.Build)
    )
      throw denied();
    assertDelegationScope(db, job.childId, Role.Build);
    requireIdle(job, meta);
  }
  async function destination(job: Job, meta: Meta) {
    const target = await delegationSource(assistant, job.parentId, job.targetProjectId ?? undefined);
    if (target.projectId !== meta.projectId || target.directory === meta.directory) throw sourceChanged();
    if (job.checkout) assertSource(job.checkout.source, target, false);
    else if (target.workspaceId && development.active(target.workspaceId, target.projectId).branch !== target.branch)
      throw sourceChanged();
    return target;
  }
  async function hasConflict(source: string, target: string) {
    const [child, parent] = await Promise.all([unmergedFiles(source), unmergedFiles(target)]);
    return child.length > 0 || parent.length > 0;
  }
  // 独立短租约不会覆盖或释放一个正在运行的父会话所持有的写入权。
  function claim(source: string, target: string) {
    const [a, b]: [string, string] = source < target ? [source, target] : [target, source];
    const first = development.acquireWrite(a);
    try {
      const second = development.acquireWrite(b);
      return () => {
        second();
        first();
      };
    } catch (error) {
      first();
      throw error;
    }
  }
  async function preview(ref: Ref): Promise<DelegationChanges> {
    return locks.run(active(ref).meta.repoPath, async () => {
      const { job, meta } = active(ref);
      const child = await development.resolveCheckout(meta.projectId, meta.id);
      const { files, patch } = await delegationPatch(child.directory, meta.baseSha);
      const result: DelegationChanges = {
        files,
        branch: child.branch,
        commit: child.head,
        baseSha: meta.baseSha,
        target: null,
        revision: null,
        blocked: null,
      };
      try {
        const target = await destination(job, meta);
        const { projectId, workspaceId, directory, kind, branch, head } = target;
        result.target = {
          projectId,
          workspaceId,
          directory,
          kind,
          branch,
          head,
          projectName: projects.getRecord(projectId).name,
        };
        mayApply(job, meta);
        assertWritableCheckout(child, false);
        const release = claim(child.directory, directory);
        try {
          if (await hasConflict(child.directory, directory)) result.blocked = 'conflict';
          else if (!(await canApply(directory, patch)))
            result.blocked = (await canApply(directory, patch, true)) ? 'present' : 'conflict';
          else result.revision = patchRevision(job.id, meta.baseSha, child.head, patch, target);
        } finally {
          release();
        }
      } catch (error) {
        if (!(error instanceof AppError)) throw error;
        if (error.code === ErrorCode.AssistantWorkspaceBusy) result.blocked = 'busy';
        else if (error.code === ErrorCode.AssistantDelegationScope) result.blocked = 'scope';
        else if (error.code === ErrorCode.AssistantWorkspaceUnavailable || error.code === ErrorCode.ProjectNotFound)
          result.blocked = 'unavailable';
        else throw error;
      }
      return result;
    });
  }

  function checkTarget(job: Job, input: ApplyDelegation, target: DelegationSource) {
    // 只保留旧记录和同项目管理操作的无预览协议。新 session_spawn 结果始终绑定预览。
    const legacy = !job.checkout || !job.targetProjectId;
    if (legacy && target.workspaceId && !input.target && !input.revision) return;
    if (
      !input.revision ||
      !input.target ||
      input.target.projectId !== target.projectId ||
      input.target.workspaceId !== target.workspaceId
    )
      throw sourceChanged();
  }
  async function applyChanges(input: ApplyDelegation) {
    const { job, meta } = active(input);
    mayApply(job, meta);
    const target = await destination(job, meta);
    checkTarget(job, input, target);
    const release = claim(meta.directory, target.directory);
    try {
      const child = await development.resolveCheckout(meta.projectId, meta.id);
      assertWritableCheckout(child, false);
      const { files, patch } = await delegationPatch(child.directory, meta.baseSha);
      const revision = patchRevision(job.id, meta.baseSha, child.head, patch, target);
      if (input.revision && revision !== input.revision) throw sourceChanged();
      if ((await hasConflict(child.directory, target.directory)) || !(await canApply(target.directory, patch)))
        throw conflict();
      const [currentChild, currentTarget] = await Promise.all([
        development.resolveCheckout(meta.projectId, meta.id),
        destination(job, meta),
      ]);
      assertSource(target, currentTarget, true);
      assertWritableCheckout(currentChild, false);
      const current = active(input);
      if (
        current.meta.id !== meta.id ||
        child.identity !== currentChild.identity ||
        child.head !== currentChild.head ||
        child.directory !== currentChild.directory
      )
        throw sourceChanged();
      mayApply(current.job, current.meta);
      if (patch.length) await runGit(['apply', '--whitespace=nowarn'], { cwd: target.directory, input: patch });
      // 放开仓库锁到清理之间可能已有新改动。清理在自己的锁内再检查一次。
      async function unchanged() {
        const latest = await readStatus(child.directory, { readOnly: true });
        // 最终工作副本已合回，和它不同的暂存内容只有子树中保留了一份。
        if (latest.files.some(({ code }) => code !== '??' && !code.includes('.'))) throw occupied();
        const snapshot = await delegationPatch(child.directory, meta.baseSha, { verifyStaged: true });
        if (
          !snapshot.stagedIncluded ||
          latest.branch !== child.branch ||
          patchRevision(job.id, meta.baseSha, latest.commit, snapshot.patch, target) !== revision
        )
          throw occupied();
      }
      return { job, meta, appliedFiles: files.map((file) => file.path), unchanged };
    } finally {
      release();
    }
  }
  async function apply(input: ApplyDelegation) {
    const { job, meta, appliedFiles, unchanged } = await locks.run(active(input).meta.repoPath, () =>
      applyChanges(input),
    );
    let released = false;
    if (input.release) {
      try {
        await development.discard(meta.id, job.childId, unchanged);
        released = true;
      } catch (error) {
        const code = error instanceof AppError ? error.code : ErrorCode.InternalError;
        if (code !== ErrorCode.AssistantWorkspaceBusy && code !== ErrorCode.AssistantWorkspaceUnavailable) {
          // 空补丁没有写入目标，保留原清理错误。已合回时只需单独清理，不能让用户重复应用。
          if (appliedFiles.length === 0) throw error;
          log.error(
            {
              delegationId: job.id,
              workspaceId: meta.id,
              code,
              exitCode: error instanceof AppError ? error.details?.exitCode : undefined,
            },
            'delegation worktree cleanup failed after applying changes',
          );
        }
      }
    }
    assistant.publish(input.id);
    assistant.publish(job.childId);
    return { appliedFiles, released, empty: appliedFiles.length === 0 };
  }
  async function discard(ref: Ref) {
    const { job, meta } = active(ref);
    requireIdle(job, meta);
    assertWritableCheckout(await development.resolveCheckout(meta.projectId, meta.id), false);
    await development.discard(meta.id, job.childId);
    assistant.publish(ref.id);
    assistant.publish(job.childId);
  }
  return {
    workspaceIdOf,
    ownedIsolatedMeta,
    operations: [
      implement(getDelegationChangesOp, preview),
      implement(applyDelegationOp, apply),
      implement(discardDelegationWorktreeOp, discard),
    ],
  };
}
