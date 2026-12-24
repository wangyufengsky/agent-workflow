import { getSkillCatalogOp } from '@aw/shared';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { createTestApp } from './app.ts';
import { connectMcp } from './mcp.ts';

/** 从运行时读取真实应用定义与内置原文，两个测试不各自维护工具参数副本。 */
export async function readAssistantGuideRegistry() {
  const tools: Tool[] = [];
  const app = await createTestApp();
  try {
    const mcp = await connectMcp(app.assistantMcpUrl, app.app.assistantMcpToken);
    try {
      let cursor: string | undefined;
      do {
        const page = await mcp.listTools(cursor ? { cursor } : {});
        tools.push(...page.tools.filter(({ name }) => name !== 'app_tools' && name !== 'app_call'));
        cursor = page.nextCursor;
      } while (cursor);
      return { tools, skills: (await app.call(getSkillCatalogOp, {})).body.builtin };
    } finally {
      await mcp.close();
    }
  } finally {
    await app.close();
  }
}
