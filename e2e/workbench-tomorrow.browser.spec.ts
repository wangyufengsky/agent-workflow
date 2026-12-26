import {
  assistantConversationSchema,
  ThemeId,
  type WorkbenchReportDTO,
  WorkbenchReportKind,
  WorkbenchReportStatus,
  WorkbenchTodoStatus,
  workbenchReportSchema,
  workbenchTodoSchema,
} from '@aw/shared';
import { type APIRequestContext, expect, type Page } from '@playwright/test';
import { test } from './assistant-fixtures.ts';
import { API_BASE, AUTH } from './env.ts';
import { box, createProject, MIN_WINDOW, patchSettings } from './helpers.ts';

const base = `${API_BASE}/workbench`;
const reportUrl = (id: string) => `${base}/reports/${id}`;
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const plan = (page: Page) => page.getByRole('region', { name: '明日计划' });
const option = (page: Page, name: string | RegExp) => plan(page).getByRole('checkbox', { name });
const arrange = (page: Page) => button(page, '安排到明天');

async function post(request: APIRequestContext, url: string, data: Record<string, unknown>) {
  const response = await request.post(url, { headers: AUTH, data });
  await expect(response).toBeOK();
  return response.json();
}

async function draft(
  request: APIRequestContext,
  date: string,
  tomorrowSuggestions: WorkbenchReportDTO['tomorrowSuggestions'],
) {
  return workbenchReportSchema.parse(
    await post(request, `${base}/reports/draft`, {
      kind: WorkbenchReportKind.Daily,
      periodStart: date,
      periodEnd: date,
      title: '退款日报',
      content: '退款接口仍在联调，尚未上线。',
      tomorrowSuggestions,
    }),
  );
}

async function read(request: APIRequestContext, id: string) {
  return workbenchReportSchema.parse(await (await request.get(reportUrl(id), { headers: AUTH })).json());
}

async function saveTodo(request: APIRequestContext, data: Record<string, unknown>) {
  return workbenchTodoSchema.parse(await post(request, `${base}/todos/upsert`, data));
}

async function todos(request: APIRequestContext, date: string) {
  const result = await request.get(`${base}/todos`, { headers: AUTH, params: { date } });
  return workbenchTodoSchema.array().parse((await result.json()).items);
}

async function clean(request: APIRequestContext, id: string, ...dates: string[]) {
  await expect(await request.delete(reportUrl(id), { headers: AUTH })).toBeOK();
  for (const date of dates)
    for (const item of await todos(request, date)) {
      await expect(await request.delete(`${base}/todos/${item.id}`, { headers: AUTH })).toBeOK();
    }
}

async function open(page: Page, request: APIRequestContext, date: string, theme: ThemeId = ThemeId.Codex) {
  await patchSettings(request, { 'ui.theme': theme });
  await page.setViewportSize(MIN_WINDOW);
  await page.clock.setFixedTime(new Date(`${date}T12:00:00`));
  await page.goto('/workbench');
  await expect(page.getByRole('region', { name: '退款日报' })).toBeVisible();
}

// 等到浏览器发起实际写入，再改变服务器上的数据，控制事务先后顺序。
async function holdWrite(page: Page, url: string, method = 'POST') {
  const sent = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route(url, async (route) => {
    if (route.request().method() === method) {
      sent.resolve();
      await release.promise;
    }
    await route.continue();
  });
  const response = page.waitForResponse((r) => r.url() === url && r.request().method() === method);
  return { sent: sent.promise, release: release.resolve, response };
}

