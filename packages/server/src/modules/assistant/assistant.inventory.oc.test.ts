import {
  AssistantToolName,
  AssistantTurnStatus,
  createConversationOp,
  DevelopmentRole,
  DevelopmentWorkspaceKind,
  getAssistantContextOp,
  MCP_ASSISTANT_TOOL_PREFIX,
  MCP_TOOL_PREFIX,
  openDevelopmentConversationOp,
  ServerEventType,
  saveDevelopmentAgentOp,
  sendAssistantMessageOp,
  updateSettingsOp,
} from '@aw/shared';
import { toolCost } from '@aw/shared/context';
import { expect, it } from 'vitest';
import { z } from 'zod';
import { createTestApp } from '../../../test/helpers/app.ts';
import { compactionProvider, type Request } from '../../../test/helpers/compaction-provider.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { addProject } from '../../../test/helpers/tasks.ts';

// 按提供方的原始格式计量，包括工具包装。临时路径、原生版本会影响字节数。
function inventory({ messages, tools }: Request) {
  const system = messages
    .filter((m) => m.role === 'system')
    .map((m) => z.string().parse(m.content))
    .join(' ');
  const names = tools.map((tool) => z.object({ function: z.object({ name: z.string() }) }).parse(tool).function.name);
  const app = tools.filter((_, i) => names[i]?.startsWith(MCP_ASSISTANT_TOOL_PREFIX));
  const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
  return {
    names,
    system,
    metrics: {
      systemChars: system.length,
      systemBytes: Buffer.byteLength(system),
      total: names.length,
      bytes: bytes(tools),
      app: app.length,
      appBytes: bytes(app),
      nativeBytes: bytes(tools.filter((_, i) => !names[i]?.startsWith(MCP_ASSISTANT_TOOL_PREFIX))),
    },
  };
}

it('@opencode 普通、项目、开发与自定义角色在提供方看见的首轮工具和系统开销', async () => {
  const provider = compactionProvider();
  const t = await createTestApp({ realOpencode: true, env: await provider.start() });
  try {
    await t.app.start(t.port);
    expect((await t.call(updateSettingsOp, { 'ai.defaultModel': 'fixture/inventory' })).status).toBe(200);
    const { project } = await addProject(t);
    const projectId = project.id;
    const custom = await t.call(saveDevelopmentAgentOp, {
      projectId,
      name: 'Audit',
      description: 'Audit tooling',
      prompt: 'Only read files.',
      role: DevelopmentRole.Readonly,
      modelPreference: null,
    });
    expect(custom.body).toMatchObject({ role: DevelopmentRole.Readonly });
    for (const role of [
      'general',
      'project',
      DevelopmentRole.Build,
      DevelopmentRole.Plan,
      DevelopmentRole.Readonly,
      'custom',
    ] as const) {
      const {
        body: { id },
      } =
        role === 'general' || role === 'project'
          ? await t.call(createConversationOp, role === 'general' ? {} : { projectId })
          : await t.call(openDevelopmentConversationOp, {
              projectId,
              kind: DevelopmentWorkspaceKind.Direct,
              agentId: role === 'custom' ? custom.body.id : role,
            });
      const offset = provider.requests.length;
      const idle = waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && !c.busy);
      expect(
        (await t.call(sendAssistantMessageOp, { id, text: '你好', context: { page: 'home', params: {} } })).status,
      ).toBe(200);
      expect((await idle).usage.latest?.status).toBe(AssistantTurnStatus.Completed);
      const request = provider.requests.slice(offset).find((r) => r.tools.length > 0);
      if (!request) throw new Error('No tool-bearing model request');
      const { names, metrics, system } = inventory(request);
      // 原生协议与逐轮系统信息合起来只含一份身份，角色和自定义正文均不得叠加。
      expect(system.split('You are the main agent in Agent Workflow.')).toHaveLength(2);
      for (const value of ['Audit tooling', 'Only read files.'])
        expect(system.split(value)).toHaveLength(role === 'custom' ? 2 : 1);
      if (role === 'custom' || role === DevelopmentRole.Readonly) {
        expect(system).not.toContain('Analyze this workspace');
        expect(system.split('When asked about this code')).toHaveLength(2);
      }
      console.info('provider inventory', role, JSON.stringify(metrics));
      const {
        body: { budget },
      } = await t.call(getAssistantContextOp, { id });
      const sizes = budget?.toolSizes;
      if (!sizes) throw new Error('Missing tool budget snapshot');
      console.info('tool budget', role, JSON.stringify(sizes));
      expect(sizes.toolCount).toBe(metrics.app);
      expect(sizes.toolBytes + sizes.wrapperBytes).toBe(metrics.appBytes);
      expect(sizes.nativeToolBytes).toBe(metrics.nativeBytes);
      expect(toolCost(sizes, 4).knownBytes).toBe(metrics.bytes);
      if (role !== 'general' && role !== 'project') expect(sizes.externalToolBytes).toBe(0);
      for (const short of ['user_skill', 'app_tools', 'app_call', 'session_spawn', AssistantToolName.ListRelatedWork])
        expect(names).toContain(MCP_ASSISTANT_TOOL_PREFIX + short);
      expect(names.includes(MCP_ASSISTANT_TOOL_PREFIX + AssistantToolName.SuggestDevelopment)).toBe(
        role === 'general' || role === 'project',
      );
      // 普通、项目和 Build 可申请正式审查，受限角色不能获得启动指引。
      const review = role === 'general' || role === 'project' || role === DevelopmentRole.Build;
      expect(system.match(/app_tools describe git-review/g) ?? []).toHaveLength(review ? 1 : 0);
      if (review) {
        expect(system).toMatch(/reviewer.*diff.*do not.*shell/i);
        if (role === DevelopmentRole.Build) expect(system).toMatch(/review.*active workspace/i);
        else expect(system).toMatch(/worktrees_list.*ask.*dirty/i);
      }
      // 请求目录之前需要知道渲染证据的来源，直接抓取响应读不到运行时错误。
      expect(system.match(/app_tools[^.]*rendered[^.]*console/gi)).toHaveLength(1);
      expect(system.match(/webfetch[^.]*cannot/gi)).toHaveLength(1);
      for (const short of ['browser_readUrl', 'browser_read'])
        expect(names).not.toContain(MCP_ASSISTANT_TOOL_PREFIX + short);
      expect(names).not.toContain('skill');
      for (const short of ['tasks_create', 'git_stage', 'knowledge_ask', 'gitReviews_list', 'decks_updateSlide'])
        expect(names).not.toContain(MCP_ASSISTANT_TOOL_PREFIX + short);
      expect(names.some((name) => name.startsWith(MCP_TOOL_PREFIX))).toBe(false);
      if (role === DevelopmentRole.Readonly || role === DevelopmentRole.Plan || role === 'custom') {
        for (const tool of [
          'bash',
          'edit',
          'write',
          `${MCP_ASSISTANT_TOOL_PREFIX}git_stage`,
          `${MCP_ASSISTANT_TOOL_PREFIX}tasks_create`,
        ])
          expect(names).not.toContain(tool);
      } else {
        expect(names).toContain(`${MCP_ASSISTANT_TOOL_PREFIX}projects_list`);
        expect(names).toContain(`${MCP_ASSISTANT_TOOL_PREFIX}session_spawn`);
      }
    }
  } finally {
    await t.close();
    await provider.close();
  }
});
