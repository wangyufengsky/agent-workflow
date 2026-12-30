import {
  AssistantPage,
  AssistantToolName,
  AssistantTurnStatus,
  createSkillOp,
  DevelopmentRole,
  DevelopmentWorkspaceKind,
  listDelegationsOp,
  MCP_ASSISTANT_TOOL_PREFIX,
  McpToolName,
  openDevelopmentConversationOp,
  PermissionMode,
  ServerEventType,
  sendAssistantMessageOp,
  updateSettingsOp,
} from '@aw/shared';
import { expect, it } from 'vitest';
import { createTestApp } from '../../../test/helpers/app.ts';
import { compactionProvider } from '../../../test/helpers/compaction-provider.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { addProject } from '../../../test/helpers/tasks.ts';

it('@opencode 父级原生工具按名称委派，子会话首轮收到两份指定资料并运行其中的脚本', async () => {
  const provider = compactionProvider();
  const t = await createTestApp({ realOpencode: true, env: await provider.start() });
  try {
    await t.app.start(t.port);
    await t.call(updateSettingsOp, { 'ai.defaultModel': 'fixture/inventory', 'scheduler.maxConcurrentAttempts': 1 });
    const { project } = await addProject(t, { files: { 'sample.txt': 'example' } });
    const {
      body: { id },
    } = await t.call(openDevelopmentConversationOp, {
      projectId: project.id,
      kind: DevelopmentWorkspaceKind.Direct,
      agentId: DevelopmentRole.Build,
      permissionMode: PermissionMode.Full,
    });
    const path = 'scripts/check.cjs';
    const skillIds = [];
    for (const name of ['check-rows', 'format-report', 'parent-only']) {
      const response = await t.call(createSkillOp, {
        source: `---\nname: ${name}\ndescription: Analyze examples\n---\nRULE-${name}`,
        files:
          name === 'check-rows' ? [{ path, data: Buffer.from("console.log('rows-verified')").toString('base64') }] : [],
      });
      skillIds.push(response.body.id);
    }
    const spawn = MCP_ASSISTANT_TOOL_PREFIX + AssistantToolName.SessionSpawn;
    const run = MCP_ASSISTANT_TOOL_PREFIX + McpToolName.UserSkill;
    const goal = '核对样例';
    provider.inventory.push(
      { name: spawn, args: { goal, role: DevelopmentRole.Build, skillNames: ['check-rows', 'format-report'] } },
      { name: run, args: { name: 'check-rows', action: 'run', path, interpreter: 'node' } },
    );
    const returned = waitForEvent(
      t.app.events,
      ServerEventType.AssistantUpdated,
      (c) => c.id === id && !c.busy && c.usage.turns === 2,
    );
    const sent = await t.call(sendAssistantMessageOp, {
      id,
      text: '委派样例核对',
      context: { page: AssistantPage.Home, params: {} },
      skillIds,
    });
    expect(sent.status, sent.raw.body).toBe(200);
    await returned;
    expect((await t.call(listDelegationsOp, { id })).body.items).toMatchObject([
      { goal, outcome: AssistantTurnStatus.Completed },
    ]);
    const requests = provider.requests.filter((r) => r.tools.length);
    const first = requests[0];
    expect(first?.tools).toContainEqual(
      expect.objectContaining({
        function: expect.objectContaining({
          name: spawn,
          parameters: expect.objectContaining({
            properties: expect.objectContaining({ skillNames: expect.objectContaining({ type: 'array' }) }),
          }),
        }),
      }),
    );
    const child = requests.find(
      (r) => r.messages.at(-1)?.role === 'user' && JSON.stringify(r.messages.at(-1)?.content).includes(goal),
    );
    const system = JSON.stringify(child?.messages.filter((m) => m.role === 'system'));
    expect(system).toContain('RULE-check-rows');
    expect(system).toContain('RULE-format-report');
    expect(system).not.toContain('RULE-parent-only');
    expect(
      requests.some((r) =>
        r.messages.some((m) => m.role === 'tool' && JSON.stringify(m.content).includes('rows-verified')),
      ),
    ).toBe(true);
  } finally {
    await t.close();
    await provider.close();
  }
});
