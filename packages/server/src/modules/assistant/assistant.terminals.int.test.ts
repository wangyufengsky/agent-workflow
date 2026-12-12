import {
  API_PREFIX,
  AssistantPage,
  closeAssistantTerminalOp,
  createAssistantTerminalOp,
  DevelopmentWorkspaceKind,
  deleteConversationOp,
  ErrorCode,
  listAssistantTerminalsOp,
  openDevelopmentConversationOp,
  releaseDevelopmentWorkspaceOp,
  sendAssistantMessageOp,
  updateAssistantTerminalOp,
  writeAssistantTerminalOp,
} from '@aw/shared';
import { expect, it } from 'vitest';
import { createTestApp } from '../../../test/helpers/app.ts';
import { addProject } from '../../../test/helpers/tasks.ts';

it('工作区共享时仍按会话路由终端，释放与删除检查占用，击键不进日志和模型', async () => {
  const app = await createTestApp();
  try {
    const { project } = await addProject(app);
    const request = { projectId: project.id, kind: DevelopmentWorkspaceKind.Isolated };
    const { id, workspace } = (await app.call(openDevelopmentConversationOp, request)).body;
    if (!workspace) throw new Error('Expected an isolated workspace');
    const other = (await app.call(openDevelopmentConversationOp, { ...request, workspaceId: workspace.id })).body;
    const terminal = (await app.call(createAssistantTerminalOp, { id })).body;
    const terminalId = terminal.id;
    expect(terminal).toMatchObject({ cwd: workspace.directory, workspaceId: workspace.id, running: true });
    const text = 'private-terminal-input';
    expect((await app.call(writeAssistantTerminalOp, { id, terminalId, data: text })).status).toBe(204);
    const cross = { id: other.id, terminalId };
    expect((await app.call(listAssistantTerminalsOp, { id: other.id })).body.items).toEqual([]);
    expect((await app.call(writeAssistantTerminalOp, { ...cross, data: text })).body).toMatchObject({
      error: { code: ErrorCode.AssistantTerminalClosed },
    });
    expect((await app.call(updateAssistantTerminalOp, { ...cross, title: '改名' })).status).toBe(409);
    expect((await app.call(closeAssistantTerminalOp, cross)).status).toBe(409);
    const url = API_PREFIX + '/assistant/conversations/' + other.id + '/terminals/' + terminalId + '/output';
    expect((await app.app.server.inject({ url })).statusCode).toBe(401);
    expect((await app.call(releaseDevelopmentWorkspaceOp, { id: workspace.id })).body).toMatchObject({
      error: { code: ErrorCode.AssistantWorkspaceBusy },
    });
    const sent = await app.call(sendAssistantMessageOp, {
      id,
      text: '请检查文件',
      context: { page: AssistantPage.Home, params: {} },
    });
    expect(sent.status).toBe(200);
    expect(app.fake.prompts).toHaveLength(1);
    expect(JSON.stringify(app.fake.prompts)).not.toContain(text);
    expect(JSON.stringify(app.logs)).not.toContain(text);
    await app.fake.settled();
    expect((await app.call(deleteConversationOp, { id })).status).toBe(204);
    expect(app.app.services.assistant.terminals.count(workspace.id)).toBe(0);
    expect((await app.call(releaseDevelopmentWorkspaceOp, { id: workspace.id })).status).toBe(204);
  } finally {
    await app.close();
  }
});
