import { writeFileSync } from 'node:fs';
import { getTaskOp, ThemeId } from '@aw/shared';
import { expect, type Locator } from '@playwright/test';
import { test } from './assistant-fixtures.ts';
import { openBeside } from './collaboration-samples.ts';
import { API_BASE, AUTH } from './env.ts';
import {
  box,
  createProject,
  deferredAppTool,
  patchSettings,
  queueAssistantTurn,
  queueTurn,
  TASK_RUN_TIMEOUT_MS,
} from './helpers.ts';

test('5A · 已批准的工作从协作打开，窄窗处理长问题，搜索和历史引用直达步骤并返回讨论', async ({
  page,
  request,
}, info) => {
  const project = await createProject(request, null);
  const setting = await request.get(`${API_BASE}/settings`, { headers: AUTH });
  await expect(setting).toBeOK();
  const saved = await setting.json();
  const flows = await request.get(`${API_BASE}/workflows`, { headers: AUTH });
  await expect(flows).toBeOK();
  const { items }: { items: { key: string; id: string }[] } = await flows.json();
  const workflow = items.find((w) => w.key === 'bugfix');
  if (!workflow) throw new Error('Missing bugfix workflow');
  await expect(
    await request.patch(`${API_BASE}/projects/${project.id}`, {
      headers: AUTH,
      data: { name: '订单服务' },
    }),
  ).toBeOK();
  const requirement = '核对重复退款通知的入账金额以及跨日回调中尚未核销的订单';
  const question = '一笔订单分两次退款时，需要分别保留两份入账记录吗？';
  const note = '也请检查银行对账单。';
  const entry = page.getByRole('region', { name: '对话工具' }).getByRole('button', { name: '协作 1', exact: true });
  const work = page.getByRole('complementary', { name: '协作', exact: true });
  const task = page.getByRole('complementary', { name: '任务详情', exact: true });
  const input = page.getByRole('textbox', { name: '告诉助手，或开始任务', exact: true });
  const inside = async (control: Locator, width: number) => {
    await expect(control).toBeInViewport({ ratio: 1 });
    const bounds = await box(control);
    expect(bounds.left).toBeGreaterThanOrEqual(0);
    expect(bounds.top).toBeGreaterThanOrEqual(0);
    expect(bounds.right).toBeLessThanOrEqual(width);
    expect(bounds.bottom).toBeLessThanOrEqual(700);
    return bounds;
  };
  const shot = (name: string) =>
    page.screenshot({ path: info.outputPath(`${name}.png`), animations: 'disabled', scale: 'css' });
  try {
    await patchSettings(request, { 'assistant.alwaysAllow': ['tasks.create'], 'ai.askOnUncertainty': true });
    await queueTurn(request, project, { title: '定位根因' }, [
      {
        type: 'callTool',
        name: 'ask_user',
        args: { question, blocking: true, options: ['分别保留', '按订单合并'] },
      },
    ]);
    await queueAssistantTurn(request, [
      deferredAppTool('tasks_create', { projectId: project.id, workflowId: workflow.id, requirement }),
      { type: 'text', text: '任务已开始。我会对照两次回调的流水号，检查入账记录。' },
    ]);
    await page.setViewportSize({ width: 1440, height: 700 });
    await page.goto(`/?projectId=${project.id}`);
    await input.fill('帮我修复重复入账的问题，保留跨日退款的记录。');
    await input.press('Enter');
    const stream = page.getByTestId('home-messages');
    await expect(stream).toContainText(question, { timeout: TASK_RUN_TIMEOUT_MS });
    await expect(stream.getByTestId('confirmation-card')).toHaveCount(0);
    const notice = page.getByRole('region', { name: '有件事需要你处理' });
    await expect(notice).toContainText(question);
    await input.click();
    await input.fill(note);
    const nav = page.getByRole('navigation', { name: 'Agent Workflow' });
    for (const [width, theme] of [
      [1024, ThemeId.Default],
      [1440, ThemeId.Codex],
    ] as const) {
      await page.setViewportSize({ width, height: 700 });
      await patchSettings(request, { 'ui.theme': theme });
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      const reminder = await inside(notice, width);
      await inside(notice.getByRole('button', { name: '知道了', exact: true }), width);
      await inside(input, width);
      const add = page.getByRole('button', { name: '添加资料与上下文', exact: true });
      await inside(add, width);
      await expect(input).toBeFocused();
      await shot(`notice-${theme}`);
      expect((await box(page.getByRole('main'))).bottom).toBeLessThanOrEqual(reminder.top);
      if (width === 1440) expect((await box(nav)).bottom).toBeLessThanOrEqual(reminder.top);
      await add.click();
      await expect(page.getByRole('menuitem', { name: '发起协作' })).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(add).toBeFocused();
      await input.click();
    }
    await nav.getByRole('link', { name: /^今日工作台/ }).click();
    await expect(page).toHaveURL(/\/workbench/);
    await expect(notice).toContainText(question);
    expect((await box(page.getByRole('main'))).bottom).toBeLessThanOrEqual((await box(notice)).top);
    await nav.getByRole('button', { name: '后退', exact: true }).click();
    await expect(stream).toContainText(question);
    await expect(input).toHaveValue(note);
    await notice.getByRole('button', { name: '知道了', exact: true }).click();
    await expect(notice).toBeHidden();
    await expect(input).toHaveValue(note);
    await entry.click();
    const row = work.getByRole('button', { name: /核对重复退款通知/ });
    await expect(work).toContainText('需要你处理');
    for (const theme of [ThemeId.Codex, ThemeId.Default]) {
      await patchSettings(request, { 'ui.theme': theme });
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      await inside(row, 1440);
      await shot(`collaboration-${theme}`);
    }
    await openBeside(work.getByTestId('work-row').filter({ hasText: requirement }));
    const full = task.getByRole('link', { name: '打开完整任务' });
    const source = task.getByRole('link', { name: '返回原讨论' });
    const answer = task.getByRole('button', { name: '分别保留' });
    await expect(task).toContainText(question);
    for (const width of [1440, 1280, 1024]) {
      await page.setViewportSize({ width, height: 700 });
      const first = await inside(full, width);
      const second = await inside(source, width);
      const option = await inside(answer, width);
      expect(first.bottom).toBeLessThanOrEqual(option.top);
      expect(second.bottom).toBeLessThanOrEqual(option.top);
      const controls: Record<string, Awaited<ReturnType<typeof box>>> = { full: first, source: second, answer: option };
      if (width > 1024) {
        const divider = await box(page.getByRole('slider', { name: '调整右栏宽度' }));
        const draft = await inside(input, width);
        expect(draft.right).toBeLessThanOrEqual(divider.right);
        expect(first.left).toBeGreaterThanOrEqual(divider.left);
        controls.divider = divider;
        controls.draft = draft;
      }
      await page.getByRole('button', { name: '全部标签', exact: true }).click();
      controls.menu = await inside(page.getByRole('menuitem', { name: /核对重复退款通知/ }), width);
      writeFileSync(info.outputPath(`bounds-${width}.json`), JSON.stringify(controls));
      await page.keyboard.press('Escape');
      await shot(`task-${width}`);
    }
    const path = await full.getAttribute('href');
    if (!path) throw new Error('Missing task location');
    const taskPath = new URL(path, page.url()).pathname;
    const actual = getTaskOp.output.parse(await (await request.get(API_BASE + taskPath, { headers: AUTH })).json());
    const selected = actual.nodes.find((n) => n.title === '定位根因');
    if (!selected) throw new Error('Missing investigation node');
    await source.click();
    await expect(stream.getByTestId('assistant-user-message')).toBeInViewport();
    await expect(input).toHaveValue(note);
    await inside(input, 1024);
    await page.keyboard.press('ControlOrMeta+k');
    const palette = page.getByRole('dialog', { name: '命令面板' });
    await palette.getByRole('combobox').fill(selected.title);
    const hit = palette.getByRole('option', { name: /定位根因/ }).filter({ hasText: actual.key });
    await expect(hit).toBeVisible();
    await hit.click();
    const nodePath = taskPath + '/nodes/' + selected.id;
    await expect(page).toHaveURL(nodePath);
    await expect(page.getByRole('heading', { name: selected.title, exact: true })).toBeVisible();
    await page.setViewportSize({ width: 1440, height: 820 });
    await page.getByRole('button', { name: '问主助手', exact: true }).click();
    const sidebar = page.getByRole('complementary', { name: '应用助手' });
    const message = sidebar.getByLabel('发给助手的消息');
    await expect(message).toHaveValue(note);
    await message.fill('核对这个步骤');
    await queueAssistantTurn(request, [{ type: 'text', text: '请补充入账金额。' }]);
    await message.press('Enter');
    await expect(sidebar).toContainText('请补充入账金额。');
    await sidebar.getByRole('button', { name: '收起助手' }).click();
    await page.getByRole('link', { name: '返回原讨论' }).click();
    const refs = stream.getByTestId('work-links');
    await expect(refs).toBeVisible();
    await openBeside(refs);
    await expect(page.getByRole('dialog', { name: selected.title })).toBeVisible();
    await page.keyboard.press('Escape');
    await refs.getByRole('button', { name: new RegExp(actual.key) }).click();
    await expect(page).toHaveURL(nodePath);
    await page.goto(`${nodePath}-removed`);
    await expect(page.getByRole('alert')).toContainText('找不到这个任务步骤');
    await page.getByRole('link', { name: '返回原讨论' }).click();
    await expect(stream.getByText('帮我修复重复入账的问题，保留跨日退款的记录。')).toBeInViewport();
  } finally {
    await patchSettings(request, {
      'ui.theme': saved['ui.theme'],
      'assistant.alwaysAllow': saved['assistant.alwaysAllow'],
      'ai.askOnUncertainty': saved['ai.askOnUncertainty'],
    });
    const result = await request.get(`${API_BASE}/tasks?projectId=${project.id}`, { headers: AUTH });
    await expect(result).toBeOK();
    for (const task of (await result.json()).items)
      await expect(await request.post(`${API_BASE}/tasks/${task.id}/cancel`, { headers: AUTH, data: {} })).toBeOK();
  }
});
