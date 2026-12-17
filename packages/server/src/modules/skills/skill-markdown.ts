import { SKILL_FILE } from '@aw/builtin';
import { type SkillSnapshot, USER_SKILL_SUMMARY_MAX_CHARS, type UserSkillDTO } from '@aw/shared';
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
  'Available skills for this work. Follow the app protocol and existing permissions. Each name is pinned for this turn. Use user_skill (action: load, name) for Optional skills only when relevant to the current step. Packages are outside the workspace. Use user_skill to read resources or run scripts.';
const REQUIRED_LOAD =
  'Before acting, load each Required skill via user_skill (action: load, name) and follow its instructions. While nextOffset is present, repeat user_skill load with nextCall exactly as given, even on repeated pages. Only a page without nextOffset ends the instructions. If blocked, report where you stopped.';
const MORE_SKILLS = 'Use user_skill (action: list) to see more optional skills.';

/** 先为每个必读包留出入口，小正文能完整放入才替换摘要。超限时不截断指令。 */
export function withUserSkills(system: string, skills: readonly SkillSnapshot[], budget: number): string {
  const required = skills
    .filter((skill) => !skill.automatic)
    .map((skill) => {
      const title = `${skill.name} (v${skill.version})`;
      const label = `Required: ${title}`;
      return { skill, title, label, summary: `${label} — ${skillSummary(skill)}` };
    });
  const optional = skills.filter((skill) => skill.automatic);
  const size = (text: string) => Buffer.byteLength(text) + 2;
  let remaining = budget - size(SKILL_HEADER) - (required.length ? size(REQUIRED_LOAD) : 0);
  for (const entry of required) remaining -= size(entry.summary);
  // 历史已超出软预算时，只保留本轮不可省略的名称、版本和续读方式，交给既有上下文引擎处理历史。
  if (remaining < 0) {
    if (!required.length) return system;
    return [
      system,
      ...required.map((item) => item.label),
      'Before acting, follow app rules and load Required skills via user_skill (action: load, name). While nextOffset is present, repeat user_skill with nextCall.',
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
  for (const skill of optional) {
    const item = `Optional: ${skill.name} — ${skillSummary(skill)}`;
    if (size(item) + size(MORE_SKILLS) > remaining) {
      if (size(MORE_SKILLS) <= remaining) sections.push(MORE_SKILLS);
      break;
    }
    sections.push(item);
    remaining -= size(item);
  }
  return sections.join('\n\n');
}
