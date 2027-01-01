import { isUtf8 } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { cp, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AppError,
  ErrorCode,
  hostSkillName,
  PermissionDecision,
  type PermissionMode,
  RECALL_PAGE_MAX_CHARS,
  SKILL_PERMISSION,
  type SkillSnapshot,
  type UserSkillInput,
} from '@aw/shared';
import { execa } from 'execa';
import { decidePermission, grantKey } from '../permissions/index.ts';
import { bindExcelSkills } from './skill-excel.ts';
import type { HostSnapshot } from './skill-host.ts';
import { skillSummary } from './skill-markdown.ts';
import type { SkillsService } from './skills.service.ts';

type SkillUseContext = {
  directory: string;
  outputDirectory: string;
  signal: AbortSignal;
  access?: ScriptAccess;
  onLoad(skill: SkillSnapshot): void;
};

type ScriptAccess = {
  mode: PermissionMode;
  grants: Set<string>;
  /** 用户确认和准备包副本期间，工作区或权限可能已变。启动前同步复核。 */
  verifyExecution(): void;
  /** 仅包脚本会拿到真实工作目录。Excel 动作使用临时输入输出。 */
  acquireWrite?(): () => void;
  outputIdentity?: string;
  watchOutputs?(): () => void;
  expire(permissionId: string): void;
  ask(request: { permissionId: string; permission: string; patterns: string[] }): void;
};

