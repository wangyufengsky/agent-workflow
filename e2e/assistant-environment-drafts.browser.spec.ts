import { assistantConversationSchema, developmentAgentSchema } from '@aw/shared';
import { expect } from '@playwright/test';
import { test } from './assistant-fixtures.ts';
import { API_BASE, AUTH } from './env.ts';
import { createProject } from './helpers.ts';

for (const surface of ['主页', '侧栏']) {
  test(`${surface}保存工作环境中的角色，不发送原会话的草稿`, async ({ page, request, ownConversation }) => {
    const project = await createProject(request, null);
    const created = await request.post(`${API_BASE}/assistant/development/conversations`, {
      headers: AUTH,
      data: { projectId: project.id, kind: 'direct', agentId: 'build' },
    });
    expect(created.ok()).toBe(true);
    const conversation = assistantConversationSchema.parse(await created.json());
    ownConversation(conversation.id);
    const url = `${API_BASE}/assistant/conversations/${conversation.id}`;
    const messages: string[] = [];
    page.on('request', (outgoing) => {
      if (outgoing.method() === 'POST' && outgoing.url().endsWith('/messages')) messages.push(outgoing.url());
    });
    await page.goto(`/?conversation=${conversation.id}`);
    const location = page.getByRole('button', { name: /^当前工作环境/ });
    await expect(location).toContainText('主目录');
    if (surface === '侧栏') {
      await page.getByRole('link', { name: '设置', exact: true }).click();
      await page.keyboard.press('ControlOrMeta+j');
      await expect(page.getByRole('complementary', { name: '应用助手' })).toContainText('主目录');
    }
    const draft = '核对后再实施，不要立即执行';
    const input = page.getByRole('textbox', { name: surface === '主页' ? '告诉助手，或开始任务' : '发给助手的消息' });
    await input.fill(draft);
    await location.click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('button', { name: '工作方式' }).click();
    await dialog.getByRole('button', { name: '新建 Agent' }).click();
    const name = `核对账单（${surface}）`;
    await dialog.getByLabel('名称', { exact: true }).fill(name);
    await dialog.getByLabel('说明', { exact: true }).fill('核对交易与退款');
    const save = page.waitForResponse(
      (res) => res.request().method() === 'POST' && res.url().endsWith('/assistant/development/agents'),
    );
    await dialog.getByRole('button', { name: '保存', exact: true }).click();
    const agent = developmentAgentSchema.parse(await (await save).json());
    try {
      expect(agent.projectId).toBe(project.id);
      await expect(dialog).toContainText(name);
      await dialog
        .locator('section')
        .filter({ hasText: name })
        .getByRole('button', { name: '编辑', exact: true })
        .click();
      const description = dialog.getByLabel('说明', { exact: true });
      await description.fill('核对已退款的交易');
      await description.press('Enter');
      await expect(dialog).toContainText('核对已退款的交易');
      await dialog.getByRole('button', { name: '关闭', exact: true }).click();
      await expect(dialog).toHaveCount(0);
      const current = assistantConversationSchema.parse(await (await request.get(url, { headers: AUTH })).json());
      expect.soft(messages).toEqual([]);
      expect.soft(current.usage.turns).toBe(0);
      expect(current.agent?.id).toBe(conversation.agent?.id);
      expect(current.workspace?.id).toBe(conversation.workspace?.id);
      await expect(input).toHaveValue(draft);
      // 继续使用原来的快捷键能正常发送同一条草稿。
      const reply = await request.post(`${API_BASE}/dev/fake-opencode/scripts`, {
        headers: AUTH,
        data: { match: { directory: project.repoPath }, steps: [{ type: 'text', text: '收到，等你确认' }] },
      });
      expect(reply.ok()).toBe(true);
      const sent = page.waitForResponse((res) => res.url() === `${url}/messages` && res.request().method() === 'POST');
      await input.press('ControlOrMeta+Enter');
      expect((await sent).ok()).toBe(true);
      await expect(page.getByText('收到，等你确认', { exact: true })).toBeVisible();
      await expect(input).toHaveValue('');
      expect(messages).toEqual([`${url}/messages`]);
    } finally {
      const removed = await request.delete(`${API_BASE}/assistant/development/agents/${agent.id}`, { headers: AUTH });
      expect(removed.ok()).toBe(true);
    }
  });
}
