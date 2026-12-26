import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  assistantConversationSchema,
  listTaskTransfersOp,
  ThemeId,
  transferTaskOp,
  workbenchNoteSchema,
  workbenchTodoSchema,
} from '@aw/shared';
import { type APIRequestContext, expect, type Page } from '@playwright/test';
import { test } from './assistant-fixtures.ts';
import { holdReply } from './collaboration-samples.ts';
import { API_BASE, AUTH } from './env.ts';
import {
  createProject,
  deferredAppTool,
  MIN_WINDOW,
  patchSettings,
  queueAssistantTurn,
  queueResearchTurn,
} from './helpers.ts';

const date = '2034-04-03';
const workbench = `${API_BASE}/workbench`;
const conversations = `${API_BASE}/assistant/conversations`;
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const editor = (page: Page) => page.getByLabel('发给助手的消息', { exact: true });
const home = (page: Page) => page.getByLabel('告诉助手，或开始任务', { exact: true });
const recipient = (page: Page) => page.getByTestId('assistant-recipient');
const clipboard = '用户已复制的稽核编号 X72';

async function post(request: APIRequestContext, url: string, data: Record<string, unknown>) {
  const response = await request.post(url, { headers: AUTH, data });
  await expect(response).toBeOK();
  return response.json();
}

async function chat(request: APIRequestContext, own: (id: string) => void, projectId: string, title: string) {
  const c = assistantConversationSchema.parse(await post(request, conversations, { projectId, title }));
  own(c.id);
  return c;
}

async function todo(request: APIRequestContext, data: Record<string, unknown>) {
  return workbenchTodoSchema.parse(await post(request, `${workbench}/todos/upsert`, data));
}

async function readTodo(request: APIRequestContext, id: string) {
  const response = await request.get(`${workbench}/todos`, { headers: AUTH, params: { ids: id } });
  return workbenchTodoSchema
    .array()
    .parse((await response.json()).items)
    .find((t) => t.id === id);
}

async function handoff(page: Page) {
  await button(page, '待办操作').press('Enter');
  await page.getByRole('menuitem', { name: '交给主 Agent' }).click();
}

async function file(page: Page, name: string) {
  await page
    .locator('input[type=file]')
    .setInputFiles({ name, mimeType: 'text/plain', buffer: Buffer.from('附件示例') });
  await expect(button(page, `查看 ${name}`)).toBeVisible();
}

async function enter(page: Page, url = '/workbench') {
  await page.goto(url);
  await page.evaluate((text) => navigator.clipboard.writeText(text), clipboard);
}

async function openWorkbench(page: Page) {
  await page.getByRole('link', { name: /^今日工作台/ }).click();
  await expect(button(page, '今日')).toBeVisible();
}

function sends(page: Page) {
  const requests: string[] = [];
  page.on('request', (r) => {
    if (r.method() === 'POST' && (r.url() === conversations || r.url().endsWith('/messages'))) requests.push(r.url());
  });
  return requests;
}

test.beforeEach(async ({ page, request }) => {
  await page.clock.setFixedTime(new Date(`${date}T12:00:00`));
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await patchSettings(request, { 'ui.theme': ThemeId.Codex, 'assistant.alwaysAllow': [] });
});