test('08 · 复制和查看日报不建项，两个项目同名只顺延所选原 ID，新建议回填后不再创建', async ({
  page,
  request,
  ownConversation,
}, info) => {
  const date = '2034-01-31',
    next = '2034-02-01';
  const a = await createProject(request, null),
    b = await createProject(request, null);
  const chat = assistantConversationSchema.parse(
    await post(request, `${API_BASE}/assistant/conversations`, { projectId: a.id, title: '退款联调' }),
  );
  ownConversation(chat.id);
  const title = '核对流水';
  const original = await saveTodo(request, {
    date,
    title,
    projectId: a.id,
    note: '核实 3 笔差额',
    linkedConversationId: chat.id,
  });
  const other = await saveTodo(request, { date, title, projectId: b.id });
  const report = await draft(request, date, [
    { text: title, todoId: other.id },
    { text: title, todoId: original.id },
    { text: '准备回归' },
    { text: '补充用例' },
  ]);
  const writes: string[] = [];
  const lookups: string[] = [];
  page.on('request', (r) => {
    const url = new URL(r.url());
    if (r.method() === 'POST' && r.url().startsWith(base)) writes.push(url.pathname);
    if (url.pathname.endsWith('/todos') && url.searchParams.has('ids')) lookups.push(url.searchParams.get('ids') ?? '');
  });
  try {
    await open(page, request, date);
    await expect(plan(page)).toContainText(next);
    await expect(option(page, a.name)).toBeEnabled();
    expect(lookups).toHaveLength(1);
    expect(lookups[0]?.split(',').sort()).toEqual([original.id, other.id].sort());
    await expect(arrange(page)).toBeDisabled();
    await button(page, '复制发群').click();
    await button(page, '查看报告').click();
    await expect(button(page, '编辑')).toBeVisible();
    expect(await todos(request, next)).toEqual([]);
    expect(writes).toEqual([]);
    await button(page, '今日').click();
    await option(page, a.name).focus();
    await page.keyboard.press('Space');
    await expect(option(page, a.name)).toBeChecked();
    await expect(option(page, b.name)).not.toBeChecked();
    await page.keyboard.press('Tab');
    await expect(option(page, '准备回归')).toBeFocused();
    await page.keyboard.press('Space');
    expect((await box(arrange(page))).right).toBeLessThanOrEqual((await box(plan(page))).right);
    await page.screenshot({ path: info.outputPath('tomorrow-light.png'), animations: 'disabled' });
    const url = `${reportUrl(report.id)}/arrange`;
    const held = await holdWrite(page, url);
    try {
      await arrange(page).press('Enter');
      await held.sent;
      await expect(arrange(page)).toBeDisabled();
      expect(writes).toEqual([new URL(url).pathname]);
    } finally {
      held.release();
    }
    const response = await held.response;
    expect(response.status()).toBe(200);
    expect(response.request().postDataJSON()).toMatchObject({ updatedAt: report.updatedAt, positions: [1, 2] });
    const saved = await read(request, report.id);
    expect(saved.content).toBe(report.content);
    const moved = await todos(request, next);
    expect(moved).toHaveLength(2);
    expect(moved).toContainEqual(
      expect.objectContaining({ id: original.id, linkedConversationId: chat.id, projectId: a.id, note: original.note }),
    );
    const added = moved.find((t) => t.title === '准备回归');
    expect(added?.id).toBeTruthy();
    expect(saved.tomorrowSuggestions[2]?.todoId).toBe(added?.id);
    expect(await todos(request, date)).toEqual([other]);
    await page.reload();
    await button(page, '查看报告').click();
    await expect(option(page, /准备回归.*已安排/)).toBeDisabled();
    await expect(option(page, a.name)).toBeDisabled();
    await expect(option(page, b.name)).toBeEnabled();
    await expect(arrange(page)).toBeDisabled();
    expect(await todos(request, next)).toEqual(moved);

    await option(page, b.name).check();
    const reordered = [...saved.tomorrowSuggestions].reverse();
    const text = JSON.stringify({
      title: report.title,
      content: '复核退款差额，仍在联调。',
      evidenceKeys: [`todo:${other.id}`],
      tomorrowSuggestions: reordered,
    });
    await expect(
      await request.post(`${API_BASE}/dev/fake-opencode/scripts`, {
        headers: AUTH,
        data: { match: { title: 'Workbench report draft' }, steps: [{ type: 'text', text }] },
      }),
    ).toBeOK();
    await button(page, '报告操作').click();
    await page.getByRole('menuitem', { name: '按当前模板重排' }).click();
    const generated = page.waitForResponse(`${base}/reports/generate`);
    await button(page, '重新整理').click();
    expect((await generated).status()).toBe(200);
    expect((await read(request, report.id)).tomorrowSuggestions).toEqual(reordered);
    await expect(plan(page)).toContainText('日报已更新');
    await expect(option(page, '补充用例')).not.toBeChecked();
    await expect(arrange(page)).toBeDisabled();
    await expect(option(page, /准备回归.*已安排/)).toBeDisabled();
    await page.clock.setFixedTime(new Date(`${next}T12:00:00`));
    await page.reload();
    const carried = page.waitForResponse(`${base}/todos/carry-over`);
    await button(page, '顺延到今天').click();
    const result = await carried;
    expect(result.status()).toBe(200);
    expect(result.request().postDataJSON()).toMatchObject({ ids: [other.id], targetDate: next });
    expect((await todos(request, next)).map((t) => t.id).sort()).toEqual([original.id, other.id, added?.id].sort());
  } finally {
    await clean(request, report.id, date, next);
  }
});

