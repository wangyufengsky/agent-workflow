import { readFile, stat } from 'node:fs/promises';
import {
  AppError,
  ErrorCode,
  EXCEL_ACTIONS_FILE,
  EXCEL_TEMPLATE_FILE,
  type ExcelAction,
  type ExcelPlan,
  excelTemplateSchema,
  hostSkillName,
  type SkillSnapshot,
  USER_SKILL_MAX_CHARS,
} from '@aw/shared';
import type { z } from 'zod';
import { host } from '../../core/platform.ts';
import type { ExcelBatch } from '../office/index.ts';
import { manifest } from './skill-excel-manifest.ts';
import { runExcelBatches } from './skill-excel-process.ts';
import type { HostSnapshot } from './skill-host.ts';
import type { SkillsService } from './skills.service.ts';

const invalid = (reason: string) => new AppError(ErrorCode.SkillInvalid, reason);

async function metadata<T>(path: string, name: string, schema: z.ZodType<T>) {
  if ((await stat(path)).size > USER_SKILL_MAX_CHARS) throw invalid(`Oversized ${name}`);
  const text = await readFile(path, 'utf8');
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw invalid(`Invalid JSON in ${name}`);
  }
  const result = schema.safeParse(raw);
  if (!result.success) throw invalid(`Invalid ${name}. Check the required fields and package paths.`);
  return result.data;
}

type RunAction = {
  batches: ExcelBatch[];
  stopOnError: boolean;
  scope: string;
  digest: string;
  progress: (processed: number) => void;
};

/** 调用方只能选当前轮次里的动作名。命令、参数和依赖都由同一版本的包提供。 */
export function bindExcelSkills(
  library: SkillsService,
  signal: AbortSignal,
  select: (name: string) => SkillSnapshot,
  authorize: (skill: SkillSnapshot, patterns: string[]) => Promise<void>,
) {
  const file = (skill: HostSnapshot, path: string) => {
    if (
      skill.description === undefined ||
      skill.id.startsWith('builtin:') ||
      (hostSkillName(skill.id) && !skill.hostRoot)
    )
      throw invalid('Choose a user Skill with package files');
    return library.file(skill, path);
  };
  return {
    signal,
    async template(name: string) {
      const skill = select(name);
      return {
        identity: { id: skill.id, version: skill.version },
        recipe: await metadata(file(skill, EXCEL_TEMPLATE_FILE), EXCEL_TEMPLATE_FILE, excelTemplateSchema),
      };
    },
    async action(action: ExcelAction, params: ExcelPlan['params']) {
      const skill = select(action.skill);
      const declared = await metadata(file(skill, EXCEL_ACTIONS_FILE), EXCEL_ACTIONS_FILE, manifest);
      const list = 'actions' in declared ? declared.actions : [declared];
      const matches = list.filter((spec) => spec.name === action.action);
      const command = matches[0];
      if (!command || matches.length !== 1) throw invalid(`Expected one named action in ${EXCEL_ACTIONS_FILE}`);
      const keys = action.parameters ?? [];
      const declaredParams = Object.entries(command.parameters);
      if (
        keys.length !== declaredParams.length ||
        declaredParams.some(([key, type]) => !keys.includes(key) || typeof params[key] !== type)
      )
        throw invalid(`Action needs parameters: ${JSON.stringify(command.parameters)}`);
      const options = Object.fromEntries(keys.map((key) => [key, params[key]]));
      file(skill, command.entry);
      for (const path of command.resources) file(skill, path);
      const env = library.scriptEnv();
      const locate = (name: string) => {
        const found = host.findExecutable(name, host.pathDirs(env));
        if (!found) throw invalid(`Required executable unavailable on PATH: ${name}`);
        return found;
      };
      const interpreter = locate(command.interpreter);
      for (const name of command.requires) locate(name);
      const title = [skill.name, hostSkillName(skill.id) ? 'OpenCode' : 'v' + skill.version, command.name].join(' · ');
      return {
        id: skill.id,
        version: skill.version,
        async execute({ batches, scope, digest, progress, stopOnError }: RunAction) {
          if (!batches.length) return;
          const count = batches.reduce((n, b) => n + b.count, 0);
          await authorize(skill, [
            title,
            `处理范围 · ${count} 条 · ${scope}`,
            `入口 · ${JSON.stringify([interpreter, command.entry, ...command.args])}`,
            ...(keys.length ? [`参数 · ${JSON.stringify(options)}`] : []),
            ...(command.requires.length || command.resources.length
              ? [`依赖 · ${[...command.requires, ...command.resources].join(' ')}`]
              : []),
            '本机进程权限 · 包副本 · 临时输入和输出',
            `计划 · ${digest}`,
          ]);
          signal.throwIfAborted();
          await runExcelBatches({
            command,
            interpreter,
            env: { ...env, AW_ACTION_OPTIONS: JSON.stringify(options) },
            batches,
            stopOnError,
            signal,
            source: library.directory(skill),
            progress,
          });
        },
      };
    },
  };
}

export type ExcelSkills = ReturnType<typeof bindExcelSkills>;