test('06 · B 有文字和附件，待办只送达已关联的 A，历史引用按 ID 跟随顺延日期', async ({
  page,
  request,
  ownConversation,
}, info) => {
  const a = await createProject(request, null);
  const b = await createProject(request, null);
  const target = await chat(request, ownConversation, a.id, '退款联调 A17');
  const other = await chat(request, ownConversation, b.id, '结算复核 B42');
  const item = await todo(request, {
    date,
    title: '核对退款差额 X52',
    note: '待核实',
    projectId: a.id,
    linkedConversationId: target.id,
  });
  try {
    await enter(page, `/?conversation=${target.id}`);
    await home(page).fill('A 的待发备注');
    await file(page, 'A核对.txt');
    await page.getByRole('complementary', { name: '项目与会话' }).getByText(other.title, { exact: true }).click();
    await expect(home(page)).toHaveValue('');
    await home(page).fill('B 的独立输入');
    await file(page, 'B核对.txt');
    await openWorkbench(page);
    const opened = sends(page);
    await handoff(page);
    await expect(recipient(page)).toContainText(target.title);
    await expect(editor(page)).toHaveValue('A 的待发备注');
    await expect(button(page, '查看 A核对.txt')).toBeVisible();
    await expect(button(page, '查看 B核对.txt')).toHaveCount(0);
    await expect(recipient(page)).toContainText(a.name);
    const ref = page.getByRole('button', { name: /移除引用.*待办.*核对退款差额 X52/ });
    await expect(ref).toBeVisible();
    await expect(editor(page)).toBeFocused();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(clipboard);
    await ref.click();
    await expect(ref).toBeHidden();
    await editor(page).press('Escape');
    await expect(editor(page)).toBeHidden();
    expect(opened).toEqual([]);
    expect(await readTodo(request, item.id)).toEqual(item);
    await handoff(page);
    await expect(ref).toBeVisible();
    await editor(page).fill('帮我核对这条待办');
    await page.setViewportSize(MIN_WINDOW);
    await page.screenshot({ path: info.outputPath('linked-destination.png'), animations: 'disabled' });
    await todo(request, { id: item.id, note: '已核实差额来自运费' });
    await queueAssistantTurn(request, [{ type: 'text', text: '已核对实际待办 X52。' }]);
    const sent = page.waitForResponse(`${conversations}/${target.id}/messages`);
    await editor(page).press('Enter');
    const result = await sent;
    expect(result.ok()).toBe(true);
    expect(result.request().postDataJSON()).toMatchObject({
      text: '帮我核对这条待办',
      workRefs: [{ kind: 'todo', id: item.id }],
    });
    expect(result.request().postDataJSON().attachmentIds).toHaveLength(1);
    await expect(page.getByTestId('assistant-messages')).toContainText('已核对实际待办 X52。');
    const moved = await todo(request, { id: item.id, date: '2034-04-08', title: '已顺延的 X52' });
    await page.getByTestId('work-links').getByRole('button', { name: /待办/ }).click();
    await expect(page.getByText(moved.title, { exact: true })).toBeVisible();
    await expect(button(page, '待办操作')).toBeFocused();
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.getByRole('complementary', { name: '项目与会话' }).getByText(other.title, { exact: true }).click();
    await expect(home(page)).toHaveValue('B 的独立输入');
    await expect(button(page, '查看 B核对.txt')).toBeVisible();
  } finally {
    await request.delete(`${workbench}/todos/${item.id}`, { headers: AUTH });
  }
});

for (const inProject of [true, false]) {
  test(`06 · 未关联${inProject ? '项目' : '个人'}待办复用对应新对话草稿，接受消息后再关联`, async ({
    page,
    request,
  }, info) => {
    const project = await createProject(request, null);
    const projectId = inProject ? project.id : null;
    const item = await todo(request, { date, projectId, title: '核对账单 N48' });
    try {
      await patchSettings(request, { 'ui.theme': ThemeId.Dracula });
      await enter(page, inProject ? `/?assistantProjectId=${project.id}` : '/?assistant=true');
      if (!inProject) await button(page, '新建独立对话').click();
      await home(page).fill('原有聊天草稿');
      await file(page, 'N48.txt');
      await openWorkbench(page);
      const opened = sends(page);
      await handoff(page);
      await expect(recipient(page)).toContainText(inProject ? project.name : '独立对话');
      await expect(editor(page)).toHaveValue('原有聊天草稿');
      await expect(button(page, '查看 N48.txt')).toBeVisible();
      await expect(page.getByRole('button', { name: /移除引用.*待办.*核对账单 N48/ })).toBeVisible();
      expect(opened).toEqual([]);
      await page.setViewportSize(MIN_WINDOW);
      await page.screenshot({
        path: info.outputPath(inProject ? 'project-draft.png' : 'general-draft.png'),
        animations: 'disabled',
      });
      await queueAssistantTurn(request, [{ type: 'text', text: '接受待办 N48' }]);
      const created = page.waitForResponse((r) => r.url() === conversations && r.request().method() === 'POST');
      const sent = page.waitForResponse((r) => r.url().endsWith('/messages') && r.request().method() === 'POST');
      await editor(page).press('Enter');
      const target = assistantConversationSchema.parse(await (await created).json());
      expect(target.projectId).toBe(projectId);
      const result = await sent;
      expect(result.url()).toBe(`${conversations}/${target.id}/messages`);
      expect(result.ok()).toBe(true);
      expect(result.request().postDataJSON()).toMatchObject({
        text: '原有聊天草稿',
        workRefs: [{ kind: 'todo', id: item.id }],
      });
      expect(result.request().postDataJSON().attachmentIds).toHaveLength(1);
      await expect(page.getByTestId('assistant-messages')).toContainText('接受待办 N48');
      expect((await readTodo(request, item.id))?.linkedConversationId).toBe(target.id);
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(clipboard);
    } finally {
      await request.delete(`${workbench}/todos/${item.id}`, { headers: AUTH });
    }
  });
}

