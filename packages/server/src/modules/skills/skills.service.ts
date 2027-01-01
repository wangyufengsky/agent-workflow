import { randomUUID } from 'node:crypto';
import type { Prompts } from '@aw/builtin';
import {
  AppError,
  builtinSkillId,
  type ContextBudgetSnapshot,
  type ContextToolSizes,
  ErrorCode,
  isWorkflowRole,
  type ProjectSkillBinding,
  type RoleSkillScope,
  type SaveSkill,
  SKILL_SELECTION_MAX,
  type SkillBindingScope,
  type SkillImport,
  type SkillRef,
  type SkillSnapshot,
  USER_SKILL_PROMPT_MAX_BYTES,
  type UserSkillDTO,
  type UserSkillScope,
  type WorkflowSkillScope,
} from '@aw/shared';
import { DEFAULT_BYTES_PER_TOKEN, IMAGE_TOKEN_ESTIMATE, SOFT_BUDGET_RATIO, toolCost } from '@aw/shared/context';
import type { Db } from '../../core/db/database.ts';
import type { UnitOfWork } from '../../core/db/unit-of-work.ts';
import { toolEnvironment } from '../../core/tool-environment.ts';
import { contextBasePrompt, type OpencodeClient, type OpencodeModel } from '../opencode/index.ts';
import type { ProjectsService } from '../projects/index.ts';
import type { RolesService } from '../roles/index.ts';
import type { WorkflowsService } from '../workflows/index.ts';
import { invalidPackage } from './skill-error.ts';
import { type HostSnapshot, hostCatalog, hostFile, hostPaths } from './skill-host.ts';
import { checkSkillLimits } from './skill-limits.ts';
import { assistantSkillPrompt, parseSkillMarkdown, snapshotSkill, withUserSkills } from './skill-markdown.ts';
import { discoverSkills, previewSkill } from './skill-sources.ts';
import { createSkillVersions } from './skill-versions.ts';
import { readBuiltinSkills } from './skills.catalog.ts';
import { createSkillsRepo, type SkillBindingRow } from './skills.repo.ts';

const workflowScopeKey = ({ projectId, workflowKey }: WorkflowSkillScope) => JSON.stringify([projectId, workflowKey]);
const toScope = ({ projectId, workflowKey, roleIds }: SkillBindingRow): WorkflowSkillScope => ({
  projectId,
  workflowKey,
  roleIds,
});

type AssistantSelection = SkillRef & Pick<SkillSnapshot, 'automatic'>;

type PromptScope = {
  sessionId: string;
  directory: string;
  model: string | null;
  execution: boolean;
  agent: string;
  imageCount: number;
};

export type FixedPromptCost = { tools: number; protocol: number; media: number };