test('08 · 等待当前正文保存后安排，定稿时不建项，已定稿日报也能单独安排', async ({ page, request }, info) => {
  const date = '2034-02-03',
    next = '2034-02-04';
  await createProject(request, null);
  const report = await draft(request, date, [{ text: '核实风险' }, { text: '检查回执' }]);
  const url = reportUrl(report.id);
  try {
    await open(page, request, date, ThemeId.Dracula);
    await button(page, '查看报告').click();
    await button(page, '编辑').click();
    const held = await holdWrite(page, url, 'PATCH');
    const arranged = page.waitForResponse(`${url}/arrange`);
    const body = '联调中，尚未上线，不要发群。';
    const writes: string[] = [];
    page.on('request', (r) => {
      if (r.url() === `${url}/arrange`) writes.push(r.url());
    });
    try {
      await page.getByRole('textbox', { name: '报告正文' }).fill(body);
      await option(page, '核实风险').check();
      await held.sent;
      await arrange(page).click();
      await expect(arrange(page)).toBeDisabled();
      expect(writes).toEqual([]);
    } finally {
      held.release();
    }
    const saved = workbenchReportSchema.parse(await (await held.response).json());
    const response = await arranged;
    expect(response.request().postDataJSON()).toMatchObject({ updatedAt: saved.updatedAt, positions: [0] });
    expect(response.status()).toBe(200);
    await expect(option(page, /核实风险.*已安排/)).toBeDisabled();
    await button(page, '报告操作').click();
    await page.getByRole('menuitem', { name: '标记定稿', exact: true }).click();
    await expect(button(page, '编辑')).toHaveCount(0);
    expect(await todos(request, next)).toHaveLength(1);
    await option(page, '检查回执').check();
    await page.screenshot({ path: info.outputPath('tomorrow-final-dark.png'), animations: 'disabled' });
    await arrange(page).click();
    await expect(option(page, /检查回执.*已安排/)).toBeDisabled();
    const final = await read(request, report.id);
    expect(final).toMatchObject({
      content: body,
      status: WorkbenchReportStatus.Finalized,
      evidenceAt: saved.evidenceAt,
    });
    expect(await todos(request, next)).toHaveLength(2);
    await button(page, '今日').click();
    await expect(option(page, /检查回执.*已安排/)).toBeDisabled();
    await expect(button(page, '查看报告')).toBeVisible();
  } finally {
    await clean(request, report.id, date, next);
  }
});