test('2A · 笔记保存失败或待回执时不提炼，成功后只引用原 ID，历史定位同名笔记', async ({ page, request }) => {
  const project = await createProject(request, null);
  const title = '联调会议 T34';
  const note = workbenchNoteSchema.parse(
    await post(request, `${workbench}/notes/save`, { projectId: project.id, title, content: '初版' }),
  );
  const other = workbenchNoteSchema.parse(
    await post(request, `${workbench}/notes/save`, { title, content: '同名备份' }),
  );
  const body = page.getByPlaceholder('写下排查记录');
  const extract = async () => {
    await button(page, '笔记操作').click();
    await page.getByRole('menuitem', { name: '提炼为助手记忆' }).click();
  };
  try {
    await enter(page, `/?assistantProjectId=${project.id}`);
    await home(page).fill('继续保留操作限制');
    await openWorkbench(page);
    await button(page, '笔记').click();
    await page.getByRole('button', { name: /联调会议 T34.*初版/ }).click();
    const refresh = await holdReply(page, `${workbench}/notes`);
    try {
      await body.fill('长'.repeat(100_001));
      await extract();
      await refresh.received;
      await expect(page.getByRole('alert')).toContainText('保存失败');
      await expect(editor(page)).toBeHidden();
    } finally {
      refresh.release();
    }
    const held = await holdReply(page, `${workbench}/notes/save`);
    try {
      await body.fill('已确认原始数据不出项目');
      await extract();
      await held.received;
      await expect(editor(page)).toBeHidden();
    } finally {
      held.release();
    }
    await expect(recipient(page)).toContainText(project.name);
    await expect(editor(page)).toHaveValue(/继续保留操作限制[\s\S]*记忆/);
    await expect(editor(page)).not.toHaveValue(/原始数据/);
    await expect(page.getByRole('button', { name: /移除引用.*笔记.*联调会议 T34/ })).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(clipboard);
    await queueAssistantTurn(request, [
      deferredAppTool('memory_create', { scope: 'project', content: '原始数据不出项目' }),
      { type: 'text', text: '请确认这条记忆。' },
    ]);
    const sent = page.waitForResponse((r) => r.url().endsWith('/messages') && r.request().method() === 'POST');
    await editor(page).press('Enter');
    const result = await sent;
    expect(result.ok()).toBe(true);
    expect(result.request().postDataJSON().workRefs).toEqual([{ kind: 'note', id: note.id }]);
    const confirmation = page.getByRole('region', { name: '需要你确认：保存助手记忆' });
    await expect(confirmation).toContainText(project.name);
    await expect(confirmation).toContainText('原始数据不出项目');
    await confirmation.getByRole('button', { name: '取消', exact: true }).click();
    await expect(confirmation).toBeHidden();
    await page.getByRole('button', { name: /联调会议 T34.*同名备份/ }).click();
    await expect(body).toHaveValue('同名备份');
    await page.getByTestId('work-links').getByRole('button', { name: /笔记/ }).click();
    await expect(body).toHaveValue('已确认原始数据不出项目');
    await expect(body).toBeFocused();
  } finally {
    await request.delete(`${workbench}/notes/${note.id}`, { headers: AUTH });
    await request.delete(`${workbench}/notes/${other.id}`, { headers: AUTH });
  }
});

test('2A · 等待提炼时切换笔记再回来，旧回执只完成保存，不抢走正在写的输入', async ({ page, request }) => {
  await createProject(request, null);
  const save = `${workbench}/notes/save`;
  const a = workbenchNoteSchema.parse(await post(request, save, { title: '联调 A37', content: '未核对' }));
  const b = workbenchNoteSchema.parse(await post(request, save, { title: '签字 B38', content: '待签字' }));
  const body = page.getByPlaceholder('写下排查记录');
  const extract = async () => {
    await button(page, '笔记操作').click();
    await page.getByRole('menuitem', { name: '提炼为助手记忆' }).click();
  };
  try {
    await enter(page);
    await button(page, '笔记').click();
    const first = page.getByRole('button', { name: /联调 A37/ });
    await first.click();
    const held = await holdReply(page, save);
    try {
      await body.fill('仅在测试环境核对');
      await extract();
      await held.received;
      await page.getByRole('button', { name: /签字 B38/ }).click();
      await expect(body).toHaveValue(b.content);
      await first.click();
      await body.focus();
      await expect(page.getByText(/保存中…/)).toBeVisible();
    } finally {
      held.release();
    }
    await expect(page.getByText(/自动保存/)).toBeVisible();
    await expect(body).toHaveValue('仅在测试环境核对');
    await expect(editor(page)).toBeHidden();
    await expect(body).toBeFocused();
    await extract();
    await expect(page.getByRole('button', { name: /移除引用.*笔记.*联调 A37/ })).toBeVisible();
    await expect(editor(page)).toBeFocused();
  } finally {
    await request.delete(`${workbench}/notes/${a.id}`, { headers: AUTH });
    await request.delete(`${workbench}/notes/${b.id}`, { headers: AUTH });
  }
});

