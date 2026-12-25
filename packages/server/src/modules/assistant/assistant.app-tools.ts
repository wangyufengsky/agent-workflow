import { AppError, ErrorCode, MCP_APP_CALL, MCP_APP_TOOLS } from '@aw/shared';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import type { createToolGuides, ToolGuideScope } from './assistant.tool-guides.ts';

export const appToolsInput = z.strictObject({
  action: z.enum(['search', 'describe']),
  query: z
    .string()
    .describe('A goal, a topic name, or the exact short application tool name. Empty search lists topics.'),
});
export const appCallInput = z.strictObject({
  name: z.string().min(1).describe('Exact short name from app_tools, without the MCP server prefix.'),
  args: z
    .record(z.string(), z.unknown())
    .describe('Arguments object matching the operation schema, not a JSON string.'),
});

export const appEntries = [
  {
    name: MCP_APP_TOOLS,
    description:
      'Find app capabilities by goal (search), or get instructions and complete parameter schemas (describe).',
    input: appToolsInput,
  },
  {
    name: MCP_APP_CALL,
    description:
      'Run one deferred app operation. Use a known schema directly, or describe it with app_tools. Use advertised direct tools separately. Respect approval requests and wait for the app reply.',
    input: appCallInput,
  },
];

/** 首版只有两种目录动作，不记录模型看过什么。范围和预算每次由本轮现场提供。 */
export function discover(
  guides: ReturnType<typeof createToolGuides>,
  given: Record<string, unknown>,
  scope: ToolGuideScope,
) {
  const input = appToolsInput.safeParse(given);
  if (!input.success) throw invalidArguments(input.error);
  return guides[input.data.action](input.data.query, scope);
}

export function invalidArguments(error: z.ZodError, tool?: Tool) {
  return new AppError(ErrorCode.ValidationFailed, 'Tool arguments are invalid', {
    issues: error.issues.flatMap((issue) =>
      issue.code === 'unrecognized_keys'
        ? issue.keys.map((key) => ({ path: [...issue.path, key], message: 'Unknown field' }))
        : [{ path: issue.path, message: issue.message }],
    ),
    ...(tool && { inputSchema: tool.inputSchema }),
  });
}

/** 工具调用的元信息仅能由桥接层放在外层。合法的目标 conversationId 等仍按原业务契约校验。 */
export function rejectMetadata(args: Record<string, unknown>) {
  const queue: unknown[] = [args];
  while (queue.length) {
    const value = queue.pop();
    if (!value || typeof value !== 'object') continue;
    for (const [key, child] of Object.entries(value)) {
      if (key.startsWith('__aw')) throw new AppError(ErrorCode.McpToolNotAllowed, 'Unsupported call metadata');
      if (child && typeof child === 'object') queue.push(child);
    }
  }
}
