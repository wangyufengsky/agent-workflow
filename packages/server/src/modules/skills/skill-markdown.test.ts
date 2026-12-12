import { expect, it } from 'vitest';
import { parseSkillMarkdown } from './skill-markdown.ts';

it('OpenCode 用户包可用 1024 字符说明，内置 aw- 名称仍保留', () => {
  const description = 'a'.repeat(1024);
  const source = `---\nname: long-skill\ndescription: ${description}\n---\ndo\n`;
  expect(parseSkillMarkdown(source)).toEqual({ name: 'long-skill', description });
  expect(() => parseSkillMarkdown(source.replace('long-skill', 'aw-reserved'))).toThrow();
  expect(() => parseSkillMarkdown(source.replace(description, description + 'b'))).toThrow();
});
