import { createHash } from 'node:crypto';
import {
  AppError,
  DevelopmentWorkspaceStatus,
  ErrorCode,
  listTaskTransfersOp,
  type SkillSnapshot,
  TranscriptEntryKind,
  type TransferSource,
  type TransferTargetInput,
  transferTargetOp,
  transferTaskOp,
} from '@aw/shared';
import { implement } from '../../core/operations/operations.ts';
import { readStatus, resolveCommit } from '../git/index.ts';
import type { RolesService } from '../roles/index.ts';
import type { TasksService } from '../tasks/index.ts';
import type { WorkflowsService } from '../workflows/index.ts';
import type { AssistantService, AssistantServiceDeps } from './assistant.service.ts';
import { createTaskFollowupsRepo } from './assistant.tasks.repo.ts';
import { createTransferRepo } from './assistant.transfers.repo.ts';
import { prepareAssistantMessage } from './assistant.workbench.ts';

type Dependencies = Pick<AssistantServiceDeps, 'db' | 'skills' | 'projects' | 'locks' | 'attachments' | 'clock'> & {
  tasks: TasksService;
  roles: RolesService;
  workflows: WorkflowsService;
};

const changed = () => new AppError(ErrorCode.AssistantTransferChanged, 'Task inputs changed since preview');

function selectedMessages(conversations: AssistantService, { id, seq }: TransferSource) {
  let before: number | undefined;
  do {
    const page = conversations.history(id, before);
    if (
      page.entries.some(
        (e) => e.seq === seq && (e.kind === TranscriptEntryKind.UserMessage || e.kind === TranscriptEntryKind.Text),
      )
    )
      return;
    before = page.before ?? undefined;
  } while (before !== undefined);
  throw changed();
}

function mergeSkills(bound: SkillSnapshot[], selected: SkillSnapshot[]) {
  const all = new Map(bound.map((item) => [item.name, item]));
  for (const item of selected) {
    const existing = all.get(item.name);
    if (existing && (existing.id !== item.id || existing.version !== item.version)) throw changed();
    // 强制绑定可能仅给某一角色。再次手选同一版本不能移除该限制。
    if (!existing) all.set(item.name, item);
  }
  return [...all.values()];
}

export function createTransferOperations(deps: Dependencies, conversations: AssistantService) {
  const { db, tasks, skills, workflows, projects, roles } = deps;
  const repo = createTransferRepo(db);
  const followups = createTaskFollowupsRepo(db);
  function inspect({ id, projectId, workflowId }: TransferTargetInput, commit: string) {
    const c = conversations.get(id);
    if (c.projectId !== null && c.projectId !== projectId) throw changed();
    const workflow = workflows.get(workflowId);
    const keys = workflows.rolesOf(workflow);
    const members = roles.list().filter((r) => keys.has(r.key));
    if (keys.size !== members.length) throw changed();
    const bound = skills.forWorkflow(projectId, workflow.key);
    const revision = createHash('sha256')
      .update(
        JSON.stringify([
          id,
          projectId,
          projects.getRecord(projectId).repoPath,
          workflowId,
          commit,
          members.map((r) => [r.id, r.updatedAt]),
          bound.map((s) => [s.id, s.version, s.roleIds]),
        ]),
      )
      .digest('hex');
    return { revision, bound, roles: members.map((r) => r.name) };
  }
  function baseline(input: TransferTargetInput) {
    const project = projects.getRecord(input.projectId);
    return resolveCommit(project.repoPath, input.ref ?? `refs/heads/${project.defaultBranch}`);
  }
  async function preview(input: TransferTargetInput) {
    const commit = await baseline(input);
    const { revision, bound, roles } = inspect(input, commit);
    const c = conversations.get(input.id);
    const cwd =
      c.workspace?.status === DevelopmentWorkspaceStatus.Ready
        ? conversations.workspaceOf(input.id).directory
        : projects.getRecord(input.projectId).repoPath;
    const { files } = await readStatus(cwd, { readOnly: true, includeUntracked: 'all' });
    return {
      commit,
      roles,
      revision,
      changes: files.map((f) => f.path),
      bound: bound.map(({ name, id, version }) => ({ name, id, version })),
    };
  }
  return [
    implement(listTaskTransfersOp, () => repo.list()),
    implement(transferTargetOp, preview),
    implement(transferTaskOp, async ({ source, task }) => {
      const { id, seq, requestId, workspaceFiles } = source;
      const prior = repo.find(id, requestId);
      if (prior) return tasks.detail(prior);
      const target = { ...source, projectId: task.projectId, workflowId: task.workflowId };
      const commit = await baseline(target);
      selectedMessages(conversations, source);
      const { attachmentIds } = await prepareAssistantMessage(conversations, deps, {
        id,
        workspaceFiles,
        attachmentIds: task.attachmentIds,
      });
      return tasks.create(
        { ...task, attachmentIds },
        (taskId) => {
          repo.add({ taskId, conversationId: id, seq, requestId });
          followups.insert(taskId, id, deps.clock.now());
        },
        () => {
          const existing = repo.find(id, requestId);
          if (existing) return { existing };
          const { revision, bound } = inspect(target, commit);
          if (revision !== source.revision) throw changed();
          const selected = skills.forTransfer(source.skills, task.projectId);
          return { baseCommit: commit, skills: mergeSkills(bound, selected) };
        },
      );
    }),
  ];
}
