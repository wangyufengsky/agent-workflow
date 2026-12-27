import {
  assistantConversationSchema,
  attachmentSchema,
  builtinSkillId,
  developmentAgentSchema,
  initiativeDetailSchema,
  taskDetailSchema,
} from '@aw/shared';
import { expect, type FileChooser, type Page } from '@playwright/test';
import { WHITE_PNG_BASE64 } from '../packages/server/test/fixtures/white-png.ts';
import { test } from './assistant-fixtures.ts';
import { holdReply } from './collaboration-samples.ts';
import { API_BASE, AUTH } from './env.ts';
import { addFromMenu, createProject, patchSettings, pickWorkflow, queueAssistantTurn } from './helpers.ts';

for (const surface of ['主页', '侧栏']) {
  test(`${surface}保存工作环境中的角色，不发送原会话的草稿`, async ({ page, request, ownConversation }) => {
    await page.clock.install({ time: new Date('2031-05-25T10:00:00') });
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
      // 关闭后立即回到草稿。下一帧恢复弹窗入口焦点时，不能抢走已选中的输入框。
      await page.clock.pauseAt(new Date('2031-05-25T10:01:00'));
      await dialog.getByRole('button', { name: '关闭', exact: true }).click();
      await expect(dialog).toHaveCount(0);
      await input.focus();
      await page.clock.resume();
      await page.evaluate(() => new Promise((done) => requestAnimationFrame(done)));
      await expect(input).toBeFocused();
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
      await page.keyboard.press('ControlOrMeta+Enter');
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

async function chooseFile(page: Page) {
  const chooser = page.waitForEvent('filechooser');
  await page.keyboard.press('ControlOrMeta+u');
  return chooser;
}

async function attach(page: Page, name: string, selection?: FileChooser) {
  const chooser = selection ?? (await chooseFile(page));
  const upload = page.waitForResponse((r) => r.url() === `${API_BASE}/attachments` && r.request().method() === 'POST');
  await chooser.setFiles(
    name.endsWith('.png')
      ? { name, mimeType: 'image/png', buffer: Buffer.from(WHITE_PNG_BASE64, 'base64') }
      : { name, mimeType: 'text/plain', buffer: Buffer.from(name) },
  );
  return attachmentSchema.parse(await (await upload).json()).id;
}

async function selectChart(page: Page) {
  await addFromMenu(page, '添加 Skill');
  await page
    .getByRole('listbox', { name: '选择 Skill' })
    .getByRole('option', { name: /图表与流程图/ })
    .click();
}

for (const surface of ['主页', '侧栏']) {
  test(`${surface}只清理本次受理的输入，保留后选的技能和附件`, async ({ page, request, ownConversation }, info) => {
    const home = surface === '主页';
    await createProject(request, null);
    const theme = home ? 'codex' : 'dracula';
    await patchSettings(request, { 'ui.theme': theme });
    const response = await request.post(`${API_BASE}/assistant/conversations`, {
      headers: AUTH,
      data: { title: '账务核对' },
    });
    const { id } = assistantConversationSchema.parse(await response.json());
    ownConversation(id);
    await page.setViewportSize({ width: 1024, height: 700 });
    await page.goto(`/?conversation=${id}`);
    await expect(page.getByTestId('home-messages')).toBeVisible();
    // 让用户在设置页加载完成前从侧栏选文件，返回文件时原主页已经退出。
    const navigation = home ? undefined : await holdReply(page, '**/*.js');
    if (navigation) {
      await page.keyboard.press('ControlOrMeta+,');
      await navigation.received;
      await expect(page).toHaveURL(/settings/);
      await page.keyboard.press('ControlOrMeta+j');
    }
    const input = page.getByLabel(home ? '告诉助手，或开始任务' : '发给助手的消息', { exact: true });
    const selected = page.getByRole('button', { name: '移除 图表与流程图' });
    await input.fill('核对第一份');
    const selection = await chooseFile(page);
    if (navigation) {
      navigation.release();
      await expect(page.getByRole('heading', { name: '设置', exact: true })).toBeVisible();
    }
    const first = await attach(page, '第一份.txt', selection);
    if (home) await selectChart(page);
    const url = `${API_BASE}/assistant/conversations/${id}/messages`;
    const held = await holdReply(page, url);
    const sent = page.waitForRequest((r) => r.url() === url && r.method() === 'POST');
    await queueAssistantTurn(request, [{ type: 'text', text: '已核对第一份' }]);
    const skillIds = [builtinSkillId('aw-assistant-charts')];
    let second: string;
    try {
      await input.press('Enter');
      await held.received;
      await expect(page.getByText('已核对第一份', { exact: true })).toBeVisible();
      const initial = (await sent).postDataJSON();
      expect(initial).toMatchObject({ text: '核对第一份', attachmentIds: [first] });
      expect(initial.skillIds).toEqual(home ? skillIds : undefined);
      await input.fill('再核对下一份');
      second = await attach(page, '第二份.txt');
      if (home) await selected.click();
      await selectChart(page);
      await expect(selected).toBeVisible();
      await input.press('End');
      await input.press('ArrowLeft');
    } finally {
      held.release();
    }
    await expect(page.getByRole('button', { name: '移除 第一份.txt' })).toHaveCount(0);
    await expect(input).toHaveValue('再核对下一份');
    await expect(input).toBeFocused();
    expect(await input.evaluate((el: HTMLTextAreaElement) => el.selectionStart)).toBe('再核对下一'.length);
    await expect(selected).toBeInViewport();
    await expect(page.getByRole('button', { name: '移除 第二份.txt' })).toBeInViewport();
    await page.screenshot({ path: info.outputPath(`composer-${theme}.png`), animations: 'disabled' });
    await queueAssistantTurn(request, [{ type: 'text', text: '已核对第二份' }]);
    const next = page.waitForRequest((r) => r.url() === url && r.method() === 'POST');
    await input.press('ControlOrMeta+Enter');
    expect((await next).postDataJSON()).toMatchObject({ text: '再核对下一份', attachmentIds: [second], skillIds });
    await expect(page.getByText('已核对第二份', { exact: true })).toBeVisible();
    await expect(input).toHaveValue('');
    await expect(selected).toHaveCount(0);
    await expect(page.getByRole('button', { name: '移除 第二份.txt' })).toHaveCount(0);
  });
}

test('首条消息被拒绝后可以原地修改，受理前继续输入和上传的文件跟随新会话', async ({ page, request }) => {
  const project = await createProject(request, null);
  await page.goto(`/?assistantProjectId=${project.id}`);
  const input = page.getByLabel('告诉助手，或开始任务', { exact: true });
  const long = '长'.repeat(20_001);
  await input.fill(long);
  const file = await attach(page, '附件甲.txt');
  const refused = page.waitForResponse((r) => r.url().endsWith('/messages') && r.request().method() === 'POST');
  await input.press('Enter');
  const first = await refused;
  expect(first.status()).toBe(400);
  await expect(input).toHaveValue(long);
  await expect(page.getByRole('button', { name: '移除 附件甲.txt' })).toBeVisible();
  const held = await holdReply(page, first.url());
  await queueAssistantTurn(request, [{ type: 'text', text: '收到修改后的消息' }]);
  await input.fill('改过的第一条');
  const sent = page.waitForRequest((r) => r.method() === 'POST' && r.url() === first.url());
  await input.press('Enter');
  expect((await sent).postDataJSON()).toMatchObject({ text: '改过的第一条', attachmentIds: [file] });
  await held.received;
  const upload = Promise.withResolvers<void>();
  const uploading = Promise.withResolvers<void>();
  await page.route(`${API_BASE}/attachments`, async (route) => {
    uploading.resolve();
    await upload.promise;
    await route.continue();
  });
  await input.fill('第二条正在输入');
  const attached = attach(page, '附件乙.txt');
  try {
    await uploading.promise;
    await input.press('End');
    await input.press('Shift+ArrowLeft');
    await expect(page.getByText('上传中…')).toBeVisible();
    held.release();
    await expect(page.getByTestId('home-messages')).toContainText('收到修改后的消息');
    await expect(input).toHaveValue('第二条正在输入');
    await expect(input).toBeFocused();
    expect(await input.evaluate((el: HTMLTextAreaElement) => [el.selectionStart, el.selectionEnd])).toEqual([6, 7]);
    await expect(page.getByText('上传中…')).toBeVisible();
  } finally {
    upload.resolve();
    await attached;
  }
  await expect(page.getByRole('button', { name: '查看 附件乙.txt' })).toBeVisible();
  await expect(page.getByRole('button', { name: '移除 附件甲.txt' })).toHaveCount(0);
  const next = page.waitForRequest((r) => r.method() === 'POST' && r.url() === first.url());
  await page.keyboard.press('Enter');
  expect((await next).postDataJSON()).toMatchObject({ text: '第二条正在输入', attachmentIds: [await attached] });
  await expect(input).toHaveValue('');
});

test('同一目录排队时保留下一条文件选区和草稿，已受理的失败显示在原消息', async ({ page, request, ownConversation }) => {
  const project = await createProject(request, null);
  async function open() {
    const response = await request.post(`${API_BASE}/assistant/development/conversations`, {
      headers: AUTH,
      data: { projectId: project.id, kind: 'direct', agentId: 'build' },
    });
    const { id } = assistantConversationSchema.parse(await response.json());
    ownConversation(id);
    return `${API_BASE}/assistant/conversations/${id}`;
  }
  const busy = await open();
  const queued = await open();
  for (const steps of [[{ type: 'hang' }], [{ type: 'error', name: 'APIError', message: '本轮模型中断' }]]) {
    await expect(
      await request.post(`${API_BASE}/dev/fake-opencode/scripts`, {
        headers: AUTH,
        data: { match: { directory: project.repoPath }, steps },
      }),
    ).toBeOK();
  }
  await expect(
    await request.post(`${busy}/messages`, {
      headers: AUTH,
      data: { text: '持有写入权', context: { page: 'home', params: {} } },
    }),
  ).toBeOK();
  await page.goto(`/?conversation=${queued.split('/').pop()}`);
  const input = page.getByLabel('告诉助手，或开始任务', { exact: true });
  await input.fill('说明脚本 @package.json');
  await page.getByRole('option', { name: 'package.json' }).click();
  await expect(page.getByRole('button', { name: '移除引用 package.json', exact: true })).toBeVisible();
  const held = await holdReply(page, `${queued}/messages`);
  try {
    await input.press('Enter');
    await held.received;
    const state = assistantConversationSchema.parse(await (await request.get(queued, { headers: AUTH })).json());
    expect(state.writeOwnerId).toBe(busy.split('/').pop());
    await input.fill('核对第一行 @package.json:1');
    await page.getByRole('option', { name: 'package.json' }).click();
    await expect(page.getByRole('button', { name: '移除引用 package.json:1-1' })).toBeVisible();
  } finally {
    held.release();
  }
  await expect(page.getByRole('button', { name: '移除引用 package.json', exact: true })).toHaveCount(0);
  await expect(await request.post(`${busy}/abort`, { headers: AUTH, data: {} })).toBeOK();
  await expect(page.getByTestId('home-messages')).toContainText('本轮模型中断');
  await expect(input).toHaveValue('核对第一行 ');
  await expect(page.getByRole('button', { name: '移除引用 package.json:1-1' })).toBeVisible();
});

test('创建期间移除已提交的附件不会删除首条消息需要的原件', async ({ page, request }) => {
  const project = await createProject(request, null);
  await page.goto(`/?assistantProjectId=${project.id}`);
  const input = page.getByLabel('告诉助手，或开始任务', { exact: true });
  await input.fill('核对账单');
  const id = await attach(page, '账单.txt');
  const creating = await holdReply(page, `${API_BASE}/assistant/conversations`);
  const result = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith('/messages'));
  try {
    await input.press('Enter');
    await creating.received;
    await page.getByRole('button', { name: '移除 账单.txt' }).click();
    await expect(page.getByRole('button', { name: '移除 账单.txt' })).toHaveCount(0);
  } finally {
    creating.release();
  }
  const message = await result;
  expect(message.request().postDataJSON().attachmentIds).toEqual([id]);
  expect(message.status()).toBe(200);
  await expect(page.getByTestId('home-messages').getByRole('button', { name: '查看 账单.txt' })).toBeVisible();
});

test('首发等待时开始写任务，受理后保留任务模式、焦点和新附件', async ({ page, request }) => {
  const project = await createProject(request, null);
  await page.goto(`/?projectId=${project.id}&assistantProjectId=${project.id}`);
  const input = page.getByLabel('告诉助手，或开始任务', { exact: true });
  const requirement = page.getByRole('textbox', { name: '需求', exact: true });
  await input.fill('核对账单');
  await attach(page, '旧账单.txt');
  const reply = await holdReply(page, API_BASE + '/assistant/conversations/*/messages');
  try {
    await input.press('Enter');
    await reply.received;
    await pickWorkflow(page, '修 Bug');
    await requirement.fill('修复计算错误');
    await attach(page, '新账单.txt');
    await requirement.focus();
  } finally {
    reply.release();
  }
  await expect(page.getByRole('button', { name: '移除 旧账单.txt' })).toHaveCount(0);
  await expect(requirement).toHaveValue('修复计算错误');
  await expect(requirement).toBeFocused();
  await expect(page.getByRole('button', { name: '查看 新账单.txt' })).toBeVisible();
});

test('预填任务改为问助手后，后续输入与附件能跟随首条消息', async ({ page, request }) => {
  const project = await createProject(request, null);
  await page.goto(`/?projectId=${project.id}&workflow=bugfix&requirement=核对折扣`);
  await page.getByRole('button', { name: '改为问助手' }).click();
  const input = page.getByLabel('告诉助手，或开始任务', { exact: true });
  await expect(input).toHaveValue('核对折扣');
  const reply = await holdReply(page, API_BASE + '/assistant/conversations/*/messages');
  try {
    await input.press('Enter');
    await reply.received;
    await input.fill('补充上月的折扣表');
    await attach(page, '折扣表.txt');
    await input.focus();
  } finally {
    reply.release();
  }
  await expect(page.getByTestId('home-messages')).toContainText('核对折扣');
  await expect(input).toHaveValue('补充上月的折扣表');
  await expect(input).toBeFocused();
  await expect(page.getByRole('button', { name: '查看 折扣表.txt' })).toBeVisible();
});

for (const [action, workflow, endpoint] of [
  ['保存开发任务', '修 Bug', '/tasks'],
  ['开始组合计划', '让 AI 拆解', '/initiatives'],
] as const) {
  test(`1A · 主页${action}时改为问助手，旧回执不清新附件或跳走`, async ({ page, request }, info) => {
    await page.setViewportSize({ width: 1024, height: 700 });
    await patchSettings(request, { 'ui.theme': endpoint === '/tasks' ? 'codex' : 'dracula' });
    const project = await createProject(request, null);
    await page.goto(`/?projectId=${project.id}&assistantProjectId=${project.id}`);
    await pickWorkflow(page, workflow);
    await page.getByRole('textbox', { name: '需求', exact: true }).fill('核对支付异常 T38');
    const before = [await attach(page, '支付清单.txt')];
    if (endpoint === '/initiatives') before.push(await attach(page, '支付截图.png'));
    const reply = await holdReply(page, API_BASE + endpoint);
    const created = page.waitForResponse((r) => r.request().method() === 'POST' && r.url() === API_BASE + endpoint);
    const input = page.getByLabel('告诉助手，或开始任务', { exact: true });
    let after: string;
    try {
      await page.getByRole('button', { name: endpoint === '/tasks' ? '保存草稿' : /^开始/, exact: true }).click();
      await reply.received;
      await page.getByRole('button', { name: '改为问助手' }).click();
      await input.fill('还要核对退款吗？');
      after = await attach(page, '仅供问答.txt');
      await input.focus();
      await expect(page.getByRole('button', { name: '发送', exact: true })).toBeDisabled();
      const cards = page.getByRole('list', { name: '附加的资料' }).getByRole('listitem');
      await expect(cards.filter({ hasText: '支付清单.txt' })).toContainText('正在提交资料…');
      await expect(cards.filter({ hasText: '仅供问答.txt' })).not.toContainText('正在提交资料…');
      if (endpoint === '/initiatives')
        await expect(page.getByRole('button', { name: '查看 支付截图.png' })).toHaveAttribute('aria-busy', 'true');
      await page.screenshot({ path: info.outputPath(`pending${endpoint.slice(1)}.png`), animations: 'disabled' });
    } finally {
      reply.release();
    }
    const saved = await created;
    expect(saved.ok()).toBeTruthy();
    const detail = endpoint === '/tasks' ? taskDetailSchema : initiativeDetailSchema;
    const { id } = detail.parse(await saved.json());
    const actual = await request.get(`${API_BASE}${endpoint}/${id}`, { headers: AUTH });
    expect(detail.parse(await actual.json()).attachments.map((a) => a.id)).toEqual(before);
    expect(saved.request().postDataJSON()).toMatchObject({ requirement: '核对支付异常 T38', attachmentIds: before });
    await expect(page.getByRole('button', { name: '移除 支付清单.txt' })).toHaveCount(0);
    await expect(input).toHaveValue('还要核对退款吗？');
    await expect(input).toBeFocused();
    await expect(page.getByRole('button', { name: '查看 仅供问答.txt' })).toBeVisible();
    await queueAssistantTurn(request, [{ type: 'text', text: '再核对一笔。' }]);
    const sent = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith('/messages'));
    await input.press('Enter');
    expect((await sent).request().postDataJSON()).toMatchObject({ text: '还要核对退款吗？', attachmentIds: [after] });
    await expect(page.getByTestId('home-messages')).toContainText('再核对一笔。');
  });
}

for (const timing of ['请求在途', '提交后立即']) {
  test(`1A · ${timing}移除已交附件不删除原件，回执不打断新需求`, async ({ page, request }) => {
    const project = await createProject(request, null);
    await page.goto(`/?projectId=${project.id}`);
    await pickWorkflow(page, '修 Bug');
    const requirement = page.getByRole('textbox', { name: '需求', exact: true });
    await requirement.fill('修正付款金额 K41');
    const before = await attach(page, '原始订单.txt');
    const requested = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const url = `${API_BASE}/tasks`;
    await page.route(url, async (route) => {
      if (route.request().method() === 'POST') {
        requested.resolve();
        await release.promise;
      }
      await route.continue();
    });
    const removed: string[] = [];
    page.on('request', (r) => {
      if (r.method() === 'DELETE' && r.url().endsWith(before)) removed.push(r.url());
    });
    const saved = page.waitForResponse((r) => r.url() === url && r.request().method() === 'POST');
    const save = page.getByRole('button', { name: '保存草稿', exact: true });
    try {
      const remove = page.getByRole('button', { name: '移除 原始订单.txt' });
      if (timing === '提交后立即') {
        // 两次操作之间不给等待状态绘制的机会。
        await expect(save).toBeEnabled();
        await save.evaluate(
          (button, remove) => {
            if (!(button instanceof HTMLButtonElement) || !(remove instanceof HTMLButtonElement))
              throw new Error('Missing button');
            button.click();
            remove.click();
          },
          await remove.elementHandle(),
        );
        await requested.promise;
      } else {
        await save.click();
        await requested.promise;
        await remove.click();
      }
      await requirement.fill('再看优惠券 K42');
      await attach(page, '优惠券.txt');
      await requirement.focus();
    } finally {
      release.resolve();
    }
    const task = await saved;
    expect(removed).toEqual([]);
    expect(task.ok()).toBeTruthy();
    expect(taskDetailSchema.parse(await task.json()).attachments.map((a) => a.id)).toEqual([before]);
    expect(task.request().postDataJSON()).toMatchObject({ requirement: '修正付款金额 K41', attachmentIds: [before] });
    await expect(save).toBeEnabled();
    await expect(requirement).toHaveValue('再看优惠券 K42');
    await expect(requirement).toBeFocused();
    await expect(page.getByRole('button', { name: '查看 优惠券.txt' })).toBeVisible();
  });
}

for (const [workflow, endpoint] of [
  ['修 Bug', '/tasks'],
  ['让 AI 拆解', '/initiatives'],
] as const) {
  test(`1A · ${workflow} 的回执在离开主页后到达，返回不再夹带已受理的附件`, async ({ page, request }) => {
    const project = await createProject(request, null);
    await page.goto(`/?projectId=${project.id}&assistantProjectId=${project.id}`);
    await pickWorkflow(page, workflow);
    await page.getByRole('textbox', { name: '需求', exact: true }).fill('确认已退款订单 F61');
    const file = await attach(page, '退款订单.txt');
    const url = API_BASE + endpoint;
    const reply = await holdReply(page, url);
    const response = page.waitForResponse((r) => r.url() === url && r.request().method() === 'POST');
    const input = page.getByLabel('告诉助手，或开始任务', { exact: true });
    try {
      await page.getByRole('button', { name: endpoint === '/tasks' ? '保存草稿' : /^开始/, exact: true }).click();
      await reply.received;
      await page.getByRole('button', { name: '改为问助手' }).click();
      await input.fill('改问下一笔 F62');
      await attach(page, '下一笔.txt');
      await page.getByRole('link', { name: /^今日工作台/ }).click();
      await expect(input).toHaveCount(0);
    } finally {
      reply.release();
    }
    const result = await response;
    expect(result.ok()).toBeTruthy();
    expect(result.request().postDataJSON().attachmentIds).toEqual([file]);
    await page.goBack();
    await expect(input).toHaveValue('改问下一笔 F62');
    await expect(page.getByRole('button', { name: '查看 下一笔.txt' })).toBeVisible();
    await expect(page.getByRole('button', { name: '查看 退款订单.txt' })).toHaveCount(0);
  });
}

test('1A · 开发任务等待时只改验收条件也留在原处', async ({ page, request }) => {
  const project = await createProject(request, null);
  await page.goto(`/?projectId=${project.id}`);
  await pickWorkflow(page, '修 Bug');
  await page.getByRole('textbox', { name: '需求', exact: true }).fill('核对验收项 G45');
  await attach(page, '初始验收记录.txt');
  const reply = await holdReply(page, `${API_BASE}/tasks`);
  const criterion = page.getByLabel('要求 1');
  try {
    await page.getByRole('button', { name: '保存草稿', exact: true }).click();
    await reply.received;
    await page.getByRole('button', { name: '验收要求' }).click();
    await criterion.fill('支付失败不扣款');
  } finally {
    reply.release();
  }
  await expect(page.getByRole('button', { name: '查看 初始验收记录.txt' })).toHaveCount(0);
  await expect(criterion).toHaveValue('支付失败不扣款');
  await expect(criterion).toBeFocused();
});

for (const action of ['加入需求', '移除附件']) {
  test(`1A · 转交任务等待时点击${action}，只提交原始材料并保留表单`, async ({ page, request }) => {
    const project = await createProject(request, null);
    await queueAssistantTurn(request, [{ type: 'text', text: '按退款单号再核对一次。' }]);
    await page.goto(`/?assistantProjectId=${project.id}`);
    const input = page.getByLabel('告诉助手，或开始任务', { exact: true });
    await input.fill('修复重复扣款 T87');
    const attachment = await attach(page, '扣款单.txt');
    await input.press('Enter');
    await expect(page.getByTestId('home-messages')).toContainText('按退款单号再核对一次。');
    await page.getByRole('region', { name: '对话工具' }).getByRole('button', { name: /^协作/ }).click();
    await page.getByRole('button', { name: '更多协作操作' }).click();
    await page.getByRole('button', { name: '转为任务', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '转为任务' });
    const requirement = dialog.getByLabel('需求', { exact: true });
    const remove = dialog.getByRole('button', { name: '移除附件 扣款单.txt' });
    const save = dialog.getByRole('button', { name: '保存草稿' });
    await expect(requirement).toHaveValue('修复重复扣款 T87');
    await expect(remove).toBeVisible();
    const url = `${API_BASE}/assistant/task-transfers`;
    const reply = await holdReply(page, url);
    const response = page.waitForResponse((r) => r.url() === url && r.request().method() === 'POST');
    try {
      await save.click();
      await reply.received;
      if (action === '加入需求') {
        await dialog.getByText('从讨论中添加').click();
        await dialog.getByRole('button', { name: action }).last().click();
        await expect(requirement).toHaveValue(/按退款单号再核对一次/);
      } else {
        await remove.click();
        await expect(remove).toHaveCount(0);
      }
    } finally {
      reply.release();
    }
    const result = await response;
    expect(result.status()).toBe(201);
    expect(result.request().postDataJSON().task).toMatchObject({
      requirement: '修复重复扣款 T87',
      attachmentIds: [attachment],
    });
    await expect(save).toBeEnabled();
    if (action === '加入需求') await expect(requirement).toHaveValue(/按退款单号再核对一次/);
    else await expect(remove).toHaveCount(0);
    await dialog.getByRole('button', { name: '取消', exact: true }).click();
  });
}
