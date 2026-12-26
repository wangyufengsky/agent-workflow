import { createHash } from 'node:crypto';
import {
  AppError,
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
import { resolveCommit, runGit } from '../git/index.ts';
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
    const entry = page.entries.find((e) => e.seq === seq);
    if (entry?.kind === TranscriptEntryKind.UserMessage) return entry.seq;
    // 转交仍定位原回复。只有回复明确记载了发起者时，才可沿用那条用户发言的待办。
    if (entry?.kind === TranscriptEntryKind.Text) return entry.sourceSeq;
    before = page.before ?? undefined;
  } while (before !== undefined);
  throw changed();
}

function mergeSkills(bound: SkillSnapshot[], selected: SkillSnapshot[]) {
  const all = new Map(bound.map((item) => [item.name, item]));
  for (const item of selected) {
    const existing = all.get(item.name);
    if (existing && (existing.id !== item.id || existing.version !== item.version)) throw changed();
    // 同一版本已有角色授权时，保留角色范围和按需加载方式。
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
          projects.getRepository(projectId).repoPath,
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
  async function baseline({ id, projectId, ref }: TransferTargetInput) {
    const c = id ? conversations.recordOf(id) : undefined;
    if (c && c.projectId !== null && c.projectId !== projectId) throw changed();
    const project = projects.getRepository(projectId);
    const workspace = c?.workspaceId ? conversations.development.workspaceMeta(c.workspaceId) : undefined;
    if (workspace?.released) {
      // 已释放的检出只保留消息快照和 Git 分支，不能从主目录补取当前改动或解释未限定的 HEAD。
      const branch = conversations.development.info(workspace.id).branch;
      if (workspace.repoPath !== project.repoPath || workspace.projectId !== projectId || !branch) throw changed();
      const chosen = ref ?? branch;
      let selected = chosen;
      if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(chosen)) {
        // 仅允许仓库共享的完整引用或唯一短名称。@、HEAD、reflog 等工作树局部表达式已没有现场。
        const refs = await runGit(['for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes', 'refs/tags'], {
          cwd: project.repoPath,
        });
        const matches = refs.stdout
          .split('\n')
          .filter((item) => item === chosen || item.replace(/^refs\/(heads|remotes|tags)\//, '') === chosen);
        if (matches.length !== 1 || !matches[0]) throw changed();
        selected = matches[0];
      }
      return { ref: ref ?? branch, commit: await resolveCommit(project.repoPath, selected), changes: [] };
    }
    const { directory } = await conversations.development.resolveCheckout(projectId, c?.workspaceId ?? undefined);
    return readTransferBaseline(directory, c?.workspaceId ? null : project.defaultBranch, ref);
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
      const userSeq = selectedMessages(conversations, source);
      const { attachmentIds } = await prepareAssistantMessage(conversations, deps, {
        id,
        workspaceFiles,
        attachmentIds: task.attachmentIds,
      });
      const { ref, commit } = await baseline(target);
      // 并发重放可返回另一请求已经创建的任务。仅真实创建者的回调能确定原消息。
      let createdFrom: number | undefined;
      const created = await tasks.create(
        { ...task, attachmentIds },
        (taskId) => {
          repo.add({ taskId, conversationId: id, seq: seq ?? conversations.nextTranscriptSeq(id), requestId });
          followups.insert(taskId, id, deps.clock.now());
          createdFrom = userSeq;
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
      conversations.linkTask(id, created, createdFrom);
      return created;
    }),
  ];
}
