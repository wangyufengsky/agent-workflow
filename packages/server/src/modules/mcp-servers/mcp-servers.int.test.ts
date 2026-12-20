import {
  createManagedMcpServerOp,
  deleteManagedMcpServerOp,
  ErrorCode,
  ExternalMcpTransport,
  listManagedMcpServersOp,
  MCP_SERVER_NAME,
  testManagedMcpServerOp,
  updateManagedMcpServerOp,
} from '@aw/shared';
import { afterEach, expect, it } from 'vitest';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import type { CredentialCipher } from '../credentials/index.ts';

const testCipher: CredentialCipher = {
  isAvailable: async () => true,
  encrypt: async (plain) => Buffer.from(`enc:${Buffer.from(plain, 'utf8').toString('base64')}`, 'utf8'),
  decrypt: async (ciphertext) =>
    Buffer.from(Buffer.from(ciphertext).toString('utf8').replace(/^enc:/u, ''), 'base64').toString('utf8'),
};

let app: TestApp | undefined;
afterEach(() => app?.close());

it('支持应用自管外部 MCP 增删改、凭据加密存储、注入 opencode 与真实连接测试', async () => {
  app = await createTestApp({ cipher: testCipher });
  const t = app;

  // 1. 禁止与内置 MCP 重名
  const reserved = await t.call(createManagedMcpServerOp, {
    name: MCP_SERVER_NAME,
    transport: ExternalMcpTransport.Remote,
    url: t.assistantMcpUrl,
  });
  expect(reserved.status).toBe(400);
  expect(reserved.body).toMatchObject({ error: { code: ErrorCode.McpServerNameReserved } });

  // 2. 创建远程 MCP（直接指向测试后端自身的 /mcp/assistant 验证真实 Streamable HTTP + Bearer 鉴权与工具发现）
  const created = (
    await t.call(createManagedMcpServerOp, {
      name: 'internal-demo',
      transport: ExternalMcpTransport.Remote,
      url: t.assistantMcpUrl,
      headers: { Authorization: `Bearer ${t.app.assistantMcpToken}` },
    })
  ).body;
  expect(created.name).toBe('internal-demo');
  expect(created.headerKeys).toEqual(['Authorization']);
  expect(created.hasHeaderSecrets).toBe(true);
  // DTO 中绝不暴露密文或明文令牌
  expect(JSON.stringify(created)).not.toContain(t.app.assistantMcpToken);

  // 3. 重名校验
  const duplicate = await t.call(createManagedMcpServerOp, {
    name: 'internal-demo',
    transport: ExternalMcpTransport.Local,
    command: ['node', '-v'],
  });
  expect(duplicate.status).toBe(409);
  expect(duplicate.body).toMatchObject({ error: { code: ErrorCode.McpServerAlreadyExists } });

  // 4. 真实连接测试并返回可用工具列表
  const tested = (await t.call(testManagedMcpServerOp, { id: created.id })).body;
  expect(tested.ok).toBe(true);
  expect(tested.tools.length).toBeGreaterThan(0);

  // 5. 生成 opencode 注入项：启用时包含解密后的请求头，停用时排除
  const enabledEntries = await t.app.services.mcpServers.opencodeEntries();
  expect(enabledEntries['internal-demo']).toEqual({
    type: 'remote',
    url: t.assistantMcpUrl,
    headers: { Authorization: `Bearer ${t.app.assistantMcpToken}` },
    enabled: true,
  });

  // 不传 headers 时保留既有密文
  const disabled = (await t.call(updateManagedMcpServerOp, { id: created.id, enabled: false })).body;
  expect(disabled.enabled).toBe(false);
  expect(disabled.hasHeaderSecrets).toBe(true);
  expect(await t.app.services.mcpServers.opencodeEntries()).toEqual({});

  // 传空对象清空凭据后，连接测试因缺少鉴权失败并脱敏返回 502
  const cleared = (await t.call(updateManagedMcpServerOp, { id: created.id, headers: {} })).body;
  expect(cleared.hasHeaderSecrets).toBe(false);
  expect(cleared.headerKeys).toEqual([]);
  const failedTest = await t.call(testManagedMcpServerOp, { id: created.id });
  expect(failedTest.status).toBe(502);
  expect(failedTest.body).toMatchObject({ error: { code: ErrorCode.McpServerConnectFailed } });

  // 6. 删除后列表清空
  expect((await t.call(deleteManagedMcpServerOp, { id: created.id })).status).toBe(204);
  expect((await t.call(listManagedMcpServersOp, {})).body.items).toEqual([]);
});