/** 固定本轮可见版本。工具参数只能选名字，不能指定其他目录、版本或会话。 */
export function createSkillRuntime(
  snapshots: HostSnapshot[],
  library: SkillsService,
  guide?: (name: string, bytes: number) => string,
) {
  // 助手只从 app_tools 取得内置指南，工作流原先绑定的正文快照仍按原契约处理。
  const skills = guide ? snapshots.filter((s) => !s.id.startsWith('builtin:')) : snapshots;
  const loaded = new Set(skills.filter((skill) => !skill.automatic).map((skill) => skill.id));
  const pending = new Map<string, (reply: PermissionDecision) => AppError | undefined>();
  function select(name: string | undefined, context: SkillUseContext) {
    context.signal.throwIfAborted();
    const skill = skills.find((item) => item.name === name);
    if (!skill) throw new AppError(ErrorCode.McpToolNotAllowed, 'Skill is unavailable for this turn');
    if (!loaded.has(skill.id)) {
      context.onLoad(skill);
      loaded.add(skill.id);
    }

    return skill;
  }

  async function authorize(skill: HostSnapshot, context: SkillUseContext, request: Parameters<ScriptAccess['ask']>[0]) {
    const { access, signal } = context;
    if (!access) throw new AppError(ErrorCode.McpToolNotAllowed, 'This role cannot run scripts');
    // 相同路径可以指向重建后的另一目录，原授权仍只属于原会话产物目录。
    const scope = access.outputIdentity ? [access.outputIdentity] : [];
    const key = grantKey({
      permission: SKILL_PERMISSION,
      patterns: [skill.id, ...(skill.hostRoot ? [skill.hostRoot] : []), ...scope, ...request.patterns],
    });
    const decision = await decidePermission(access.mode, () =>
      access.grants.has(key) ? { reply: PermissionDecision.Once } : {},
    );
    signal.throwIfAborted();
    let remember = false;
    if (!decision.reply) {
      const { promise, resolve, reject } = Promise.withResolvers<PermissionDecision>();
      const cancel = () => {
        if (!pending.delete(request.permissionId)) return;
        access.expire(request.permissionId);
        reject(new AppError(ErrorCode.PermissionRequestExpired, 'Skill execution cancelled'));
      };
      pending.set(request.permissionId, (reply) => {
        // 批准时已失效则向工具和审批方返回同一错误。复制包后仍需在启动前复核。
        if (reply !== PermissionDecision.Reject) {
          try {
            access.verifyExecution();
          } catch (error) {
            if (!(error instanceof AppError)) throw error;
            reject(error);
            return error;
          }
        }
        resolve(reply);
      });
      signal.addEventListener('abort', cancel, { once: true });
      try {
        access.ask(request);
        const reply = await promise;
        if (reply === PermissionDecision.Reject)
          throw new AppError(ErrorCode.McpToolNotAllowed, 'User declined script execution');
        remember = reply === PermissionDecision.Always;
      } finally {
        signal.removeEventListener('abort', cancel);
        pending.delete(request.permissionId);
      }
    }
    // 失效审批不能在会话中留下「总是允许」。任务节点沿用自己的创建时快照。
    return (acquireWrite?: ScriptAccess['acquireWrite']) => {
      signal.throwIfAborted();
      access.verifyExecution();
      const release = acquireWrite?.();
      if (remember) access.grants.add(key);
      return release;
    };
  }

  return {
    // 手选包（含经指南入口加载的内置方法）已在本轮提示中。仅列出候选不算加载。
    loadedSkills: () => snapshots.filter((skill) => !skill.automatic || loaded.has(skill.id)),
    excel(context: SkillUseContext) {
      if (!context.access) throw new AppError(ErrorCode.McpToolNotAllowed, 'This role cannot run Excel scripts');
      return bindExcelSkills(
        library,
        context.signal,
        (name) => select(name, context),
        async (skill, patterns) => {
          const verify = await authorize(skill, context, {
            permissionId: randomUUID(),
            permission: SKILL_PERMISSION,
            patterns,
          });
          verify();
        },
      );
    },
    prompt: snapshots.length
      ? (system: string, input: Parameters<SkillsService['prompt']>[2]) =>
          library.prompt(snapshots, system, input, guide)
      : undefined,
    reply(id: string, reply: PermissionDecision) {
      const answer = pending.get(id);
      if (!answer) throw new AppError(ErrorCode.PermissionRequestExpired, 'Skill request expired');
      const problem = answer(reply);
      pending.delete(id);
      return problem;
    },
    async use(input: UserSkillInput, context: SkillUseContext) {
      const { directory, outputDirectory, signal, access } = context;
      signal.throwIfAborted();
      if (input.action === 'list') {
        return {
          skills: skills.map((skill) => ({
            name: skill.name,
            description: skill.description ?? skillSummary(skill),
            ...(hostSkillName(skill.id) ? { source: 'OpenCode' as const } : { version: skill.version }),
          })),
        };
      }
      const skill = select(input.name, context);
      const { name } = skill;
      const reference = hostSkillName(skill.id)
        ? { name, source: 'OpenCode' as const }
        : { name, version: skill.version };
      // 旧任务和手选的内置指令只有正文快照，不能按名字读取其他包里的文件。
      const instructionsOnly =
        skill.description === undefined ||
        skill.id.startsWith('builtin:') ||
        (hostSkillName(skill.id) && !skill.hostRoot);
      if (input.action === 'load') {
        const files = instructionsOnly ? [] : library.files(skill);
        return { ...reference, files, ...page(skill.body, { action: 'load', name }, input.offset) };
      }
      if (instructionsOnly) throw new AppError(ErrorCode.McpToolNotAllowed, 'This snapshot contains only instructions');
      if (!input.path) throw new AppError(ErrorCode.ValidationFailed, 'A package-relative path is required');
      const source = library.file(skill, input.path);
      if (input.action === 'read') {
        const data = await readFile(source);
        if (!isUtf8(data) || data.includes(0))
          throw new AppError(ErrorCode.SkillInvalid, 'Binary resource: use the file in the script copy', {
            path: input.path,
          });
        return {
          ...reference,
          ...page(data.toString('utf8'), { action: 'read', name, path: input.path }, input.offset),
        };
      }
      if (!access) throw new AppError(ErrorCode.McpToolNotAllowed, 'This role cannot run scripts');
      const { interpreter, args = [] } = input;
      if (!interpreter) throw new AppError(ErrorCode.ValidationFailed, 'Specify the script interpreter');
      const request = {
        permissionId: randomUUID(),
        permission: SKILL_PERMISSION,
        patterns: [
          hostSkillName(skill.id) ? name + ' · OpenCode' : name + ' · v' + skill.version,
          JSON.stringify([interpreter, input.path, ...args]),
          directory === outputDirectory
            ? `工作目录：包副本 · 输入和输出：${directory}`
            : `工作目录：包副本 · 输入：${directory} · 输出：${outputDirectory}`,
        ],
      };
      const verify = await authorize(skill, context, request);
      const copy = await mkdtemp(join(tmpdir(), 'aw-skill-'));
      let release: (() => void) | undefined;
      try {
        await cp(library.directory(skill), copy, { recursive: true });
        release = verify(access.acquireWrite);
        const publishOutputs = access.watchOutputs?.();
        const result = await execa(interpreter, [join(copy, input.path), ...args], {
          cwd: copy,
          extendEnv: false,
          env: { ...library.scriptEnv(), AW_WORK_DIR: directory, AW_OUTPUT_DIR: outputDirectory },
          cancelSignal: signal,
          killDescendants: true,
          reject: false,
        });
        if (result.failed)
          throw new AppError(ErrorCode.SkillInvalid, 'Skill script failed', {
            interpreter,
            path: input.path,
            reason: result.shortMessage,
            stderr: result.stderr,
          });
        publishOutputs?.();
        return { ...reference, outputDirectory, stdout: result.stdout, stderr: result.stderr };
      } finally {
        release?.();
        await rm(copy, { recursive: true, force: true });
      }
    },
  };
}

export type SkillRuntime = ReturnType<typeof createSkillRuntime>;

function page(
  text: string,
  source: { action: 'load'; name: string } | { action: 'read'; name: string; path: string },
  offset = 0,
) {
  const content = text.slice(offset, offset + RECALL_PAGE_MAX_CHARS);
  const end = offset + content.length;
  return end < text.length
    ? { content, nextOffset: end, totalChars: text.length, nextCall: { ...source, offset: end } }
    : { content };
}
