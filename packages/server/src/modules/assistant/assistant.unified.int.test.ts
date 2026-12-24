import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  AssistantPage,
  createConversationOp,
  DevelopmentRole,
  DevelopmentWorkspaceKind,
  ErrorCode,
  getOpencodeHeadersOp,
  getProjectOp,
  getSettingsOp,
  MCP_APP_CALL,
  MCP_APP_TOOLS,
  openDevelopmentConversationOp,
  PermissionMode,
  sendAssistantMessageOp,
  setOpencodeHeadersOp,
  updateSettingsOp,
} from '@aw/shared';
import { expect, it } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp } from '../../../test/helpers/app.ts';
import { describeTool, runDeferredTool } from '../../../test/helpers/assistant-tools.ts';
import { connectMcp } from '../../../test/helpers/mcp.ts';
import { addProject } from '../../../test/helpers/tasks.ts';
import { DATABASE_FILE } from '../../core/db/database.ts';

it('空库、旧 simple 和 pro 库用同一组助手工具，设置重启后仍在，只读角色不能写入', async () => {
  const seed = await createTestApp();
  const { dataDir } = seed;
  const { project, repo } = await addProject(seed);
  const commit = await repo.git('rev-parse', 'HEAD');
  const saved = await seed.call(updateSettingsOp, {
    'ui.theme': 'codex',
    'ai.defaultModel': 'opencode/fake-model',
    'browser.sites': [{ pattern: '*.example.test', access: 'read', queryPaths: [] }],
    'network.noProxy': ['localhost'],
    'assistant.alwaysAllow': ['tasks.create'],
    'scheduler.maxConcurrentAttempts': 3,
  });
  const headers = await seed.call(setOpencodeHeadersOp, {
    items: [{ name: 'X-Client', value: 'test', secret: false }],
  });
  await seed.close();
  expect(saved.status).toBe(200);
  expect(headers.status).toBe(200);
  const expected = { ...saved.body };
  let names: { listed: string[]; catalog: string[] } | undefined;
  for (const mode of [undefined, 'simple', 'pro']) {
    if (mode) {
      const db = new DatabaseSync(join(dataDir, DATABASE_FILE));
      try {
        db.prepare("INSERT OR REPLACE INTO settings VALUES ('ui.mode', ?, 0)").run(JSON.stringify(mode));
      } finally {
        db.close();
      }
    }
    const t = await createTestApp({ dataDir });
    const mcp = await connectMcp(t.assistantMcpUrl, t.app.assistantMcpToken);
    try {
      const listed = (await mcp.listTools()).tools.map(({ name }) => name).sort();
      const catalog = t.app
        .assistantTools()
        .map(({ name }) => name)
        .sort();
      names ??= { listed, catalog };
      expect({ listed, catalog }).toEqual(names);
      expect(listed).toEqual(expect.arrayContaining([MCP_APP_CALL, MCP_APP_TOOLS]));
      expect(listed).not.toContain('git_status');
      const {
        body: { id },
      } = await t.call(createConversationOp, { projectId: project.id });
      const context = { page: AssistantPage.Home, params: {} };
      await t.call(sendAssistantMessageOp, { id, text: '核对仓库', context });
      await t.fake.settled();
      await describeTool(t, id, 'git_status');
      const result = await runDeferredTool(t, id, 'git_status', { id: project.id });
      expect(result).toMatchObject({ isError: false, body: { commit } });
      expect(t.fake.prompts.at(-1)?.system).not.toMatch(/interface mode|pro.mode/i);
      const readonly = await t.call(openDevelopmentConversationOp, {
        projectId: project.id,
        kind: DevelopmentWorkspaceKind.Direct,
        agentId: DevelopmentRole.Readonly,
        permissionMode: PermissionMode.Full,
      });
      t.fake.enqueue(script().callDeferredTool('settings_update', { 'ui.theme': 'dracula' }));
      await t.call(sendAssistantMessageOp, { id: readonly.body.id, text: '修改主题', context });
      await t.fake.settled();
      expect(t.fake.toolCalls.at(-1)?.result).toMatchObject({ code: ErrorCode.McpToolNotAllowed });
      const current = await t.call(getSettingsOp, {});
      expect(current.body).not.toHaveProperty(['ui.mode']);
      expect(current.body).toEqual(expected);
      expect((await t.call(getOpencodeHeadersOp, {})).body).toEqual(headers.body);
      expect((await t.call(getProjectOp, { id: project.id })).body).toMatchObject({
        name: project.name,
        repoPath: project.repoPath,
      });
      expected['ui.introAnimation'] = !current.body['ui.introAnimation'];
      expect((await t.call(updateSettingsOp, { 'ui.introAnimation': expected['ui.introAnimation'] })).body).toEqual(
        expected,
      );
    } finally {
      await mcp.close();
      await t.close();
    }
  }
  const restarted = await createTestApp({ dataDir });
  try {
    expect((await restarted.call(getSettingsOp, {})).body).toEqual(expected);
    expect((await restarted.call(getOpencodeHeadersOp, {})).body).toEqual(headers.body);
  } finally {
    await restarted.close();
  }
});