test('4A · 模板要求进入可编辑输入，关闭不新建会话、不发送、不改剪贴板', async ({ page, request }) => {
  await createProject(request, null);
  await enter(page);
  const opened = sends(page);
  await button(page, '工作台操作').click();
  await page.getByRole('menuitem', { name: '模板与定时' }).click();
  await page.getByPlaceholder('用自然语言定制模板').fill('加一节回滚风险提醒');
  await button(page, 'AI 生成').click();
  await expect(editor(page)).toHaveValue(/加一节回滚风险提醒/);
  await expect(editor(page)).toBeFocused();
  await editor(page).fill('改成只提本周阻塞');
  await editor(page).press('Escape');
  await expect(editor(page)).toBeHidden();
  expect(opened).toEqual([]);
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(clipboard);
});

for (const reason of [
  '已归档',
  '项目不匹配',
  '受限子会话',
  '工作区已释放',
  '需要先确认项目配置',
  '当前角色不能读取待办',
]) {
  test(`4A · 原目标${reason}时先说明原因，取消不跳转，可选所属项目新草稿`, async ({
    page,
    request,
    ownConversation,
  }) => {
    const project = await createProject(request, null);
    const alternative = await createProject(request, null);
    let id: string;
    if (reason === '工作区已释放' || reason === '需要先确认项目配置' || reason === '当前角色不能读取待办') {
      const isolated = reason === '工作区已释放';
      const original = assistantConversationSchema.parse(
        await post(request, `${API_BASE}/assistant/development/conversations`, {
          projectId: project.id,
          kind: isolated ? 'isolated' : 'direct',
          agentId: reason === '当前角色不能读取待办' ? 'readonly' : 'build',
        }),
      );
      id = original.id;
      ownConversation(id);
      if (!original.workspace) throw new Error('Missing workspace');
      if (isolated) {
        await expect(
          await request.delete(`${API_BASE}/assistant/development/workspaces/${original.workspace.id}`, {
            headers: AUTH,
          }),
        ).toBeOK();
      } else if (reason === '需要先确认项目配置')
        await writeFile(join(original.workspace.directory, 'opencode.json'), '{}');
    } else if (reason === '受限子会话') {
      const parent = assistantConversationSchema.parse(
        await post(request, `${API_BASE}/assistant/development/conversations`, {
          projectId: project.id,
          kind: 'direct',
          agentId: 'build',
        }),
      );
      ownConversation(parent.id);
      await expect(
        await request.post(`${API_BASE}/dev/fake-opencode/scripts`, {
          headers: AUTH,
          data: {
            match: { agent: 'aw-development-readonly', directory: project.repoPath },
            steps: [{ type: 'text', text: '已核对回调。' }],
          },
        }),
      ).toBeOK();
      const child = await post(request, `${conversations}/${parent.id}/delegations`, {
        requestId: randomUUID(),
        goal: '核对回调',
        expected: '列明结果',
        agentId: 'readonly',
        isolated: false,
        allowWrite: false,
      });
      id = child.childId;
      ownConversation(id);
    } else {
      id = (await chat(request, ownConversation, reason === '已归档' ? project.id : alternative.id, '旧关联 C76')).id;
      if (reason === '已归档')
        await expect(
          await request.patch(`${conversations}/${id}`, { headers: AUTH, data: { archived: true } }),
        ).toBeOK();
    }
    const item = await todo(request, { title: '待办 C76', date, projectId: project.id, linkedConversationId: id });
    try {
      await enter(page);
      const opened = sends(page);
      await handoff(page);
      const choice = page.getByRole('dialog').filter({ hasText: reason });
      await expect(choice).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(choice).toBeHidden();
      await expect(editor(page)).toBeHidden();
      await handoff(page);
      await choice.getByRole('button', { name: /新对话/ }).click();
      await expect(recipient(page)).toContainText(project.name);
      await expect(editor(page)).toBeFocused();
      await expect(page.getByRole('button', { name: /移除引用.*待办 C76/ })).toBeVisible();
      expect(opened).toEqual([]);
      expect((await readTodo(request, item.id))?.linkedConversationId).toBe(id);
      if (reason === '工作区已释放' || reason === '当前角色不能读取待办') {
        await queueAssistantTurn(request, [{ type: 'text', text: '已接收原待办 C76' }]);
        const sent = page.waitForResponse((r) => r.url().endsWith('/messages') && r.request().method() === 'POST');
        await editor(page).press('Enter');
        const result = await sent;
        expect(result.ok()).toBe(true);
        const target = assistantConversationSchema.parse(await result.json());
        expect(target.id).not.toBe(id);
        expect(target.projectId).toBe(project.id);
        expect((await readTodo(request, item.id))?.linkedConversationId).toBe(target.id);
      }
    } finally {
      await request.delete(`${workbench}/todos/${item.id}`, { headers: AUTH });
    }
  });
}

