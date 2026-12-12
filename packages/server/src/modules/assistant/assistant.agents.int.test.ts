import {
  AssistantPage,
  DevelopmentRole,
  DevelopmentWorkspaceKind,
  ErrorCode,
  openDevelopmentConversationOp,
  ServerEventType,
  saveDevelopmentAgentOp,
  sendAssistantMessageOp,
} from '@aw/shared';
import { expect, it } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp } from '../../../test/helpers/app.ts';
import { addProject } from '../../../test/helpers/tasks.ts';

it('保存自定义 Agent 只通知关联的会话，有会话工作时拒绝变更', async () => {
  const app = await createTestApp();
  try {
    const { project } = await addProject(app);
    const definition = {
      name: '检查',
      description: '审查',
      prompt: '审查代码',
      role: DevelopmentRole.Readonly,
      modelPreference: null,
      projectId: project.id,
    };
    const agent = (await app.call(saveDevelopmentAgentOp, definition)).body;
    const input = { projectId: project.id, kind: DevelopmentWorkspaceKind.Direct };
    const other = (await app.call(openDevelopmentConversationOp, input)).body;
    const workspaceId = other.workspace?.id;
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const c = await app.call(openDevelopmentConversationOp, { ...input, workspaceId, agentId: agent.id });
      expect(c.status).toBe(201);
      ids.push(c.body.id);
    }
    const events: { id: string; name: string | undefined }[] = [];
    const unsubscribe = app.app.events.subscribe((e) => {
      if (e.type === ServerEventType.AssistantUpdated) events.push({ id: e.data.id, name: e.data.agent?.name });
    });
    const edit = (name: string) => app.call(saveDevelopmentAgentOp, { ...definition, id: agent.id, name });
    const saved = await edit('新名称');
    expect(saved.status).toBe(200);
    unsubscribe();
    expect(events.sort((a, b) => a.id.localeCompare(b.id))).toEqual(
      ids.sort((a, b) => a.localeCompare(b)).map((id) => ({ id, name: '新名称' })),
    );
    const id = ids.at(-1);
    if (!id) throw new Error('Missing owner');
    app.fake.enqueue(script().hang());
    await app.call(sendAssistantMessageOp, { id, text: '请检查', context: { page: AssistantPage.Home, params: {} } });
    expect((await edit('越权变更')).raw.json()).toMatchObject({ error: { code: ErrorCode.AssistantAgentUnavailable } });
    expect(app.app.services.assistant.get(id).agent?.name).toBe('新名称');
  } finally {
    await app.close();
  }
});
