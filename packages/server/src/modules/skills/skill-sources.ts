import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { SKILL_FILE } from '@aw/builtin';
import {
  AppError,
  type SkillCandidate,
  type SkillFile,
  type SkillImport,
  type SkillIssue,
  skillIssueSchema,
} from '@aw/shared';
import { invalidPackage } from './skill-error.ts';
import { parseSkillMarkdown } from './skill-markdown.ts';
import { checkPath, checkSize, readSkillSource, skillPackages, unzipSkill } from './skill-package.ts';

function sources(project?: string) {
  const base = project ?? homedir();
  const oc =
    project === undefined
      ? join(process.env.XDG_CONFIG_HOME ?? join(base, '.config'), 'opencode')
      : join(base, '.opencode');
  return new Map([
    ['.opencode/skills', join(oc, 'skills')],
    ['.opencode/skill', join(oc, 'skill')],
    ['.claude/skills', join(base, '.claude', 'skills')],
    ['.agents/skills', join(base, '.agents', 'skills')],
  ]);
}

function sourceDirectory(path: string, location: string, project?: string) {
  const real = realpathSync(path);
  if (project !== undefined) {
    const local = relative(realpathSync(project), real);
    if (local === '..' || local.startsWith('..' + sep) || isAbsolute(local)) throw invalidPackage('outside', location);
  }
  return real;
}

function readIssue(error: unknown, path: string): SkillIssue {
  if (error instanceof AppError) return skillIssueSchema.parse(error.details);
  if (!(error instanceof Error && 'code' in error)) throw error;
  return { path, reason: error.code === 'ELOOP' ? 'cycle' : 'read' };
}

// 列资源只看文件类型和长度。点击保存时才把整包读入导入草稿。
export function packagePaths(root: string) {
  const files: string[] = [];
  let size = 0;
  function collect(prefix: string) {
    for (const entry of readdirSync(join(root, prefix), { withFileTypes: true })) {
      const path = prefix + entry.name;
      if (entry.isDirectory()) collect(path + '/');
      else {
        if (!entry.isFile()) throw invalidPackage('link', path);
        const file = join(root, path);
        size += lstatSync(file).size;
        checkSize(size, files.length + 1, path);
        checkPath(path);
        files.push(path);
      }
    }
  }
  collect('');
  return files;
}

export function readDirectory(root: string): SkillFile[] {
  return packagePaths(root).map((path) => ({ path, data: readFileSync(join(root, path), 'base64') }));
}

export function discoverSkills(names: Set<string>, projectId?: string, project?: string) {
  const issues: SkillIssue[] = [];
  const candidates: Omit<SkillCandidate, 'conflict'>[] = [];
  // 仅比较祖先，其他位置指向同一包时仍按来源列出同名候选。
  const ancestors = new Set<string>();
  function scan(directory: string, location: string, base = false) {
    let path = location;
    try {
      if (base && !lstatSync(directory, { throwIfNoEntry: false })) return;
      const real = sourceDirectory(directory, location, project);
      if (ancestors.has(real)) throw invalidPackage('cycle', location);
      if (!statSync(real).isDirectory()) return;
      const entries = readdirSync(real, { withFileTypes: true });
      ancestors.add(real);
      for (const entry of entries) {
        if (entry.name !== SKILL_FILE && (entry.isDirectory() || entry.isSymbolicLink())) {
          scan(join(real, entry.name), `${location}/${entry.name}`);
        }
      }
      ancestors.delete(real);
      const entry = entries.find((item) => item.name === SKILL_FILE);
      if (!entry) return;
      path = `${location}/${SKILL_FILE}`;
      if (!entry.isFile()) throw invalidPackage('link', path);
      const file = join(real, SKILL_FILE);
      checkSize(lstatSync(file).size, 1, path);
      const header = parseSkillMarkdown(readSkillSource(readFileSync(file), path), path);
      candidates.push({ ...header, location, projectId });
    } catch (error) {
      issues.push(readIssue(error, path));
    }
  }
  for (const [prefix, base] of sources(project)) scan(base, prefix, true);
  const byName = Map.groupBy(candidates, (item) => item.name);
  return {
    issues,
    items: candidates.map((item) => ({
      ...item,
      conflict: names.has(item.name) || byName.get(item.name)?.length !== 1,
    })),
  };
}

export async function previewSkill(input: SkillImport, project?: string) {
  if ('files' in input) return skillPackages(input.files);
  if ('zip' in input) return unzipSkill(input.zip, input.filename);
  const { location, projectId } = input;
  checkPath(location);
  const prefix = location.split('/').slice(0, 2).join('/');
  const base = sources(project).get(prefix);
  if (!base) throw invalidPackage('path', location);
  const root = join(base, location.slice(prefix.length + 1));
  try {
    return skillPackages(readDirectory(sourceDirectory(root, location, project)), location, projectId);
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw invalidPackage(readIssue(error, location).reason, location);
  }
}