test('4A · 已删除的待办无法发送，输入、原引用和附件保持可编辑', async ({ page, request, ownConversation }) => {
  const project = await createProject(request, null);
  const target = await chat(request, ownConversation, project.id, '失效引用 D47');
  const item = await todo(request, {
    date,
    projectId: project.id,
    title: '待核对 D47',
    linkedConversationId: target.id,
  });
  try {
    await enter(page);
    await handoff(page);
    const ref = page.getByRole('button', { name: /移除引用.*待核对 D47/ });
    await expect(ref).toBeVisible();
    await editor(page).fill('只处理当前引用');
    await file(page, 'D47.txt');
    await expect(await request.delete(`${workbench}/todos/${item.id}`, { headers: AUTH })).toBeOK();
    const sent = page.waitForResponse(`${conversations}/${target.id}/messages`);
    await editor(page).press('Enter');
    expect((await sent).ok()).toBe(false);
    await expect(page.getByRole('alert')).toContainText(/不存在|失效|删除/);
    await expect(editor(page)).toHaveValue('只处理当前引用');
    await expect(button(page, '查看 D47.txt')).toBeVisible();
    await expect(ref).toBeVisible();
    await ref.press('Enter');
    await expect(ref).toBeHidden();
    await expect(editor(page)).toHaveValue('只处理当前引用');
  } finally {
    if (await readTodo(request, item.id)) await request.delete(`${workbench}/todos/${item.id}`, { headers: AUTH });
  }
});

test('4A · 已有普通草稿和附件，编辑后的模板要求沿用报告模板确认，取消不写入', async ({ page, request }, info) => {
  await createProject(request, null);
  await enter(page, '/?assistant=true');
  await button(page, '新建独立对话').click();
  await home(page).fill('只写现有发布风险');
  await file(page, '核查 T91.txt');
  await openWorkbench(page);
  await button(page, '工作台操作').click();
  await page.getByRole('menuitem', { name: '模板与定时' }).click();
  await page.getByPlaceholder('用自然语言定制模板').fill('加一节回滚风险提醒');
  await button(page, 'AI 生成').click();
  await expect(editor(page)).toHaveValue(/只写现有发布风险[\s\S]*加一节回滚风险提醒/);
  await expect(button(page, '查看 核查 T91.txt')).toBeVisible();
  const title = '仅内部 T91';
  await editor(page).fill('创建周报模板，仅内部 T91，只写本周阻塞。');
  await queueAssistantTurn(request, [
    deferredAppTool('workbench_upsertTemplate', { name: title, kind: 'weekly', sections: ['本周阻塞'] }),
    { type: 'text', text: '请确认报告模板。' },
  ]);
  const sent = page.waitForResponse((r) => r.url().endsWith('/messages') && r.request().method() === 'POST');
  await editor(page).press('Enter');
  const result = await sent;
  expect(result.ok()).toBe(true);
  expect(result.request().postDataJSON().text).toBe('创建周报模板，仅内部 T91，只写本周阻塞。');
  expect(result.request().postDataJSON().attachmentIds).toHaveLength(1);
  const confirmation = page.getByRole('region', { name: '需要你确认：保存报告模板' });
  await expect(confirmation).toBeVisible();
  await page.setViewportSize(MIN_WINDOW);
  await page.screenshot({ path: info.outputPath('template-confirm.png'), animations: 'disabled' });
  await confirmation.getByRole('button', { name: '取消', exact: true }).click();
  await expect(confirmation).toBeHidden();
  const templates = await request.get(`${workbench}/templates`, { headers: AUTH });
  expect((await templates.json()).items).not.toContainEqual(expect.objectContaining({ name: title }));
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(clipboard);
});

