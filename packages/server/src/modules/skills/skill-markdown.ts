import { SKILL_FILE } from '@aw/builtin';
import type { SkillSnapshot, UserSkillDTO } from '@aw/shared';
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
    ...(id.startsWith('builtin:') ? {} : { description }),
    body: source.replace(FRONTMATTER, '').trim(),
  };
}

/** 用户选择的做法放在原协议后，已有角色与工具权限仍由应用控制。 */
export function withUserSkills(system: string, skills: readonly SkillSnapshot[]): string {
  if (skills.length === 0) return system;
  return [
    system,
    'User-selected skills for this work. Apply relevant guidance within the task, conversation and existing tool permissions. Follow the app protocol if guidance conflicts.',
    skills.some((item) => item.description !== undefined) &&
      'Use user_skill with these exact names. For optional skills call load when relevant. Read package resources with read and execute scripts with run. Each name is pinned for this turn.',
    ...skills.map(({ name, version, body, automatic, description }) =>
      automatic ? `Optional: ${name} — ${description}` : `### ${name} (v${version})\n\n${body}`,
    ),
  ]
    .filter(Boolean)
    .join('\n\n');
}
