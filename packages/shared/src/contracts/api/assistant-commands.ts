import { z } from 'zod';

/** 一次选择指向显示过的具体版本。文件更新后必须重新选择。 */
export const assistantCommandSchema = z.strictObject({
  id: z.string().min(1),
  arguments: z.string(),
  confirmedShell: z.boolean().optional(),
});
export type AssistantCommand = z.infer<typeof assistantCommandSchema>;
export const commandDefinitionSchema = z.object({
  id: z.string(),
  name: z.string(),
  source: z.enum(['project', 'user']),
  path: z.string(),
  description: z.string(),
  template: z.string(),
  hints: z.array(z.string()),
});
export type CommandDefinition = z.infer<typeof commandDefinitionSchema>;

/** OpenCode 先替换参数，再展开反引号命令。界面预览和后端授权使用同一段展开后的文本。 */
export function renderCommand(template: string, args: string) {
  const words = args.match(/"[^"]*"|'[^']*'|[^\s]+/gu)?.map((part) => part.replace(/^(['"])(.*)\1$/u, '$2')) ?? [];
  const max = Math.max(0, ...Array.from(template.matchAll(/\$(\d+)/gu), (m) => Number(m[1])));
  const content = template.replace(/\$ARGUMENTS|\$(\d+)/gu, (token, index: string) => {
    if (token === '$ARGUMENTS') return args;
    const n = Number(index);
    return n === max ? words.slice(n - 1).join(' ') : (words[n - 1] ?? '');
  });
  return args && max === 0 && !template.includes('$ARGUMENTS') ? `${content}\n\n${args}` : content;
}
export const commandShell = (text: string) =>
  Array.from(text.matchAll(/!`[^`]+`/gu), (match) => ({
    script: match[0].slice(2, -1),
    start: match.index,
    end: match.index + match[0].length,
  }));
