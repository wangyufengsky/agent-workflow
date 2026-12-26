import { USER_SKILL_PROMPT_MAX_BYTES } from '@aw/shared';
import { expect, it } from 'vitest';
import { assistantSkillPrompt, parseSkillMarkdown } from './skill-markdown.ts';

it('OpenCode 用户包可用 1024 字符说明，内置 aw- 名称仍保留', () => {
  const description = 'a'.repeat(1024);
  const source = `---\nname: long-skill\ndescription: ${description}\n---\ndo\n`;
  expect(parseSkillMarkdown(source)).toEqual({ name: 'long-skill', description });
  expect(() => parseSkillMarkdown(source.replace('long-skill', 'aw-reserved'))).toThrow();
  expect(() => parseSkillMarkdown(source.replace(description, description + 'b'))).toThrow();
});

it('手选正文不受自动候选影响，分开投放仍共用用户包首轮上限', () => {
  const required = { id: 'fixed', name: 'fixed', version: 1, body: 'x'.repeat(10_000) };
  const optional = Array.from({ length: 8 }, (_, i) => ({
    id: String(i),
    name: `extra-${i}`,
    body: '例'.repeat(240),
    version: 1,
    automatic: true,
  }));
  const base = 'system';
  const fixed = assistantSkillPrompt(base, [required], 100_000, () => '');
  const mixed = assistantSkillPrompt(base, [...optional, required], 100_000, () => '');
  expect(mixed.system).toBe(fixed.system);
  expect(mixed.system).toContain(required.body);
  expect(mixed.suggestions[0]).toContain('extra-0');
  const bytes = Buffer.byteLength([mixed.system, ...mixed.suggestions].join('\n\n')) - Buffer.byteLength(base);
  expect(bytes).toBeLessThanOrEqual(USER_SKILL_PROMPT_MAX_BYTES);
  expect(assistantSkillPrompt(base, optional, 100_000, () => '').system).toBe(base);
});
