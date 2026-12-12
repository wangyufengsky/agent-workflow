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
import type { RolesService } from '../roles/index.ts';
import type { TasksService } from '../tasks/index.ts';
import type { WorkflowsService } from '../workflows/index.ts';
import type { AssistantService, AssistantServiceDeps } from './assistant.service.ts';
import { createTaskFollowupsRepo } from './assistant.tasks.repo.ts';
import { createTransferRepo } from './assistant.transfers.repo.ts';
import { prepareAssistantMessage } from './assistant.workbench.ts';
import { readTransferBaseline } from './assistant.workspaces.ts';

type Dependencies = Pick<
  AssistantServiceDeps,
  'db' | 'skills' | 'projects' | 'locks' | 'attachments' | 'clock' | 'unit'
> & {
  tasks: TasksService;
  roles: RolesService;
  workflows: WorkflowsService;
};

type Baseline = { ref: string; commit: string };
const changed = (current?: Baseline) =>
  new AppError(ErrorCode.AssistantTransferChanged, 'Task inputs changed since preview', current);

export function selectedMessages(conversations: AssistantService, { id, seq }: Pick<TransferSource, 'id' | 'seq'>) {
  conversations.get(id);
  if (seq === undefined) return;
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
  function inspect({ id, projectId, workflowId }: TransferTargetInput, { ref, commit }: Baseline) {
    const c = id ? conversations.get(id) : undefined;
    if (c && c.projectId !== null && c.projectId !== projectId) throw changed();
    const workflow = workflows.get(workflowId);
    const keys = workflows.rolesOf(workflow);
    const members = roles.list().filter((r) => keys.has(r.key));
    if (keys.size !== members.length) throw changed();
    const bound = skills.forWorkflow(projectId, workflow.key);
    const revision = createHash('sha256')
      .update(
        JSON.stringify([
          c?.workspace?.id ?? null,
          projectId,
          projects.getRecord(projectId).repoPath,
          workflowId,
          ref,
          commit,
          members.map((r) => [r.id, r.updatedAt]),
          bound.map((s) => [s.id, s.version, s.roleIds]),
        ]),
      )
      .digest('hex');
    return { revision, bound, roles: members.map((r) => r.name) };
  }
  function baseline({ id, projectId, ref }: TransferTargetInput) {
    const c = id ? conversations.get(id) : undefined;
    if (c && c.projectId !== null && c.projectId !== projectId) throw changed();
    if (id && c?.workspace?.status === DevelopmentWorkspaceStatus.Ready)
      return readTransferBaseline(conversations.workspaceOf(id).directory, null, ref);
    const project = projects.getRecord(projectId);
    return readTransferBaseline(project.repoPath, project.defaultBranch, ref);
  }
  async function preview(input: TransferTargetInput) {
    const current = await baseline(input);
    const { revision, bound, roles } = inspect(input, current);
    return {
      ...current,
      roles,
      revision,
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
      selectedMessages(conversations, source);
      const { attachmentIds } = await prepareAssistantMessage(conversations, deps, {
        id,
        workspaceFiles,
        attachmentIds: task.attachmentIds,
      });
      const { ref, commit } = await baseline(target);
      return tasks.create(
        { ...task, attachmentIds },
        (taskId) => {
          repo.add({ taskId, conversationId: id, seq: seq ?? conversations.nextTranscriptSeq(id), requestId });
          followups.insert(taskId, id, deps.clock.now());
          deps.unit.afterCommit(() => conversations.recordTransfer(id, taskId, repo.title(taskId), seq));
        },
        () => {
          const existing = repo.find(id, requestId);
          if (existing) return { existing };
          const { revision, bound } = inspect(target, { ref, commit });
          if (revision !== source.revision) throw changed({ ref, commit });
          const selected = skills.forTransfer(source.skills, task.projectId);
          return { baseCommit: commit, skills: mergeSkills(bound, selected) };
        },
      );
    }),
  ];
}
