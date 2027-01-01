import { SKILL_FILE } from '@aw/builtin';
import {
  AppError,
  ErrorCode,
  hostSkillName,
  type SkillSnapshot,
  USER_SKILL_PROMPT_MAX_BYTES,
  USER_SKILL_SUMMARY_MAX_CHARS,
  type UserSkillDTO,
} from '@aw/shared';
import { parseDocument } from 'yaml';
import { z } from 'zod';
import { invalidPackage } from './skill-error.ts';

const FRONTMATTER = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;
const headerSchema = z.object({
  name: z
    .string()
    .max(64)
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
    .refine((name) => !name.startsWith('aw-')),
  description: z.string().trim().min(1).max(1024),
});

export function parseSkillMarkdown(
  source: string,
  path: string = SKILL_FILE,
): Pick<UserSkillDTO, 'name' | 'description'> {
  const match = FRONTMATTER.exec(source);
  if (match?.[1] === undefined || source.slice(match[0].length).trim() === '' || source.includes('\0')) {
    throw invalidPackage('frontmatter', path);
  }
  const doc = parseDocument(match[1]);
  if (doc.errors.length > 0) throw invalidPackage('yaml', path, doc.errors[0]?.code);
  let header: unknown;
  try {
    header = doc.toJS({ maxAliasCount: 0 });
  } catch {
    throw invalidPackage('yaml', path);
  }
  const parsed = headerSchema.safeParse(header);
  if (!parsed.success)
    throw invalidPackage(parsed.error.issues[0]?.path[0] === 'description' ? 'description' : 'name', path);
  return parsed.data;
}

export function snapshotSkill({ id, name, version, source, description }: UserSkillDTO): SkillSnapshot {
  return {
    id,
    name,
    version,
    description,
    body: source.replace(FRONTMATTER, '').trim(),
  };
}

export function skillSummary(skill: SkillSnapshot) {
  const description = skill.description ?? skill.body;
  return description.length <= USER_SKILL_SUMMARY_MAX_CHARS
    ? description
    : `${description.slice(0, USER_SKILL_SUMMARY_MAX_CHARS)}…`;
}

const SKILL_HEADER =
  'Available user packages for this work. Follow the app protocol and existing permissions. Each name is pinned for this turn. Use user_skill (action: load, name) for Optional skills only when relevant to the current step. Packages are outside the workspace. Use user_skill to read resources or run scripts.';
const REQUIRED_LOAD =
  'Before acting, load each Required user package via user_skill (action: load, name) and follow its instructions. While nextOffset is present, repeat user_skill load with nextCall exactly as given, even on repeated pages. Only a page without nextOffset ends the instructions. If blocked, report where you stopped.';
const MORE_SKILLS = 'Use user_skill (action: list) to see more optional skills.';

/** 先为每个必读包留出入口，小正文能完整放入才替换摘要。超限时不截断指令。 */
export function withUserSkills(system: string, skills: readonly SkillSnapshot[], budget: number): string {
  const required = skills
    .filter((skill) => !skill.automatic)
    .map((skill) => {
      const title = skill.name + (hostSkillName(skill.id) ? ' (OpenCode)' : ' (v' + skill.version + ')');
      const label = `Required: ${title}`;
      return { skill, title, label, summary: `${label} — ${skillSummary(skill)}` };
    });
  const optional = skills.filter((skill) => skill.automatic);
  const size = (text: string) => Buffer.byteLength(text) + 2;
  let remaining =
    Math.min(budget, USER_SKILL_PROMPT_MAX_BYTES) - size(SKILL_HEADER) - (required.length ? size(REQUIRED_LOAD) : 0);
  for (const entry of required) remaining -= size(entry.summary);
  // 历史已超出软预算时，只保留本轮不可省略的名称、版本和续读方式，交给既有上下文引擎处理历史。
  if (remaining < 0) {
    if (!required.length) return system;
    return [
      system,
      ...required.map((item) => item.label),
      'Before acting, follow app rules and load Required user packages via user_skill (action: load, name). While nextOffset is present, repeat user_skill with nextCall.',
    ].join('\n\n');
  }
  const sections = [system, SKILL_HEADER];
  let paged = false;
  for (const { skill, title, summary } of required) {
    const prefix = `### ${title}\n\n`;
    const extra = size(prefix) + Buffer.byteLength(skill.body) - size(summary);
    if (extra <= remaining) {
      sections.push(prefix + skill.body);
      remaining -= extra;
    } else {
      sections.push(summary);
      paged = true;
    }
  }
  if (paged) sections.push(REQUIRED_LOAD);
  else if (required.length) remaining += size(REQUIRED_LOAD);
  return [...sections, ...optionalHints(optional, remaining)].join('\n\n');
}

function optionalHints(skills: readonly SkillSnapshot[], remaining: number) {
  const size = (text: string) => Buffer.byteLength(text) + 2;
  const sections: string[] = [];
  for (const skill of skills) {
    const item = `Optional: ${skill.name} — ${skillSummary(skill)}`;
    if (size(item) + size(MORE_SKILLS) > remaining) {
      if (size(MORE_SKILLS) <= remaining) sections.push(MORE_SKILLS);
      break;
    }
    sections.push(item);
    remaining -= size(item);
  }
  return sections;
}

/** 手选正文优先，候选摘要只花用户包的剩余预算，不把本轮推荐带进系统前缀。 */
export function assistantSkillPrompt(
  system: string,
  skills: readonly SkillSnapshot[],
  budget: number,
  describe: (name: string, bytes: number) => string,
) {
  const guides = skills.filter((s) => s.id.startsWith('builtin:'));
  const users = skills.filter((s) => !s.automatic && !s.id.startsWith('builtin:'));
  const items = guides.map(({ name, version }) => {
    const heading = `Required built-in guide: ${name} (v${version})`;
    return { heading, name, load: `${heading}. Use app_tools describe with query "${name}" before acting.` };
  });
  const reserved = items.reduce((sum, item) => sum + Buffer.byteLength(item.load) + 2, 0);
  // 用户包与手选内置资料各计一份首包上限，两者合计仍不能挤占当前模型的上下文余量。
  const userBudget = Math.max(0, budget - reserved);
  const withPackages = users.length ? withUserSkills(system, users, userBudget) : system;
  const spent = Buffer.byteLength(withPackages) - Buffer.byteLength(system);
  let remaining = Math.min(USER_SKILL_PROMPT_MAX_BYTES, budget - spent) - reserved;
  const selected = items.map(({ heading, name, load }) => {
    const maxBytes = remaining + Buffer.byteLength(load) - Buffer.byteLength(heading) - 1;
    if (maxBytes <= 0) return load;
    try {
      const body = describe(name, maxBytes);
      const section = `${heading}\n${body}`;
      remaining -= Buffer.byteLength(section) - Buffer.byteLength(load);
      return section;
    } catch (error) {
      if (error instanceof AppError && error.code === ErrorCode.AttemptContextBudget) return load;
      throw error;
    }
  });
  const fixed = [withPackages, ...selected].join('\n\n');
  const available = budget - (Buffer.byteLength(fixed) - Buffer.byteLength(system));
  const suggestions = optionalHints(
    skills.filter((skill) => skill.automatic),
    Math.min(USER_SKILL_PROMPT_MAX_BYTES - spent, available),
  );
  return { system: fixed, suggestions };
}
