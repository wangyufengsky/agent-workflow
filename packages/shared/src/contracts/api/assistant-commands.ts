import { z } from 'zod';

/** 一次选择指向显示过的具体版本。文件更新后必须重新选择。 */
export const assistantCommandSchema = z.strictObject({
  id: z.string().min(1),
  arguments: z.string(),
  mode: z.enum(['native', 'template']).optional(),
  confirmedShell: z.boolean().optional(),
});
export type AssistantCommand = z.infer<typeof assistantCommandSchema>;
export const commandDefinitionSchema = z.object({
  id: z.string(),
  name: z.string(),
  source: z.enum(['project', 'user', 'opencode']),
  /** 只有服务当前生效的版本才能保留原名。文件扫描到的同名项仅供模板使用。 */
  native: z.boolean().optional(),
  model: z.string().optional(),
  modelUnavailable: z.boolean().optional(),
  changesRole: z.boolean().optional(),
  path: z.string(),
  description: z.string(),
  template: z.string(),
  hints: z.array(z.string()),
});
export type CommandDefinition = z.infer<typeof commandDefinitionSchema>;

/** OpenCode 先替换参数，再展开反引号命令。界面预览和后端授权使用同一段展开后的文本。 */
export function renderCommand(template: string, args: string) {
  const words = args.match(/"[^"]*"|'[^']*'|[^\s"']+/gu)?.map((part) => part.replace(/^(['"])(.*)\1$/su, '$2')) ?? [];
  const max = Math.max(0, ...Array.from(template.matchAll(/\$(\d+)/gu), (m) => Number(m[1])));
  // 宿主分两步替换，包括位置参数引入的 $ARGUMENTS 和字符串替换中的 $$ 等写法。
  const positional = template.replace(/\$(\d+)/gu, (_, index: string) => {
    const n = Number(index);
    return n === max ? words.slice(n - 1).join(' ') : (words[n - 1] ?? '');
  });
  const content = positional.replaceAll('$ARGUMENTS', args);
  return args && max === 0 && !template.includes('$ARGUMENTS') ? `${content}\n\n${args}` : content;
}
export const commandShell = (text: string) =>
  Array.from(text.matchAll(/!`[^`]+`/gu), (match) => ({
    script: match[0].slice(2, -1),
    start: match.index,
    end: match.index + match[0].length,
  }));

/** OpenCode 1.19.0 不匹配 ASCII 单词或反引号紧跟的 @，逗号、反引号和句尾的点不属于路径。 */
export function commandReferences(text: string) {
  return Array.from(
    new Set(
      Array.from(text.matchAll(/(?<![\w\u0060])@([^\s,\u0060]+)/gu), (m) => (m[1] ?? '').replace(/\.+$/u, '') || '.'),
    ),
  );
}