test('08 · 等待保存时改看另一份再返回，先前的勾选不会替新页面安排待办', async ({ page, request }) => {
  const date = '2034-02-13';
  const next = '2034-02-14';
  await createProject(request, null);
  const a = await draft(request, date, [{ text: '核实原清单' }, { text: '检查新回执' }]);
  const b = await draft(request, '2034-02-12', [{ text: '另一份清单' }]);
  const url = reportUrl(a.id);
  const writes: number[][] = [];
  page.on('request', (r) => {
    if (r.url() === `${url}/arrange`) writes.push(r.postDataJSON().positions);
  });
  try {
    await open(page, request, date);
    await button(page, '查看报告').click();
    await button(page, '编辑').click();
    const held = await holdWrite(page, url, 'PATCH');
    try {
      await page.getByRole('textbox', { name: '报告正文' }).fill('保留本次修订');
      await option(page, '核实原清单').check();
      await held.sent;
      await arrange(page).click();
      await expect(option(page, '核实原清单')).toBeDisabled();
      await page.getByRole('button', { name: /退款日报.*2034-02-12/ }).click();
      await expect(option(page, '另一份清单')).toBeVisible();
      await page.getByRole('button', { name: /退款日报.*2034-02-13/ }).click();
      await expect(option(page, '核实原清单')).not.toBeChecked();
      await expect(page.getByText('保存中…', { exact: true })).toBeVisible();
    } finally {
      held.release();
    }
    expect((await held.response).status()).toBe(200);
    await expect(page.getByText('保存中…', { exact: true })).toHaveCount(0);
    await expect(page.getByText('保留本次修订', { exact: true })).toBeVisible();
    expect(writes).toEqual([]);
    expect(await todos(request, next)).toEqual([]);
    await option(page, '检查新回执').check();
    await arrange(page).click();
    await expect(option(page, /检查新回执.*已安排/)).toBeDisabled();
    expect(writes).toEqual([[1]]);
    expect((await todos(request, next)).map((item) => item.title)).toEqual(['检查新回执']);
  } finally {
    await clean(request, a.id, next);
    await clean(request, b.id);
  }
});

test('4A · 报告重排抢先写入，冲突后展示新稿，不把旧选择套给同一位置的新建议', async ({ page, request }) => {
  const date = '2034-02-07',
    next = '2034-02-08';
  await createProject(request, null);
  const report = await draft(request, date, [{ text: '原定核对流水' }]);
  const url = reportUrl(report.id);
  try {
    await open(page, request, date);
    await option(page, '原定核对流水').check();
    const revised = await request.patch(url, {
      headers: AUTH,
      data: {
        updatedAt: report.updatedAt,
        tomorrowSuggestions: [{ text: '先核对差额' }],
      },
    });
    await expect(revised).toBeOK();
    const current = workbenchReportSchema.parse(await revised.json());
    await expect(option(page, '先核对差额')).not.toBeChecked();
    await expect(arrange(page)).toBeDisabled();
    await option(page, '先核对差额').check();
    const held = await holdWrite(page, `${url}/arrange`);
    // 活动刷新可能耗时。即使日视图尚未返回，也应看到冲突回执中的新稿。
    const refresh = Promise.withResolvers<void>();
    await page.route(`${base}/day?date=${date}`, async (route) => {
      await refresh.promise;
      await route.continue();
    });
    try {
      await arrange(page).click();
      await held.sent;
      const update = await request.patch(url, {
        headers: AUTH,
        data: { updatedAt: current.updatedAt, tomorrowSuggestions: [{ text: '改为对账' }] },
      });
      await expect(update).toBeOK();
      held.release();
      expect((await held.response).status()).toBe(409);
      await expect(plan(page).getByRole('alert')).toContainText(/日报已更新.*重新勾选/);
      await expect(option(page, '改为对账')).not.toBeChecked();
      await expect(arrange(page)).toBeDisabled();
      expect(await todos(request, next)).toEqual([]);
    } finally {
      held.release();
      refresh.resolve();
    }
    await option(page, '改为对账').check();
    await arrange(page).click();
    await expect(option(page, /改为对账.*已安排/)).toBeDisabled();
    await expect(plan(page).getByRole('alert')).toHaveCount(0);
    expect((await todos(request, next)).map((t) => t.title)).toEqual(['改为对账']);
  } finally {
    await clean(request, report.id, date, next);
  }
});