test('06 · 键盘可选择和取消转交，历史记录删除后提示原件已删', async ({ page, request }, info) => {
  await createProject(request, null);
  const item = await todo(request, { date, title: '核对长途话费 K23' });
  try {
    await enter(page);
    await page.setViewportSize(MIN_WINDOW);
    const trigger = button(page, '待办操作');
    const hand = page.getByRole('menuitem', { name: '交给主 Agent' });
    await trigger.press('Enter');
    await expect(hand).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(hand).not.toBeFocused();
    await page.keyboard.press('ArrowUp');
    await expect(hand).toBeFocused();
    await page.screenshot({ path: info.outputPath('keyboard-menu.png'), animations: 'disabled' });
    await page.keyboard.press('Escape');
    await expect(trigger).toBeFocused();
    await expect(editor(page)).toBeHidden();
    await page.keyboard.press('Enter');
    await expect(hand).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(editor(page)).toBeFocused();
    await queueAssistantTurn(request, [{ type: 'text', text: '已核对话费 K23。' }]);
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('assistant-messages')).toContainText('已核对话费 K23。');
    const links = page.getByTestId('work-links');
    await expect(await request.delete(`${workbench}/todos/${item.id}`, { headers: AUTH })).toBeOK();
    await links.getByRole('button', { name: /待办/ }).press('Enter');
    await expect(links).toContainText('待办已删除');
    await expect(editor(page)).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(clipboard);
  } finally {
    if (await readTodo(request, item.id)) await request.delete(`${workbench}/todos/${item.id}`, { headers: AUTH });
  }
});

test('4A · 从较早的助手回复发起正式任务，定位仍是该回复，只关联对应发言的待办', async ({
  page,
  request,
  ownConversation,
}) => {
  const project = await createProject(request, null);
  const target = await chat(request, ownConversation, project.id, '核对回退方案');
  const base = { projectId: project.id, title: '排查退款差异', linkedConversationId: target.id };
  const item = await todo(request, { ...base, date, note: '先核实差旅费' });
  const other = await todo(request, { ...base, date: '2034-04-05', note: '再核实燃油费' });
  const reply = '检查差旅费入账时间。';
  try {
    await enter(page);
    await handoff(page);
    await queueAssistantTurn(request, [{ type: 'text', text: reply }]);
    await editor(page).press('Enter');
    const stream = page.getByTestId('assistant-messages');
    await expect(stream).toContainText(reply);
    const launch = stream.getByRole('button', { name: '发起协作', exact: true });
    await expect(launch).toHaveCount(1);
    await queueAssistantTurn(request, [{ type: 'text', text: '检查燃油费入账时间。' }]);
    await post(request, `${conversations}/${target.id}/messages`, {
      text: '继续核对下一条',
      workRefs: [{ kind: 'todo', id: other.id }],
      context: { page: 'home', params: {} },
    });
    await expect(launch).toHaveCount(2);
    const source = Number(
      await stream
        .locator('[data-source-seq]')
        .filter({ has: page.getByRole('button', { name: '发起协作', exact: true }) })
        .first()
        .getAttribute('data-source-seq'),
    );
    expect(source).toBeGreaterThan(0);
    const form = page.getByRole('dialog', { name: '转为任务' });
    const start = async () => {
      await launch.first().click();
      await page.getByRole('dialog', { name: '发起协作' }).getByRole('button', { name: '开发任务' }).click();
      await expect(form.getByLabel('需求', { exact: true })).toHaveValue(reply);
    };
    await start();
    await form.getByRole('button', { name: '取消', exact: true }).click();
    expect((await readTodo(request, item.id))?.linkedTaskId).toBeNull();
    await start();
    const url = `${API_BASE}/assistant/task-transfers`;
    const transferred = page.waitForResponse((r) => r.url() === url && r.request().method() === 'POST');
    await form.getByRole('button', { name: '保存草稿' }).click();
    const response = await transferred;
    expect(response.status()).toBe(201);
    const task = transferTaskOp.output.parse(await response.json());
    const origins = listTaskTransfersOp.output.parse(await (await request.get(url, { headers: AUTH })).json());
    expect(origins.find((t) => t.taskId === task.id)).toMatchObject({ conversationId: target.id, seq: source });
    expect((await readTodo(request, other.id))?.linkedTaskId).toBeNull();
    expect((await readTodo(request, item.id))?.linkedTaskId).toBe(task.id);
  } finally {
    for (const t of [item, other]) await request.delete(`${workbench}/todos/${t.id}`, { headers: AUTH });
  }
});

