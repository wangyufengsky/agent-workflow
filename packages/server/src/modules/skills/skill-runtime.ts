import { isUtf8 } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { cp, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AppError,
  ErrorCode,
  PermissionDecision,
  type PermissionMode,
  RECALL_PAGE_MAX_CHARS,
  SKILL_PERMISSION,
  type SkillSnapshot,
  type UserSkillInput,
} from '@aw/shared';
import { execa } from 'execa';
import { decidePermission, grantKey } from '../permissions/index.ts';
import type { SkillsService } from './skills.service.ts';

type ScriptAccess = {
  mode: PermissionMode;
  grants: Set<string>;
  watchOutputs?(): () => void;
  expire(permissionId: string): void;
  ask(request: { permissionId: string; permission: string; patterns: string[] }): void;
};

/** 固定本轮可见版本。工具参数只能选名字，不能指定其他目录、版本或会话。 */
export function createSkillRuntime(skills: SkillSnapshot[]) {
  const packages = skills.filter(
    (skill): skill is SkillSnapshot & { description: string } => skill.description !== undefined,
  );
  const loaded = new Set(packages.filter((skill) => !skill.automatic).map((skill) => skill.id));
  const pending = new Map<string, (reply: PermissionDecision) => void>();
  return {
    reply(id: string, reply: PermissionDecision) {
      const answer = pending.get(id);
      if (!answer) throw new AppError(ErrorCode.PermissionRequestExpired, 'Skill request expired');
      pending.delete(id);
      answer(reply);
    },
    async use(
      input: UserSkillInput,
      context: {
        library: SkillsService;
        directory: string;
        signal: AbortSignal;
        access?: ScriptAccess;
        onLoad(skill: SkillSnapshot): void;
      },
    ) {
      const { library, directory, signal, access } = context;
      signal.throwIfAborted();
      if (input.action === 'list') {
        return { skills: packages.map(({ name, description, version }) => ({ name, description, version })) };
      }
      const skill = packages.find((item) => item.name === input.name);
      if (!skill) throw new AppError(ErrorCode.McpToolNotAllowed, 'Skill is unavailable for this turn');
      const { name, version } = skill;
      if (!loaded.has(skill.id)) {
        context.onLoad(skill);
        loaded.add(skill.id);
      }
      if (input.action === 'load') {
        return { name, version, files: library.files(skill), ...page(skill.body, input.offset) };
      }
      if (!input.path) throw new AppError(ErrorCode.ValidationFailed, 'A package-relative path is required');
      const source = library.file(skill, input.path);
      if (input.action === 'read') {
        const data = await readFile(source);
        if (!isUtf8(data) || data.includes(0))
          throw new AppError(ErrorCode.SkillInvalid, 'Binary resource: use the file in the script copy', {
            path: input.path,
          });
        return { name, version, ...page(data.toString('utf8'), input.offset) };
      }
      if (!access) throw new AppError(ErrorCode.McpToolNotAllowed, 'This role cannot run scripts');
      const { interpreter, args = [] } = input;
      if (!interpreter) throw new AppError(ErrorCode.ValidationFailed, 'Specify the script interpreter');
      const request = {
        permissionId: randomUUID(),
        permission: SKILL_PERMISSION,
        patterns: [
          `${name} · v${version}`,
          JSON.stringify([interpreter, input.path, ...args]),
          `工作目录：包副本 · 输入和输出：${directory}`,
        ],
      };
      const key = grantKey({ permission: SKILL_PERMISSION, patterns: [skill.id, ...request.patterns] });
      const decision = await decidePermission(access.mode, () =>
        access.grants.has(key) ? { reply: PermissionDecision.Once } : {},
      );
      signal.throwIfAborted();
      if (!decision.reply) {
        const { promise, resolve, reject } = Promise.withResolvers<PermissionDecision>();
        const cancel = () => {
          if (!pending.delete(request.permissionId)) return;
          access.expire(request.permissionId);
          reject(new AppError(ErrorCode.PermissionRequestExpired, 'Skill execution cancelled'));
        };
        pending.set(request.permissionId, (reply) => {
          if (reply === PermissionDecision.Always) access.grants.add(key);
          resolve(reply);
        });
        signal.addEventListener('abort', cancel, { once: true });
        try {
          access.ask(request);
          if ((await promise) === PermissionDecision.Reject)
            throw new AppError(ErrorCode.McpToolNotAllowed, 'User declined script execution');
        } finally {
          signal.removeEventListener('abort', cancel);
          pending.delete(request.permissionId);
        }
      }
      const copy = await mkdtemp(join(tmpdir(), 'aw-skill-'));
      try {
        await cp(library.directory(skill), copy, { recursive: true });
        const publishOutputs = access.watchOutputs?.();
        const result = await execa(interpreter, [join(copy, input.path), ...args], {
          cwd: copy,
          extendEnv: false,
          env: { ...library.scriptEnv(), AW_WORK_DIR: directory, AW_OUTPUT_DIR: directory },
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
        return { name, version, outputDirectory: directory, stdout: result.stdout, stderr: result.stderr };
      } finally {
        await rm(copy, { recursive: true, force: true });
      }
    },
  };
}

export type SkillRuntime = ReturnType<typeof createSkillRuntime>;

function page(text: string, offset = 0) {
  const content = text.slice(offset, offset + RECALL_PAGE_MAX_CHARS);
  const end = offset + content.length;
  return end < text.length ? { content, nextOffset: end } : { content };
}