test('4A · 展示原待办的真实状态，提交时原事项被删，整批无部分写入', async ({ page, request }, info) => {
  const date = '2034-02-12',
    next = '2034-02-13',
    later = '2034-02-16';
  await createProject(request, null);
  const items = [];
  for (const title of ['核对原始回执', '完成核查', '跟进联调', '补测退款'])
    items.push(await saveTodo(request, { date, title }));
  const report = await draft(request, date, [
    { text: '新建回归记录' },
    ...items.map((t) => ({ text: t.title, todoId: t.id })),
  ]);
  try {
    await saveTodo(request, { id: items[1]?.id, status: WorkbenchTodoStatus.Done });
    await saveTodo(request, { id: items[2]?.id, date: next });
    await saveTodo(request, { id: items[3]?.id, date: later });
    await open(page, request, date);
    await expect(option(page, /完成核查.*已完成/)).toBeDisabled();
    await expect(option(page, /跟进联调.*已安排/)).toBeDisabled();
    await expect(option(page, /补测退款.*2034-02-16/)).toBeDisabled();
    await option(page, '新建回归记录').check();
    await option(page, '核对原始回执').check();
    const held = await holdWrite(page, `${reportUrl(report.id)}/arrange`);
    try {
      await arrange(page).click();
      await held.sent;
      await expect(await request.delete(`${base}/todos/${items[0]?.id}`, { headers: AUTH })).toBeOK();
    } finally {
      held.release();
    }
    expect((await held.response).status()).toBe(404);
    await expect(plan(page).getByRole('alert')).toContainText(/已删除/);
    await expect(option(page, /核对原始回执.*已删除/)).toBeDisabled();
    await page.screenshot({ path: info.outputPath('tomorrow-deleted.png'), animations: 'disabled' });
    expect((await todos(request, next)).map((t) => t.id)).toEqual([items[2]?.id]);
    expect((await read(request, report.id)).tomorrowSuggestions[0]).toEqual({ text: '新建回归记录' });
  } finally {
    await clean(request, report.id, date, next, later);
  }
});

test('08 · 安排等待正文时，失败应立即显示，不等全日活动刷新，不建待办', async ({ page, request }) => {
  const date = '2034-02-20';
  const next = '2034-02-21';
  await createProject(request, null);
  const report = await draft(request, date, [{ text: '核对备注 X71' }]);
  const url = reportUrl(report.id);
  const refresh = Promise.withResolvers<void>();
  const writes: string[] = [];
  try {
    await open(page, request, date);
    await button(page, '查看报告').click();
    await button(page, '编辑').click();
    const patch = await holdWrite(page, url, 'PATCH');
    const body = page.getByRole('textbox', { name: '报告正文' });
    const content = '甲'.repeat(100_001);
    page.on('request', (r) => {
      if (r.url() === `${url}/arrange`) writes.push(r.url());
    });
    try {
      await body.fill(content);
      await option(page, '核对备注 X71').check();
      await patch.sent;
      await arrange(page).click();
      await expect(arrange(page)).toBeDisabled();
      await page.route(`${base}/day?date=${date}`, async (route) => {
        await refresh.promise;
        await route.continue();
      });
    } finally {
      patch.release();
    }
    expect((await patch.response).status()).toBe(400);
    await expect(page.getByRole('alert')).toContainText('保存失败');
    await expect(body).toHaveValue(content);
    await expect(option(page, '核对备注 X71')).toBeChecked();
    expect(writes).toEqual([]);
    expect(await read(request, report.id)).toEqual(report);
    expect(await todos(request, next)).toEqual([]);
  } finally {
    refresh.resolve();
    await clean(request, report.id, date, next);
  }
});