test('06 · 连点历史中的两条引用，先返回的待办不能抢走后选的笔记', async ({ page, request, ownConversation }) => {
  const project = await createProject(request, null);
  const target = await chat(request, ownConversation, project.id, '核对报销材料');
  const item = await todo(request, { date, projectId: project.id, title: '确认报销单号 K92' });
  const note = workbenchNoteSchema.parse(
    await post(request, `${workbench}/notes/save`, { projectId: project.id, title: '附件位置', content: '左上角 X73' }),
  );
  const first = await holdReply(page, `${workbench}/todos?ids=${item.id}`);
  const noteUrl = `${workbench}/notes?id=${note.id}`;
  const second = Promise.withResolvers<void>();
  await page.route(noteUrl, async (route) => {
    await second.promise;
    await route.continue();
  });
  try {
    await queueAssistantTurn(request, [{ type: 'text', text: '已核对引用。' }]);
    await post(request, `${conversations}/${target.id}/messages`, {
      text: '一起核对两条记录',
      workRefs: [
        { kind: 'todo', id: item.id },
        { kind: 'note', id: note.id },
      ],
      context: { page: 'home', params: {} },
    });
    await enter(page, `/?conversation=${target.id}`);
    const links = page.getByTestId('work-links');
    const todoLink = links.getByRole('button', { name: /待办/ });
    const noteLink = links.getByRole('button', { name: /笔记/ });
    await todoLink.click();
    await first.received;
    const readingNote = page.waitForRequest(noteUrl);
    await noteLink.click();
    await readingNote;
    await expect(todoLink).toBeDisabled();
    await expect(noteLink).toBeDisabled();
    first.release();
    await expect(todoLink).toBeEnabled();
    await expect(noteLink).toBeDisabled();
    second.resolve();
    const body = page.getByPlaceholder('写下排查记录');
    await expect(body).toHaveValue(note.content);
    await expect(body).toBeFocused();
    await expect(page).toHaveURL(new RegExp(`#workbench-note-${note.id}$`));
  } finally {
    first.release();
    second.resolve();
    await request.delete(`${workbench}/todos/${item.id}`, { headers: AUTH });
    await request.delete(`${workbench}/notes/${note.id}`, { headers: AUTH });
  }
});

for (const kind of ['问答轮次', '待办']) {
  test(`5A · 在命令面板打开${kind}时，待确认的主页会话跟到侧栏，返回历史原文则收起`, async ({
    page,
    request,
    ownConversation,
  }) => {
    const project = await createProject(request, null);
    const conversation = await chat(request, ownConversation, project.id, '复核报销单记忆');
    const item = await todo(request, { projectId: project.id, date, title: '核对报销单 K903' });
    const panel = page.getByRole('complementary', { name: '应用助手' });
    const pending = page.getByRole('region', { name: '需要你确认：保存助手记忆' });
    try {
      if (kind === '问答轮次') {
        await queueResearchTurn(request, project, [
          {
            type: 'callTool',
            name: 'submit_answer',
            args: {
              answer: '单据编号 P537 必填 [1]',
              citations: [{ type: 'file', path: 'package.json', start_line: 1, end_line: 1 }],
            },
          },
        ]);
        await page.goto('/knowledge?projectId=' + project.id);
        const box = page.getByLabel('向项目提问');
        await box.fill('报销要填哪些字段？');
        await button(page, '发送').click();
        await expect(page.getByTestId('knowledge-turn')).toContainText('P537');
      }
      await queueAssistantTurn(request, [
        deferredAppTool('memory_create', { scope: 'project', content: '复核前保留原始报销凭证' }),
        { type: 'text', text: '请确认报销凭证要求。' },
      ]);
      await post(request, `${conversations}/${conversation.id}/messages`, {
        text: '记下复核要求',
        workRefs: [{ kind: 'todo', id: item.id }],
        context: { page: 'home', params: {} },
      });
      await page.goto('/?conversation=' + conversation.id);
      await expect(pending).toContainText('复核前保留原始报销凭证');
      await home(page).fill('再看看附件');
      await page.keyboard.press('ControlOrMeta+k');
      const palette = page.getByRole('dialog', { name: '命令面板' });
      const keyword = kind === '问答轮次' ? 'P537' : 'K903';
      await palette.getByRole('combobox').fill(keyword);
      await palette.getByRole('option', { name: new RegExp(keyword) }).click();
      if (kind === '问答轮次') await expect(page.getByTestId('knowledge-turn')).toContainText('P537');
      else await expect(page).toHaveURL(new RegExp('#workbench-todo-' + item.id + '$'));
      await expect(panel).toContainText('复核前保留原始报销凭证');
      await expect(editor(page)).toHaveValue('再看看附件');
      await panel.getByTestId('work-links').getByRole('button', { name: /待办/ }).click();
      await expect(page).toHaveURL(new RegExp('#workbench-todo-' + item.id + '$'));
      await expect(panel).toBeHidden();
      await page.keyboard.press('ControlOrMeta+j');
      await expect(pending).toBeVisible();
      await expect(editor(page)).toHaveValue('再看看附件');
    } finally {
      await request.delete(`${workbench}/todos/${item.id}`, { headers: AUTH });
    }
  });
}