export function createSkillsService(deps: {
  prompts: Prompts;
  db: Db;
  unit: UnitOfWork;
  projects: ProjectsService;
  workflows: WorkflowsService;
  roles: RolesService;
  env: NodeJS.ProcessEnv;
  skillsDir: string;
  opencode: OpencodeClient;
  budget(sessionId: string): ContextBudgetSnapshot | undefined;
  toolBytes(
    execution: boolean,
    sessionId: string,
    directory: string,
    model: string | null,
  ): Promise<ContextToolSizes> | undefined;
  dataDir: string;
}) {
  const { db, unit, projects, workflows, roles, skillsDir } = deps;
  const repo = createSkillsRepo(db);
  const versions = createSkillVersions(deps.dataDir, repo, unit);
  const root = (projectId?: string) =>
    projectId === undefined ? undefined : projects.getRepository(projectId).repoPath;
  function checkProject(skill: UserSkillDTO, projectId?: string | null) {
    if (skill.projectId !== undefined && skill.projectId !== projectId)
      throw new AppError(ErrorCode.SkillAssistantDisabled, 'Skill belongs to another project', { id: skill.id });
  }
  const notFound = (id: string) => new AppError(ErrorCode.SkillNotFound, `Skill ${id} not found`, { id });
  const get = (id: string) => {
    const skill = repo.find(id);
    if (skill === undefined) throw notFound(id);
    return skill;
  };
  const selected = (ids: string[]) => {
    if (ids.length === 0) return [];
    const unique = [...new Set(ids)];
    const records = new Map(repo.many(unique).map((skill) => [skill.id, skill]));
    return unique.map((id) => {
      const skill = records.get(id);
      if (skill === undefined) throw notFound(id);
      return skill;
    });
  };
  // 一次核对整组选用资格。版本和正文仍由原消息决定，不能用库中同名的新版本替代。
  function eligiblePackages(refs: AssistantSelection[], projectId: string | null) {
    const ids = refs.map((ref) => ref.id).filter((id) => !id.startsWith('builtin:'));
    const records = new Map((ids.length ? repo.many(ids) : []).map((skill) => [skill.id, skill]));
    for (const { id, automatic } of refs) {
      const skill = records.get(id);
      if (
        !skill?.assistantEnabled ||
        (skill.projectId !== undefined && skill.projectId !== projectId) ||
        (automatic && !skill.assistantAuto)
      )
        records.delete(id);
    }
    return records;
  }
  const content = (source: string, id: string) => {
    const header = parseSkillMarkdown(source);
    const taken = repo.byName(header.name);
    if (taken !== undefined && taken.id !== id) {
      throw new AppError(ErrorCode.SkillNameTaken, `Skill name ${header.name} already exists`, { name: header.name });
    }
    return { id, ...header, source };
  };

  function bindings(projectId: string): ProjectSkillBinding[] {
    projects.getRecord(projectId);
    const byWorkflow = Map.groupBy(repo.projectBindings(projectId), ({ workflowKey }) => workflowKey);
    return Array.from(byWorkflow, ([workflowKey, rows]) => ({
      projectId,
      workflowKey,
      skillIds: rows.map(({ skillId }) => skillId),
    }));
  }

  function validateScopes(scopes: SkillBindingScope[]) {
    const workflowKeys = new Set(workflows.list().map(({ key }) => key));
    const roleIds = new Set(
      roles
        .list()
        .filter(isWorkflowRole)
        .map(({ id }) => id),
    );
    const projectIds = new Set(projects.list().map(({ id }) => id));
    const seen = new Set<string>();
    for (const scope of scopes) {
      const key = JSON.stringify([scope.projectId, 'workflowKey' in scope ? scope.workflowKey : null]);
      if (seen.has(key)) throw new AppError(ErrorCode.ValidationFailed, 'Duplicate skill scope');
      seen.add(key);
      if (scope.projectId !== null && !projectIds.has(scope.projectId)) {
        throw new AppError(ErrorCode.ProjectNotFound, `Project ${scope.projectId} not found`, { id: scope.projectId });
      }
      if ('workflowKey' in scope && !workflowKeys.has(scope.workflowKey)) {
        throw new AppError(ErrorCode.WorkflowNotFound, `Workflow ${scope.workflowKey} not found`, {
          key: scope.workflowKey,
        });
      }
      const missing = scope.roleIds?.find((id) => !roleIds.has(id));
      if (missing !== undefined)
        throw new AppError(ErrorCode.RoleNotFound, `Role ${missing} not found`, { id: missing });
    }
  }

  function forWorkflow(projectId: string, workflowKey: string) {
    // 先保留原绑定顺序。同一包命中多项授权时合并角色，旧流程的全角色范围只在该流程有效。
    const allowed = new Map(
      repo
        .workflowBindings(projectId, workflowKey)
        .map((row) => [row.skillId, row.roleIds === null ? null : new Set(row.roleIds)]),
    );
    for (const { skillId, roleId } of repo.grants(projectId)) {
      const current = allowed.get(skillId);
      if (current === undefined) allowed.set(skillId, new Set([roleId]));
      else if (current !== null) current.add(roleId);
    }
    return selected([...allowed.keys()]).map((skill) => {
      const roleIds = allowed.get(skill.id);
      if (roleIds === undefined) throw notFound(skill.id);
      return { ...snapshotSkill(skill), automatic: true, roleIds: roleIds === null ? null : [...roleIds] };
    });
  }

  function setScope({ id, assistantEnabled, assistantAuto = false, bindings }: UserSkillScope): UserSkillScope {
    return unit.transact(() => {
      const skill = get(id);
      validateScopes(bindings);
      for (const binding of bindings) checkProject(skill, binding.projectId);
      const byWorkflow = Map.groupBy(repo.allBindings(), (binding) => workflowScopeKey(binding));
      const grants = bindings
        .filter((b): b is RoleSkillScope => !('workflowKey' in b))
        .map((b) => ({ ...b, roleIds: [...new Set(b.roleIds)] }));
      const next = bindings
        .filter((b): b is WorkflowSkillScope => 'workflowKey' in b)
        .map((scope) => {
          const rows = byWorkflow.get(workflowScopeKey(scope)) ?? [];
          const current = rows.find(({ skillId }) => skillId === id);
          if (current === undefined && rows.length >= SKILL_SELECTION_MAX) {
            throw new AppError(ErrorCode.SkillBindingLimit, 'Workflow already has the maximum skills', {
              projectId: scope.projectId,
              workflowKey: scope.workflowKey,
            });
          }
          return {
            ...scope,
            skillId: id,
            position: current?.position ?? (rows.at(-1)?.position ?? -1) + 1,
            roleIds: scope.roleIds === null ? null : [...new Set(scope.roleIds)],
          };
        });
      repo.replaceSkillBindings(id, next);
      repo.replaceGrants(
        id,
        grants.flatMap(({ projectId, roleIds }) => roleIds.map((roleId) => ({ projectId, roleId, skillId: id }))),
      );
      checkSkillLimits(repo.grants(), repo.allBindings());
      repo.setAssistantEnabled(id, assistantEnabled, assistantAuto);
      return {
        id,
        assistantEnabled,
        ...(assistantAuto ? { assistantAuto } : {}),
        bindings: [...grants, ...next.map(toScope)],
      };
    });
  }

  let builtin: ReturnType<typeof readBuiltinSkills> | undefined;
  function selectedForAssistant(ids: string[], projectId?: string | null) {
    const unique = [...new Set(ids)];
    const users = new Map(selected(unique.filter((id) => !id.startsWith('builtin:'))).map((s) => [s.id, s]));
    return unique.map((id) => {
      if (id.startsWith('builtin:')) {
        builtin ??= readBuiltinSkills(skillsDir);
        const definition = builtin.find((s) => builtinSkillId(s.name) === id);
        if (!definition) throw notFound(id);
        if (!definition.assistantEnabled)
          throw new AppError(ErrorCode.SkillAssistantDisabled, 'Skill is disabled for the assistant', { id });
        return snapshotSkill({ ...definition, id, version: 1 });
      }
      const skill = users.get(id);
      if (!skill) throw notFound(id);
      checkProject(skill, projectId);
      if (!skill.assistantEnabled) {
        throw new AppError(ErrorCode.SkillAssistantDisabled, 'Skill is disabled for the assistant', { id: skill.id });
      }
      return snapshotSkill(skill);
    });
  }

  // 本轮静态协议由 OpenCode 追加，直传图片在请求正文之外。续接与必读包共用同一次计量。
  async function fixedPromptCost({
    sessionId,
    directory,
    model,
    execution,
    agent,
    imageCount,
  }: PromptScope): Promise<FixedPromptCost> {
    const previous = deps.budget(sessionId);
    const known = previous && (model === null || previous.model === model) ? previous : undefined;
    const rate = known?.bytesPerToken ?? DEFAULT_BYTES_PER_TOKEN;
    const tools = await deps.toolBytes(execution, sessionId, directory, model);
    const residual = known?.toolSizes && known.toolSizes.externalToolBytes === undefined ? known.externalTokens : 0;
    return {
      tools: tools ? toolCost(tools, rate, residual).total : 0,
      protocol: Math.ceil(Buffer.byteLength(contextBasePrompt(deps.prompts, agent, execution)) / rate),
      media: imageCount * IMAGE_TOKEN_ESTIMATE,
    };
  }

  return {
    fixedPromptCost,
    async prompt(
      skills: SkillSnapshot[],
      system: string,
      input: PromptScope & {
        selected?: OpencodeModel | undefined;
        text: string;
        fixed?: FixedPromptCost | undefined;
        signal: AbortSignal;
      },
      guide?: (name: string, bytes: number) => string,
    ) {
      const { sessionId, directory, model, text, signal } = input;
      const previous = deps.budget(sessionId);
      let selected = input.selected;
      if (!selected) {
        const models = await deps.opencode.listModels(directory, signal);
        selected = models.available.find((m) => `${m.providerId}/${m.modelId}` === (model ?? models.defaultModel));
      }
      const key = selected ? `${selected.providerId}/${selected.modelId}` : model;
      const sameModel = previous && (key === null || previous.model === key);
      const limit = sameModel && previous.limit !== null ? previous.limit : selected?.inputBudget;
      let budget = USER_SKILL_PROMPT_MAX_BYTES;
      if (limit !== undefined) {
        // 插件回执以本次会话为单位，累计用量不能反映当前上下文。切模型后重新取字节换算率。
        const rate = sameModel ? previous.bytesPerToken : DEFAULT_BYTES_PER_TOKEN;
        // 历史里的工具调用和返回值仍占空间。只替换上一轮的常驻定义，不能给新角色沿用旧授权的成本。
        const current = input.fixed ?? (await fixedPromptCost({ ...input, model: key }));
        const history = previous
          ? Math.max(
              0,
              previous.after -
                previous.systemTokens -
                previous.toolTokens -
                previous.externalTokens -
                previous.mediaTokens,
            ) *
              previous.bytesPerToken +
            previous.mediaTokens * rate
          : 0;
        const used = history + (current.tools + current.protocol + current.media) * rate;
        const available =
          Math.floor(limit * SOFT_BUDGET_RATIO * rate) - used - Buffer.byteLength(system) - Buffer.byteLength(text);
        budget = Math.max(0, Math.floor(available));
      }
      signal.throwIfAborted();
      return guide
        ? assistantSkillPrompt(system, skills, budget, guide)
        : { system: withUserSkills(system, skills, budget), suggestions: [] };
    },
    list: () => repo.list(),
    async host(directory: string, project: boolean) {
      const items = await deps.opencode.nativeSkills(directory).catch(() => {
        // 宿主错误体可能带配置文件原文，不回显给对话或写入日志。
        throw new AppError(ErrorCode.OpencodeRequestFailed, 'Could not read OpenCode skills');
      });
      return hostCatalog(items, deps.env, project ? directory : undefined);
    },
    directory(skill: HostSnapshot) {
      if (!skill.hostRoot) return versions.directory(skill);
      // 只有脚本获批后才准备临时副本。复制前复核整包类型、文件数和大小。
      hostPaths(skill.hostRoot);
      return skill.hostRoot;
    },
    files: (skill: HostSnapshot) => (skill.hostRoot ? hostPaths(skill.hostRoot) : versions.files(skill)),
    // 使用与用户命令一致的启动环境，隔离桌面后端的内部变量和访问令牌。
    scriptEnv: () => toolEnvironment(deps.env),
    file: (skill: HostSnapshot, path: string) =>
      skill.hostRoot ? hostFile(skill.hostRoot, path) : versions.file(skill, path),
    version(id: string, version: number) {
      // 任务和消息引用的版本独立于当前库条目。删除只解除选用和编辑权限。
      return { ...versions.read({ id, version }), projectId: repo.find(id)?.projectId };
    },
    discover(projectId?: string) {
      return discoverSkills(new Set(repo.list().map((item) => item.name)), projectId, root(projectId));
    },
    preview: (input: SkillImport) => previewSkill(input, 'location' in input ? root(input.projectId) : undefined),
    catalog() {
      const bySkill = Map.groupBy(repo.allBindings(), ({ skillId }) => skillId);
      const grants = Map.groupBy(repo.grants(), ({ skillId }) => skillId);
      builtin ??= readBuiltinSkills(skillsDir);
      return {
        builtin,
        scopes: repo.list().map(({ id, assistantEnabled, assistantAuto }) => ({
          ...(assistantAuto ? { assistantAuto } : {}),
          id,
          assistantEnabled,
          bindings: [
            ...Array.from(
              Map.groupBy(grants.get(id) ?? [], (row) => row.projectId),
              ([projectId, rows]) => ({
                projectId,
                roleIds: rows.map((r) => r.roleId),
              }),
            ),
            ...(bySkill.get(id) ?? []).map(toScope),
          ],
        })),
      };
    },
    create({ source, files = [], origin, projectId }: SaveSkill) {
      if (projectId !== undefined) projects.getRecord(projectId);
      const skill = { ...content(source, randomUUID()), version: 1, assistantEnabled: true, origin, projectId };
      return versions.publish(skill, files, () => repo.insert(skill));
    },
    update({
      id,
      source,
      files,
      baseVersion,
      origin,
      projectId,
    }: SaveSkill & { id: string; baseVersion?: number | undefined }) {
      const previous = get(id);
      if (baseVersion !== undefined && baseVersion !== previous.version) throw invalidPackage('stale', previous.name);
      if (projectId !== undefined && projectId !== previous.projectId) throw invalidPackage('project', previous.name);
      const existing = versions.read(previous);
      const resources = files ?? existing.files;
      const nextOrigin = origin ?? previous.origin;
      if (
        source === previous.source &&
        previous.origin === nextOrigin &&
        resources.length === existing.files.length &&
        resources.every(({ path, data }, i) => path === existing.files[i]?.path && data === existing.files[i]?.data)
      )
        return previous;
      const skill = { ...previous, ...content(source, id), version: previous.version + 1, origin: nextOrigin };
      return versions.publish(skill, resources, () => repo.update(skill));
    },
    remove(id: string) {
      get(id);
      repo.remove(id);
    },
    bindings,
    setScope,
    bind: ({ projectId, workflowKey, skillIds }: ProjectSkillBinding) =>
      unit.transact(() => {
        projects.getRecord(projectId);
        if (!workflows.list().some((workflow) => workflow.key === workflowKey)) {
          throw new AppError(ErrorCode.WorkflowNotFound, `Workflow ${workflowKey} not found`, { key: workflowKey });
        }
        const ids = selected(skillIds).map((skill) => {
          checkProject(skill, projectId);
          return skill.id;
        });
        const previous = new Map(
          repo.workflowBindings(projectId, workflowKey).map((row) => [row.skillId, row.roleIds]),
        );
        repo.replaceWorkflowBindings(
          projectId,
          workflowKey,
          ids.map((skillId, position) => ({
            projectId,
            workflowKey,
            skillId,
            position,
            roleIds: previous.get(skillId) ?? null,
          })),
        );
        checkSkillLimits(repo.grants(), repo.allBindings());
        return { projectId, workflowKey, skillIds: ids };
      }),
    automatic: (projectId?: string | null) =>
      repo
        .automatic()
        .filter((skill) => skill.projectId === undefined || skill.projectId === projectId)
        .map((skill) => ({ ...snapshotSkill(skill), automatic: true })),
    selected: selectedForAssistant,
    /** 排队期间可能停用或收回自动发现。只检查选定时的范围，不把新版正文混入原消息。 */
    authorizedSelection<T extends AssistantSelection>(snapshots: T[], projectId: string | null) {
      const allowed = eligiblePackages(snapshots, projectId);
      return snapshots.filter((snapshot) => {
        if (snapshot.id.startsWith('builtin:') || allowed.has(snapshot.id)) return true;
        if (snapshot.automatic) return false;
        throw new AppError(ErrorCode.SkillAssistantDisabled, 'Selected skill is no longer authorized', {
          id: snapshot.id,
        });
      });
    },
    /** 跨轮或委派时复核当前资格，并且只读取原消息引用的版本。 */
    resumeSelected(refs: AssistantSelection[], projectId: string | null) {
      const allowed = eligiblePackages(refs, projectId);
      const snapshots: SkillSnapshot[] = [];
      for (const ref of refs) {
        if (ref.id.startsWith('builtin:')) {
          const [builtin] = selectedForAssistant([ref.id], projectId);
          if (!builtin || builtin.name !== ref.name || builtin.version !== ref.version) return [];
          snapshots.push(builtin);
          continue;
        }
        const skill = allowed.get(ref.id);
        if (!skill) return [];
        const source = versions.instructions(ref);
        const header = parseSkillMarkdown(source);
        if (header.name !== ref.name) return [];
        snapshots.push(snapshotSkill({ ...skill, ...header, source, version: ref.version }));
      }
      return snapshots;
    },
    forTransfer(refs: SkillRef[], projectId: string) {
      const snapshots = selectedForAssistant(
        refs.map((r) => r.id),
        projectId,
      );
      const byId = new Map(snapshots.map((s) => [s.id, s]));
      for (const ref of refs) {
        const current = byId.get(ref.id);
        if (current?.version !== ref.version || current.name !== ref.name) throw invalidPackage('stale', ref.name);
      }
      return snapshots;
    },
    forWorkflow,
    releaseWorkflow: (workflowKey: string) => {
      repo.releaseWorkflow(workflowKey);
    },
    releaseRole: (roleId: string) => {
      for (const binding of repo.allBindings()) {
        if (binding.roleIds?.includes(roleId)) {
          repo.setBindingRoles(
            binding,
            binding.roleIds.filter((id) => id !== roleId),
          );
        }
      }
    },
  };
}
export type SkillsService = ReturnType<typeof createSkillsService>;
