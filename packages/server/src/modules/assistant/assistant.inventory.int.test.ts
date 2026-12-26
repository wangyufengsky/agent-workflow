import { readFile } from 'node:fs/promises';
import { AssistantToolName, MCP_APP_CALL, MCP_APP_TOOLS } from '@aw/shared';
import { expect, it } from 'vitest';
import { createTestApp } from '../../../test/helpers/app.ts';
import { connectMcp } from '../../../test/helpers/mcp.ts';
import { isDeferred } from './assistant.tool-guides.ts';

it('57D 逐项涵盖应用工具，没有重复、缺失或已撤销的入口', async () => {
  const doc = await readFile(
    new URL('../../../../../docs/design/unified-main-agent/tool-scopes.md', import.meta.url),
    'utf8',
  );
  const names = doc
    .split('\n')
    .filter((line) => line.startsWith('| `'))
    .flatMap((line) => Array.from((line.split('|')[1] ?? '').matchAll(/`(\w+)`/g), ([, name]) => name));
  const t = await createTestApp();
  try {
    const mcp = await connectMcp(t.assistantMcpUrl, t.app.assistantMcpToken);
    try {
      const registered: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await mcp.listTools(cursor ? { cursor } : {});
        registered.push(...page.tools.map((tool) => tool.name));
        cursor = page.nextCursor;
      } while (cursor);
      expect(new Set(registered).size).toBe(registered.length);
      const all = t.app.assistantTools().map((t) => t.name);
      expect(registered).toEqual([...registered].sort());
      expect(all).toEqual([...all].sort());
      const first = JSON.stringify((await mcp.listTools()).tools);
      expect(JSON.stringify((await mcp.listTools()).tools)).toBe(first);
      expect(names.sort()).toEqual(all.sort());
      expect(registered.sort()).toEqual(
        [
          ...all.filter((name) => !isDeferred(name) && name !== AssistantToolName.DelegateWork),
          MCP_APP_TOOLS,
          MCP_APP_CALL,
        ].sort(),
      );
    } finally {
      await mcp.close();
    }
  } finally {
    await t.close();
  }
});