test('6A · 视口下沿的待办菜单向上展开，滚离原记录后不再接受键盘删除', async ({ page, request }, info) => {
  await createProject(request, null);
  const ids: string[] = [];
  try {
    for (let i = 0; i < 15; i++) ids.push((await todo(request, { date, title: `退款确认 D${i + 10}` })).id);
    await page.setViewportSize(MIN_WINDOW);
    await enter(page);
    const triggers = button(page, '待办操作');
    await expect(triggers).toHaveCount(ids.length);
    const trigger = triggers.last();
    await trigger.evaluate((el) => el.scrollIntoView({ block: 'end' }));
    await trigger.press('Enter');
    const menu = page.getByRole('menu', { name: '待办操作' });
    const first = menu.getByRole('menuitem', { name: '交给主 Agent' });
    const last = menu.getByRole('menuitem', { name: '删除', exact: true });
    await expect(first).toBeFocused();
    await expect(first).toBeInViewport({ ratio: 1 });
    await page.keyboard.press('End');
    await expect(last).toBeFocused();
    await expect(last).toBeInViewport({ ratio: 1 });
    await expect(menu).toBeInViewport({ ratio: 1 });
    await page.screenshot({ path: info.outputPath('todo-menu-bottom.png'), animations: 'disabled' });
    await expect(trigger).toHaveCSS('opacity', '1');
    await page.keyboard.press('Escape');
    await expect(trigger).toBeFocused();
    await page.keyboard.press('Enter');
    await page.keyboard.press('End');
    await expect(last).toBeFocused();
    await page.mouse.move(200, 350);
    await page.mouse.wheel(0, -1600);
    await expect(trigger).not.toBeInViewport();
    await expect(menu).toBeHidden();
    await page.keyboard.press('Enter');
    await expect(menu).toBeHidden();
    await expect(triggers).toHaveCount(ids.length);
    const result = await request.get(`${workbench}/todos`, { headers: AUTH });
    const remaining = workbenchTodoSchema.array().parse((await result.json()).items);
    expect(remaining.map((item) => item.id)).toEqual(expect.arrayContaining(ids));
  } finally {
    for (const id of ids) await request.delete(`${workbench}/todos/${id}`, { headers: AUTH });
  }
});

test('4A · 窄窗从工作台打开模板与定时，键盘切换和返回都留在原处', async ({ page, request }, info) => {
  await createProject(request, null);
  try {
    await patchSettings(request, { 'ui.theme': ThemeId.Dracula });
    await page.setViewportSize({ width: 700, height: 520 });
    await page.goto('/workbench');
    const trigger = button(page, '工作台操作');
    const dialog = page.getByRole('dialog', { name: '模板与定时' });
    await trigger.press('Enter');
    await page.getByRole('menuitem', { name: '模板与定时' }).press('Enter');
    await expect(dialog).toBeInViewport({ ratio: 1 });
    await expect(dialog.getByPlaceholder('用自然语言定制模板')).toBeInViewport({ ratio: 1 });
    await expect(button(page, '报告模板')).toBeFocused();
    await page.screenshot({ path: info.outputPath('templates-open.png'), animations: 'disabled' });
    await page.keyboard.press('Tab');
    await expect(button(page, '定时整理')).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(dialog.getByRole('switch', { name: '自动草拟周报' })).toBeInViewport({ ratio: 1 });
    await expect(dialog.getByRole('switch', { name: '自动草拟日报' })).toBeInViewport({ ratio: 1 });
    await expect(button(page, '完成')).toBeInViewport({ ratio: 1 });
    await page.screenshot({ path: info.outputPath('schedule-dark.png'), animations: 'disabled' });
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(trigger).toBeFocused();
  } finally {
    await patchSettings(request, { 'ui.theme': ThemeId.Codex });
  }
});
