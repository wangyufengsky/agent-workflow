import { MCP_ASSISTANT_TOOL_PREFIX, type PermissionRule } from '@aw/shared';
import { toolCost } from '@aw/shared/context';
import { expect, it, vi } from 'vitest';
import { createContextToolMeter } from './opencode.tool-meter.ts';

const owner = { kind: 'assistant', id: 'owner', taskId: null } as const;
const request = { owner, sessionId: 'physical', directory: '/repo', model: 'local/small' };
const definition = (name: string) => ({
  name,
  description: '处理数据',
  inputSchema: { type: 'object', properties: { value: { type: 'string' } } },
});
const recall = definition('recall');
const direct = definition('app_call');
const rule = (permission: string, action: PermissionRule['action']): PermissionRule => ({
  permission,
  action,
  pattern: '*',
});

it('同目录不同会话与回合用各自权限，模型或目录切换时重取原生清单，外部工具未计量和实际零值分开', async () => {
  let rules: PermissionRule[] = [];
  let external: number | undefined;
  let tools = [direct, recall];
  const nativeToolSizes = vi.fn(async () => [
    { id: 'read', bytes: 50, digest: 'read' },
    { id: 'write', bytes: 80, digest: 'write' },
    { id: 'invalid', bytes: 258, digest: 'invalid' },
  ]);
  const meter = createContextToolMeter(
    {
      isConnected: () => true,
      nativeToolSizes,
      agentRules: async () => [rule('edit', 'deny')],
      sessionRules: async () => rules,
    },
    () => ({ agent: 'test', tools, externalToolBytes: external }),
  );
  const first = await meter(request);
  expect(first).toMatchObject({
    toolCount: 2,
    toolBytes: Buffer.byteLength(JSON.stringify(tools)),
    nativeToolBytes: 52,
    recallTool: `${MCP_ASSISTANT_TOOL_PREFIX}recall`,
  });
  expect(first.externalToolBytes).toBeUndefined();
  const original = tools;
  tools = original.toReversed();
  expect((await meter(request)).toolDigests).toEqual(first.toolDigests);
  tools = [direct, { ...recall, description: '阅读资料' }];
  const changed = await meter(request);
  expect(changed.toolBytes).toEqual(first.toolBytes);
  expect(changed.toolDigests).not.toEqual(first.toolDigests);
  tools = original;
  const wrapped = tools.map(({ name, description, inputSchema }) => ({
    type: 'function',
    function: {
      name: MCP_ASSISTANT_TOOL_PREFIX + name,
      description,
      parameters: { ...inputSchema, additionalProperties: false },
    },
  }));
  expect(first.toolBytes + first.wrapperBytes).toBe(Buffer.byteLength(JSON.stringify(wrapped)));
  expect(toolCost(first, 4, 139).externalTokens).toBe(139);
  external = 351;
  rules = [rule('edit', 'ask')];
  const second = await meter({ ...request, sessionId: 'other', disabled: [`${MCP_ASSISTANT_TOOL_PREFIX}recall`] });
  expect(second).toMatchObject({ toolCount: 1, nativeToolBytes: 133, externalToolBytes: 351 });
  expect(second.recallTool).toBeUndefined();
  // 外部清单接在当前数组里，去掉重复括号，并在合并之后才向上取整。
  const merged = toolCost(second, 4, 139);
  expect(merged.knownBytes).toBe(Buffer.byteLength(JSON.stringify(wrapped.slice(0, 1))) + 133 + 351 - 2);
  expect(merged.total).toBe(Math.ceil(merged.knownBytes / 4));
  expect(merged.externalTokens).toBe(merged.total - merged.toolTokens);
  external = 0;
  tools = [recall];
  rules = [rule('*', 'deny'), rule(`${MCP_ASSISTANT_TOOL_PREFIX}recall`, 'allow')];
  const third = await meter(request);
  expect(third).toMatchObject({
    toolCount: 1,
    toolBytes: Buffer.byteLength(JSON.stringify(tools)),
    nativeToolBytes: 0,
    externalToolBytes: 0,
  });
  expect(toolCost(third, 4, 139).externalTokens).toBe(0);
  expect(nativeToolSizes).toHaveBeenCalledTimes(1);
  await meter({ ...request, model: 'local/large' });
  await meter({ ...request, directory: '/another' });
  expect(nativeToolSizes).toHaveBeenCalledTimes(3);
  tools = [{ ...recall, description: 'Version 2' }];
  expect((await meter(request)).toolBytes).toBe(Buffer.byteLength(JSON.stringify(tools)));
  meter.clear();
  await meter(request);
  expect(nativeToolSizes).toHaveBeenCalledTimes(4);
});

it('重建时不重启已断开的原生连接，空工具集不计数组包装', async () => {
  const nativeToolSizes = vi.fn(async () => []);
  const meter = createContextToolMeter(
    {
      isConnected: () => false,
      nativeToolSizes,
      sessionRules: async () => {
        throw new Error('unexpected session lookup');
      },
      agentRules: async () => {
        throw new Error('unexpected agent lookup');
      },
    },
    () => ({ agent: undefined, tools: [] }),
  );
  expect(await meter(request)).toEqual({ toolCount: 0, toolBytes: 0, wrapperBytes: 0 });
  expect(nativeToolSizes).not.toHaveBeenCalled();
});

it('只统计传输的受限定义差额，物理权限收窄后差额消失，不给受限工具附带召回权限', async () => {
  let rules: PermissionRule[] = [];
  const meter = createContextToolMeter(
    {
      isConnected: () => true,
      nativeToolSizes: async () => [],
      sessionRules: async () => rules,
      agentRules: async () => [],
    },
    () => ({ agent: 'specialist', tools: [direct], transmitted: [direct, recall] }),
  );
  const all = await meter(request);
  expect(all).toMatchObject({ toolCount: 1, restrictedToolCount: 1 });
  expect(all.recallTool).toBeUndefined();
  const wire = [direct, recall].map(({ name, description, inputSchema }) => ({
    type: 'function',
    function: {
      name: MCP_ASSISTANT_TOOL_PREFIX + name,
      description,
      parameters: { ...inputSchema, additionalProperties: false },
    },
  }));
  expect(toolCost(all, 4).knownBytes).toBe(Buffer.byteLength(JSON.stringify(wire)));
  rules = [rule(`${MCP_ASSISTANT_TOOL_PREFIX}recall`, 'deny')];
  const reduced = await meter(request);
  expect(reduced.restrictedToolBytes).toBeUndefined();
  expect(toolCost(reduced, 4).knownBytes).toBe(Buffer.byteLength(JSON.stringify(wire.slice(0, 1))));
});
