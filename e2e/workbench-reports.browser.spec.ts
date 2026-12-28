import {
  ServerEventType,
  settingsSchema,
  ThemeId,
  WorkbenchReportKind,
  workbenchReportSchema,
  workbenchTodoSchema,
} from '@aw/shared';
import { type APIRequestContext, expect, type Page, test } from '@playwright/test';
import { holdReply } from './collaboration-samples.ts';
import { API_BASE, AUTH } from './env.ts';
import { createProject, patchSettings } from './helpers.ts';

const base = `${API_BASE}/workbench`;
const generateUrl = `${base}/reports/generate`;
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const fact = '发布阻塞，退款接口联调失败';

async function append(request: APIRequestContext, date: string, content: string) {
  await expect(await request.post(`${base}/journals/${date}/append`, { headers: AUTH, data: { content } })).toBeOK();
}

async function prepare(request: APIRequestContext, page: Page, date: string, theme: ThemeId = ThemeId.Codex) {
  await createProject(request, null);
  await patchSettings(request, { 'ui.theme': theme });
  await page.setViewportSize({ width: 1024, height: 700 });
  await page.clock.setFixedTime(new Date(`${date}T12:00:00`));
  await append(request, date, fact);
  await page.goto('/workbench');
  await expect(page.getByPlaceholder('随手记下今天的进展')).toHaveValue(fact);
}

function reply(date: string, title: string, content: string) {
  return JSON.stringify({ title, content, evidenceKeys: [`journal:${date}`], tomorrowSuggestions: [] });
}

async function queueDocument(request: APIRequestContext, text: string) {
  await expect(
    await request.post(`${API_BASE}/dev/fake-opencode/scripts`, {
      headers: AUTH,
      data: { match: { title: 'Workbench report draft' }, steps: [{ type: 'text', text }] },
    }),
  ).toBeOK();
}

async function generate(page: Page, name: string) {
  const response = page.waitForResponse(generateUrl);
  await button(page, name).click();
  const result = await response;
  expect(result.status()).toBe(200);
  return workbenchReportSchema.parse(await result.json());
}

async function read(request: APIRequestContext, id: string) {
  return workbenchReportSchema.parse(await (await request.get(`${base}/reports/${id}`, { headers: AUTH })).json());
}

async function reportsFor(request: APIRequestContext, date: string) {
  const result = await request.get(`${base}/reports`, { headers: AUTH });
  return workbenchReportSchema
    .array()
    .parse((await result.json()).items)
    .filter((r) => r.periodStart <= date && date <= r.periodEnd);
}

async function clean(request: APIRequestContext, date: string) {
  for (const { id } of await reportsFor(request, date)) {
    await expect(await request.delete(`${base}/reports/${id}`, { headers: AUTH })).toBeOK();
  }
}

async function manual(
  request: APIRequestContext,
  date: string,
  title: string,
  { end = date, content = `${title} 的手改正文` }: { end?: string; content?: string } = {},
) {
  const data = {
    kind: date === end ? WorkbenchReportKind.Daily : WorkbenchReportKind.Weekly,
    periodStart: date,
    periodEnd: end,
    title,
    content,
  };
  const result = await request.post(`${base}/reports/draft`, { headers: AUTH, data });
  await expect(result).toBeOK();
  return workbenchReportSchema.parse(await result.json());
}

async function more(page: Page, name: string | RegExp) {
  await button(page, '报告操作').click();
  await page.getByRole('menuitem', { name }).first().click();
}

for (const previous of [false, true]) {
  test(`11 · 筛选日报后整理周报，${previous ? '有旧日报' : '没有日报'}时选中新周报及本周依据`, async ({
    page,
    request,
  }, info) => {
    const date = previous ? '2033-06-13' : '2033-06-06';
    const end = previous ? '2033-06-19' : '2033-06-12';
    const title = '退款联调周报 W83';
    const content = '本周退款接口尚未联通 W83';
    await prepare(request, page, date, previous ? ThemeId.Dracula : ThemeId.Codex);
    try {
      if (previous) {
        await queueDocument(request, reply(date, '旧日报 D61', '仅为当天的临时记录 D61'));
        await generate(page, '整理日报');
      }
      await button(page, '报告').click();
      await button(page, '日报').click();
      if (previous) await expect(page.getByText('仅为当天的临时记录 D61', { exact: true })).toBeVisible();
      else await expect(page.getByText('还没有报告，点右上角整理一份。').first()).toBeVisible();
      await queueDocument(request, reply(date, title, content));
      const weekly = await generate(page, '整理周报');
      expect(weekly).toMatchObject({
        title,
        content,
        kind: WorkbenchReportKind.Weekly,
        periodStart: date,
        periodEnd: end,
      });
      await expect(page.getByText(content, { exact: true })).toBeVisible();
      await expect(button(page, '周报')).toHaveAttribute('aria-pressed', 'true');
      const selected = page.getByRole('button', { name: /退款联调周报 W83/ });
      await expect(selected).toHaveAttribute('aria-pressed', 'true');
      await expect(selected).toContainText(`${date} ~ ${end}`);
      await expect(page.getByRole('main').getByRole('combobox')).toHaveValue(weekly.templateId);
      await page.getByText(/依据 1 条真实工作记录/).click();
      await expect(page.getByText(date, { exact: true })).toBeVisible();
      await expect(page.getByText(fact, { exact: true })).toBeVisible();
      expect(weekly.evidence.map((e) => e.key)).toEqual([`journal:${date}`]);
      expect(await read(request, weekly.id)).toEqual(weekly);
      await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
      await button(page, '复制发群').click();
      await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(content);
      await page.screenshot({
        path: info.outputPath(previous ? 'weekly-dark.png' : 'weekly-light.png'),
        animations: 'disabled',
      });
    } finally {
      await clean(request, date);
    }
  });
}

test('今日只写三条待办，整理后全部勾完再整理，原日报更新为三项已完成', async ({ page, request }) => {
  const date = '2034-03-15';
  await createProject(request, null);
  await page.clock.setFixedTime(new Date(`${date}T12:00:00`));
  await page.goto('/workbench');
  const input = page.getByPlaceholder('添加待办，回车保存…');
  const suggestions: { text: string; todoId: string }[] = [];
  try {
    for (const text of ['整理接口清单', '补充设计文档', '发送联调通知']) {
      await input.fill(text);
      const saved = page.waitForResponse(`${base}/todos/upsert`);
      await input.press('Enter');
      const todo = workbenchTodoSchema.parse(await (await saved).json());
      suggestions.push({ text, todoId: todo.id });
    }
    const evidenceKeys = suggestions.map(({ todoId }) => `todo:${todoId}`);
    const draft = {
      title: '联调准备日报',
      content: '三项准备工作待完成',
      evidenceKeys,
      tomorrowSuggestions: suggestions,
    };
    await queueDocument(request, JSON.stringify(draft));
    const first = await generate(page, '整理日报');
    await expect(page.getByText(draft.content, { exact: true })).toBeVisible();
    for (let count = 1; count <= 3; count++) {
      await button(page, '标记完成').first().click();
      await expect(button(page, '取消完成')).toHaveCount(count);
    }
    const content = '三项准备工作均已完成';
    await queueDocument(request, JSON.stringify({ title: draft.title, content, evidenceKeys }));
    const second = await generate(page, '整理日报');
    await expect(page.getByText(content, { exact: true })).toBeVisible();
    expect(second).toMatchObject({ id: first.id, content, tomorrowSuggestions: [] });
    expect(second.evidence.map(({ key, summary }) => [key, summary])).toEqual(evidenceKeys.map((key) => [key, 'done']));
    expect(await reportsFor(request, date)).toEqual([second]);
    await expect(button(page, '取消完成')).toHaveCount(3);
  } finally {
    await clean(request, date);
    for (const { todoId } of suggestions) await request.delete(`${base}/todos/${todoId}`, { headers: AUTH });
  }
});

test('01 · 今日卡读取人工修订，新工作志只提醒进展，主动重排先确认', async ({ page, request }, info) => {
  const date = '2033-06-20';
  await prepare(request, page, date);
  try {
    await queueDocument(request, reply(date, '退款日报 D83', '初查未通过'));
    const draft = await generate(page, '整理日报');
    await expect(page.getByText('初查未通过', { exact: true })).toBeVisible();
    const patch = await request.patch(`${base}/reports/${draft.id}`, {
      headers: AUTH,
      data: { updatedAt: draft.updatedAt, content: '未上线，请勿发群' },
    });
    await expect(patch).toBeOK();
    const edited = workbenchReportSchema.parse(await patch.json());
    await append(request, date, '退款接口继续联调');
    await expect(page.getByText('未上线，请勿发群', { exact: true })).toBeVisible();
    await expect(page.getByText(/有新进展/)).toBeVisible();
    await page.screenshot({ path: info.outputPath('daily-progress.png'), animations: 'disabled' });
    await button(page, '整理日报').click();
    const dialog = page.getByRole('dialog', { name: '重新整理这份手改过的报告？' });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('button', { name: '取消' })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(dialog.getByRole('button', { name: '重新整理' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    expect(await reportsFor(request, date)).toEqual([edited]);
  } finally {
    await clean(request, date);
  }
});

test('05 · 文档模型返回错误对象，原稿不变，恢复后能按原证据整理', async ({ page, request }, info) => {
  const date = '2033-06-27';
  await prepare(request, page, date);
  try {
    await queueDocument(request, JSON.stringify({ error: '文档整理失败' }));
    const response = page.waitForResponse(generateUrl);
    const failed = await holdReply(page, generateUrl);
    const release = Promise.withResolvers<void>();
    try {
      await button(page, '整理日报').click();
      await failed.received;
      // 失败结果已经确定，不应等下一次跨项目活动读取才告知用户。
      await page.route(`${base}/day?date=${date}`, async (route) => {
        await release.promise;
        await route.continue();
      });
      failed.release();
      expect((await response).status()).toBe(502);
      await expect(page.getByRole('alert')).toContainText('有效');
    } finally {
      failed.release();
      release.resolve();
    }
    await expect(page.getByText('已生成报告草稿')).toHaveCount(0);
    await expect(page.getByText(/无显著阻塞/)).toHaveCount(0);
    expect(await reportsFor(request, date)).toEqual([]);
    await page.screenshot({ path: info.outputPath('daily-failure.png'), animations: 'disabled' });
    await queueDocument(request, reply(date, '退款跟进 D62', '退款联调仍受阻，尚未发布。'));
    const saved = await generate(page, '整理日报');
    await expect(page.getByText(saved.content, { exact: true })).toBeVisible();
    await expect(page.getByRole('alert')).toHaveCount(0);
    expect(saved.evidence.map((e) => e.key)).toEqual([`journal:${date}`]);
  } finally {
    await clean(request, date);
  }
});

test('3A · 再次整理当期日报沿用原 ID，切页后今日卡仍是本次正文', async ({ page, request }) => {
  const date = '2033-07-04';
  await prepare(request, page, date);
  try {
    await queueDocument(request, reply(date, '日报 P73', '联调尚未通过 P73'));
    const first = await generate(page, '整理日报');
    await append(request, date, '已核实问题来自测试环境');
    await queueDocument(request, reply(date, '日报 P73', '测试环境仍在排查 P73'));
    const updated = await generate(page, '整理日报');
    expect(updated.id).toBe(first.id);
    await button(page, '笔记').click();
    await button(page, '今日').click();
    await expect(page.getByText('测试环境仍在排查 P73', { exact: true })).toBeVisible();
    expect(await reportsFor(request, date)).toEqual([updated]);
  } finally {
    await clean(request, date);
  }
});

test('11 · 整理周报期间换到另一天，迟到的结果不切回报告页', async ({ page, request }) => {
  const date = '2033-07-11';
  await prepare(request, page, date);
  try {
    await queueDocument(request, reply(date, '周报迟回 W52', '本周仍未发布 W52'));
    const held = await holdReply(page, generateUrl);
    const response = page.waitForResponse(generateUrl);
    try {
      await button(page, '工作台操作').click();
      await page.getByRole('menuitem', { name: '整理周报' }).click();
      await held.received;
      await button(page, '后一天').click();
    } finally {
      held.release();
    }
    expect((await response).status()).toBe(200);
    await expect(button(page, '整理日报')).toBeEnabled();
    await expect(page.getByPlaceholder('随手记下今天的进展')).toHaveValue('');
    await expect(page.getByText('本周仍未发布 W52', { exact: true })).toHaveCount(0);
    expect(await reportsFor(request, date)).toMatchObject([{ title: '周报迟回 W52' }]);
  } finally {
    await clean(request, date);
  }
});

test('01 · 同一天存在多份报告，明确选定后只替换那份手稿，已定稿的只能打开', async ({ page, request }, info) => {
  const date = '2033-07-18';
  await prepare(request, page, date, ThemeId.Dracula);
  try {
    const editable = await manual(request, date, '内部草稿 S14', { content: '退款尚未联通' });
    const other = await manual(request, date, '外部定稿 S15', { content: '本周请勿发布' });
    const finalized = workbenchReportSchema.parse(
      await (
        await request.post(`${base}/reports/${other.id}/finalize`, {
          headers: AUTH,
          data: { updatedAt: other.updatedAt },
        })
      ).json(),
    );
    const choices = page.getByRole('dialog', { name: '选择要整理的报告' });
    await button(page, '整理日报').click();
    await expect(choices.getByRole('button', { name: /内部草稿 S14/ })).toBeVisible();
    await expect(choices.getByRole('button', { name: /外部定稿 S15/ })).toBeVisible();
    await page.screenshot({ path: info.outputPath('report-choice.png'), animations: 'disabled' });
    await choices.getByRole('button', { name: /外部定稿 S15/ }).click();
    await expect(page.getByText('本周请勿发布', { exact: true })).toBeVisible();
    await expect(button(page, '编辑')).toHaveCount(0);
    await expect(page.getByText(/已定稿.*退回草稿/)).toBeVisible();
    await button(page, '今日').click();
    await button(page, '整理日报').click();
    await choices.getByRole('button', { name: /内部草稿 S14/ }).press('Enter');
    const confirm = page.getByRole('dialog', { name: '重新整理这份手改过的报告？' });
    await expect(confirm).toBeVisible();
    await queueDocument(request, reply(date, '内部草稿 S14', '仍需继续联调 S14'));
    const response = page.waitForResponse(generateUrl);
    await confirm.getByRole('button', { name: '重新整理' }).click();
    const saved = await response;
    expect(saved.request().postDataJSON()).toMatchObject({ reportId: editable.id, updatedAt: editable.updatedAt });
    expect(saved.status()).toBe(200);
    await expect(page.getByText('仍需继续联调 S14', { exact: true })).toBeVisible();
    expect(await read(request, editable.id)).toMatchObject({ content: '仍需继续联调 S14', manuallyEdited: true });
    expect(await read(request, other.id)).toEqual(finalized);
    expect(await reportsFor(request, date)).toHaveLength(2);
    await append(request, date, '后续退款回调已通过');
    await expect(page.getByText(/有新进展/)).toBeVisible();
    await button(page, '报告').click();
    await expect(page.getByText(/有新进展/)).toBeVisible();
    await page.getByRole('button', { name: /外部定稿 S15/ }).click();
    await expect(page.getByText(/有新进展/)).toHaveCount(0);
    await expect(page.getByText('本周请勿发布', { exact: true })).toBeVisible();
    await button(page, '今日').click();
    await expect(page.getByText('本周请勿发布', { exact: true })).toBeVisible();
    await expect(page.getByText('仍需继续联调 S14', { exact: true })).toHaveCount(0);
  } finally {
    await clean(request, date);
  }
});

test('11 · 周报整理期间在报告页另选日报，回执只刷新列表', async ({ page, request }) => {
  const date = '2033-07-25';
  await prepare(request, page, date);
  try {
    await queueDocument(request, reply(date, '只看这篇 R11', '当天退款联调尚未通过 R11'));
    await generate(page, '整理日报');
    await button(page, '报告').click();
    await expect(page.getByText('当天退款联调尚未通过 R11', { exact: true })).toBeVisible();
    await queueDocument(request, reply(date, '下周继续跟进 R12', '延迟到达的周报 R12'));
    const held = await holdReply(page, generateUrl);
    const response = page.waitForResponse(generateUrl);
    try {
      await button(page, '整理周报').click();
      await held.received;
      await button(page, '全部').click();
      await page.getByRole('button', { name: /只看这篇 R11/ }).click();
    } finally {
      held.release();
    }
    expect((await response).status()).toBe(200);
    await expect(page.getByRole('button', { name: /下周继续跟进 R12/ })).toBeVisible();
    await expect(button(page, '全部')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByText('当天退款联调尚未通过 R11', { exact: true })).toBeVisible();
  } finally {
    await clean(request, date);
  }
});

test('05 · 定时周报失败由服务事件展示，在报告页主动补写成功后清除', async ({ page, request }, info) => {
  const settings = settingsSchema.parse(await (await request.get(`${API_BASE}/settings`, { headers: AUTH })).json());
  const original = settings['workbench.scheduleWeekly'];
  const date = new Date().toLocaleDateString('en-CA');
  const title = '退款接口联调 W17';
  await createProject(request, null);
  await page.clock.install({ time: new Date(`${date}T12:00:00`) });
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Network.enable');
  const failed = Promise.withResolvers<void>();
  cdp.on('Network.eventSourceMessageReceived', ({ eventName }) => {
    if (eventName === ServerEventType.WorkbenchReportFailed) failed.resolve();
  });
  await page.goto('/');
  const link = page.getByRole('link', { name: /^今日工作台/ });
  await expect(link).toBeVisible();
  const response = await request.post(`${base}/todos/upsert`, { headers: AUTH, data: { date, title } });
  const todo = workbenchTodoSchema.parse(await response.json());
  let reportId: string | undefined;
  try {
    await expect(link).toHaveText(/今日工作台\s*\d+$/);
    await queueDocument(request, JSON.stringify({ error: '文档整理失败' }));
    // 选择本周一零点，真实调度器会立即补跑这周的周报。
    await patchSettings(request, {
      'workbench.scheduleWeekly': { ...original, enabled: true, time: '00:00', weekdays: [1] },
    });
    // 从未挂载工作台，等过默认的 5 分钟缓存回收后第一次进入。
    await failed.promise;
    await page.clock.fastForward(6 * 60_000);
    await link.click();
    await page.setViewportSize({ width: 1024, height: 700 });
    const alert = page.getByRole('alert').filter({ hasText: /周报定时整理失败.*有效报告/ });
    await expect(alert).toBeVisible();
    expect((await reportsFor(request, date)).filter((r) => r.kind === WorkbenchReportKind.Weekly)).toEqual([]);
    await expect(button(page, '整理日报')).toBeVisible();
    await button(page, '报告').click();
    await expect(alert).toBeVisible();
    await page.screenshot({ path: info.outputPath('schedule-failure.png'), animations: 'disabled' });
    await queueDocument(
      request,
      JSON.stringify({
        title: '退款核查 W17',
        content: '退款联调待完成 W17',
        evidenceKeys: [`todo:${todo.id}`],
        tomorrowSuggestions: [],
      }),
    );
    const report = await generate(page, '整理周报');
    reportId = report.id;
    await expect(page.getByText(report.content, { exact: true })).toBeVisible();
    await expect(alert).toHaveCount(0);
    expect(report.evidence.map((item) => item.key)).toEqual([`todo:${todo.id}`]);
  } finally {
    await patchSettings(request, { 'workbench.scheduleWeekly': original });
    await request.delete(`${base}/todos/${todo.id}`, { headers: AUTH });
    if (reportId) await request.delete(`${base}/reports/${reportId}`, { headers: AUTH });
  }
});

test('3A · 查找整理目标时工作志被补充，活动刷新不应取消用户的操作', async ({ page, request }) => {
  const date = '2033-08-01';
  await prepare(request, page, date);
  try {
    const held = await holdReply(page, `${base}/reports?*periodStart=${date}*`);
    try {
      await button(page, '整理日报').click();
      await held.received;
      await append(request, date, '退款环境已核实');
      await expect(page.getByPlaceholder('随手记下今天的进展')).toHaveValue(/退款环境已核实/);
      await expect(button(page, '整理中…')).toBeDisabled();
      await queueDocument(request, reply(date, '核实进展 Y18', '核实退款环境，继续联调 Y18'));
    } finally {
      held.release();
    }
    await expect(page.getByText('核实退款环境，继续联调 Y18', { exact: true })).toBeVisible();
    const reports = await reportsFor(request, date);
    expect(reports).toHaveLength(1);
    expect(reports[0]?.evidence[0]?.summary).toContain('退款环境已核实');
  } finally {
    await clean(request, date);
  }
});

test('复审 · 删除当前日报后列表选中跨日稿，回今日不再请求已删除的原 ID', async ({ page, request }) => {
  const date = '2033-08-08';
  const other = '2033-08-07';
  await prepare(request, page, date);
  try {
    const b = await manual(request, other, '昨日记录 B79');
    await queueDocument(request, reply(date, '当天日报 A79', '当天详情 A79'));
    const a = await generate(page, '整理日报');
    await button(page, '报告').click();
    await expect(page.getByText(a.content, { exact: true })).toBeVisible();
    await more(page, '删除报告');
    await expect(page.getByText(b.content, { exact: true })).toBeVisible();
    const reads: string[] = [];
    page.on('request', (req) => {
      if (req.method() === 'GET' && req.url() === `${base}/reports/${a.id}`) reads.push(req.url());
    });
    const refreshed = page.waitForResponse(`${base}/day?date=${date}`);
    await button(page, '今日').click();
    await refreshed;
    await expect(page.getByPlaceholder('随手记下今天的进展')).toHaveValue(fact);
    expect(reads).toEqual([]);
    await expect(page.getByRole('alert')).toHaveCount(0);
    await expect(page.getByText(a.content, { exact: true })).toHaveCount(0);

    // 删除回执到达前离开报告页，回来也不能再选中已删除的报告。
    await button(page, '报告').click();
    await page.getByRole('button', { name: /昨日记录 B79/ }).click();
    const url = `${base}/reports/${b.id}`;
    const held = await holdReply(page, url);
    const deleted = page.waitForResponse((r) => r.url() === url && r.request().method() === 'DELETE');
    try {
      await more(page, '删除报告');
      await held.received;
      await button(page, '笔记').click();
    } finally {
      held.release();
    }
    expect((await deleted).ok()).toBe(true);
    await button(page, '报告').click();
    await expect(page.getByText('还没有报告，点右上角整理一份。')).toBeVisible();
    await expect(page.getByRole('alert')).toHaveCount(0);
  } finally {
    await clean(request, date);
    await clean(request, other);
  }
});

test('复审 · 整理日报在途时收起卡片，迟到的成功回执不重新打开', async ({ page, request }) => {
  const date = '2033-08-15';
  const title = '退款记录 D88';
  await prepare(request, page, date);
  try {
    await queueDocument(request, reply(date, title, '初始联调 D88'));
    const a = await generate(page, '整理日报');
    const card = page.getByRole('region', { name: title });
    await expect(card).toBeVisible();
    const held = await holdReply(page, generateUrl);
    const response = page.waitForResponse(generateUrl);
    const updated = '继续跟进 D88';
    await queueDocument(request, reply(date, title, updated));
    try {
      await button(page, '整理日报').click();
      await held.received;
      await more(page, '关闭草稿卡');
      await expect(card).toHaveCount(0);
    } finally {
      held.release();
    }
    await response;
    await expect(button(page, '整理日报')).toBeEnabled();
    expect((await read(request, a.id)).content).toBe(updated);
    await expect(card).toHaveCount(0);
  } finally {
    await clean(request, date);
  }
});

test('复审 · 日报筛选下覆盖手改周报，取消与确认均保护原日报，确认标明真实对象', async ({ page, request }, info) => {
  const date = '2033-08-22';
  const end = '2033-08-28';
  await prepare(request, page, date, ThemeId.Dracula);
  try {
    const weekly = await manual(request, date, '交付范围 W79', { end });
    await queueDocument(request, reply(date, '无关日报 D79', '仅限当日 D79'));
    const daily = await generate(page, '整理日报');
    await button(page, '报告').click();
    await button(page, '日报').click();
    await expect(page.getByText(daily.content, { exact: true })).toBeVisible();
    await button(page, '整理周报').click();
    const dialog = page.getByRole('dialog', { name: '重新整理这份手改过的报告？' });
    for (const text of [weekly.title, '周报', date, end]) await expect(dialog).toContainText(text);
    await page.screenshot({ path: info.outputPath('confirm-weekly-dark.png'), animations: 'disabled' });
    await dialog.getByRole('button', { name: '取消' }).click();
    expect(await read(request, weekly.id)).toEqual(weekly);
    expect(await read(request, daily.id)).toEqual(daily);
    await expect(button(page, '日报')).toHaveAttribute('aria-pressed', 'true');
    await queueDocument(request, reply(date, weekly.title, '已保留人工范围 W79'));
    await button(page, '整理周报').click();
    const saved = await generate(page, '重新整理');
    expect(saved.id).toBe(weekly.id);
    expect(await read(request, daily.id)).toEqual(daily);
    await expect(button(page, '周报')).toHaveAttribute('aria-pressed', 'true');
  } finally {
    await clean(request, date);
  }
});

test('复审 · 今日换模板等待工作志写入时不可重复发起，保存后仅整理一次', async ({ page, request }, info) => {
  const date = '2033-08-29';
  await prepare(request, page, date);
  try {
    await queueDocument(request, reply(date, '待换模板 T94', '原模板内容 T94'));
    const draft = await generate(page, '整理日报');
    await expect(page.getByText(draft.content, { exact: true })).toBeVisible();
    const held = await holdReply(page, `${base}/journals/${date}`);
    let generated = 0;
    page.on('request', (r) => {
      if (r.url() === generateUrl) generated++;
    });
    await queueDocument(request, reply(date, draft.title, '新模板内容 T94'));
    try {
      await page.getByPlaceholder('随手记下今天的进展').fill(`${fact}，已提交测试`);
      await more(page, /换模板重排/);
      await held.received;
      await button(page, '报告操作').click();
      const retry = page.getByRole('menuitem', { name: /换模板重排/ }).first();
      if (await retry.isEnabled()) await retry.click();
      else await expect(retry).toBeDisabled();
      await expect(button(page, '整理中…')).toBeDisabled();
      await page.screenshot({ path: info.outputPath('waiting-journal-light.png'), animations: 'disabled' });
      await page.keyboard.press('Escape');
    } finally {
      held.release();
    }
    await expect(button(page, '整理日报')).toBeEnabled();
    await expect(page.getByText('新模板内容 T94', { exact: true })).toBeVisible();
    expect(generated).toBe(1);
    expect((await read(request, draft.id)).evidence[0]?.summary).toContain('已提交测试');
  } finally {
    await clean(request, date);
  }
});

test('复审 · 昨日追加工作志的慢回执不能关闭次日已打开的报告卡', async ({ page, request }) => {
  const date = '2033-09-05';
  const next = '2033-09-06';
  await prepare(request, page, date);
  try {
    const a = await manual(request, date, '退款 A54');
    const b = await manual(request, next, '联调 B54');
    await expect(page.getByText(a.content, { exact: true })).toBeVisible();
    const endpoint = `${base}/journals/${date}/append`;
    const held = await holdReply(page, endpoint);
    const response = page.waitForResponse(endpoint);
    const second = page.getByText(b.content, { exact: true });
    try {
      await more(page, '追加到今日工作志');
      await held.received;
      await button(page, '后一天').click();
      await expect(second).toBeVisible();
    } finally {
      held.release();
    }
    await response;
    await button(page, '报告').click();
    await button(page, '今日').click();
    await expect(second).toBeVisible();
  } finally {
    await clean(request, date);
    await clean(request, next);
  }
});

test('复审 · 空报告列表首次显示外部手稿后保留焦点和新进展提醒', async ({ page, request }) => {
  const date = '2033-09-12';
  const next = '2033-09-13';
  await prepare(request, page, '2033-09-11');
  try {
    await button(page, '报告').click();
    await button(page, '日报').click();
    await expect(page.getByText('还没有报告，点右上角整理一份。')).toBeVisible();
    const a = await manual(request, date, '人工核实 J10');
    expect(a.evidenceAt).toBeNull();
    await expect(page.getByText(a.content, { exact: true })).toBeVisible();
    await append(request, date, '人工稿之后的联调记录');
    await expect.soft(page.getByText(/有新进展/)).toBeVisible();
    await button(page, '编辑').click();
    const editor = page.getByRole('textbox', { name: '报告正文' });
    await editor.fill('输入中 J10');
    const b = await manual(request, next, '后台记录 J11');
    await expect(page.getByRole('button', { name: /后台记录 J11/ })).toBeVisible();
    await expect(editor).toBeFocused();
    await expect(editor).toHaveValue('输入中 J10');
    await expect(page.getByText(b.content, { exact: true })).toHaveCount(0);
  } finally {
    await clean(request, date);
    await clean(request, next);
  }
});

test('复审 · 换模板等工作志期间换日再回来，不续跑离开的整理操作', async ({ page, request }) => {
  const date = '2033-09-19';
  await prepare(request, page, date);
  try {
    await queueDocument(request, reply(date, '换日取消 K17', '原稿 K17'));
    const draft = await generate(page, '整理日报');
    await expect(page.getByText(draft.content, { exact: true })).toBeVisible();
    const journal = `${base}/journals/${date}`;
    const held = await holdReply(page, journal);
    const response = page.waitForResponse(journal);
    const requests: string[] = [];
    page.on('request', (r) => {
      if (r.url() === generateUrl) requests.push(r.url());
    });
    try {
      await page.getByPlaceholder('随手记下今天的进展').fill(`${fact}，换日验证`);
      await more(page, /换模板重排/);
      await held.received;
      await button(page, '后一天').click();
      await expect(page.getByPlaceholder('随手记下今天的进展')).toHaveValue('');
      await button(page, '前一天').click();
      await expect(page.getByText(draft.content, { exact: true })).toBeVisible();
    } finally {
      held.release();
    }
    await response;
    await button(page, '报告').click();
    await expect(page.getByText(draft.content, { exact: true })).toBeVisible();
    expect(requests).toEqual([]);
  } finally {
    await clean(request, date);
  }
});

test('01 · 跨项目活动仍在刷新时，按确切周期选稿，不等待时间线', async ({ page, request }) => {
  const date = '2033-09-26';
  await prepare(request, page, date);
  const blocked = Promise.withResolvers<void>();
  const refresh = Promise.withResolvers<void>();
  await page.route(`${base}/day?date=${date}`, async (route) => {
    refresh.resolve();
    await blocked.promise;
    await route.continue();
  });
  try {
    const draft = await manual(request, date, '审核中 H41');
    await refresh.promise;
    const requests: string[] = [];
    page.on('request', (r) => {
      if (r.url() === generateUrl) requests.push(r.url());
    });
    await button(page, '整理日报').click();
    const dialog = page.getByRole('dialog', { name: '重新整理这份手改过的报告？' });
    await expect(dialog).toContainText(draft.title);
    await dialog.getByRole('button', { name: '取消' }).click();
    expect(requests).toEqual([]);
    expect(await read(request, draft.id)).toEqual(draft);
  } finally {
    blocked.resolve();
    await clean(request, date);
  }
});

test('11 · 首份日报保存后切日再返回，时间线没读完也能看到新稿，删除后不再展示', async ({ page, request }) => {
  const date = '2033-10-03';
  await prepare(request, page, date);
  const gate = Promise.withResolvers<void>();
  await page.route(`${base}/day?date=${date}`, async (route) => {
    await gate.promise;
    await route.continue();
  });
  try {
    await queueDocument(request, reply(date, '结算核验 L51', '仍需审核 L51'));
    const saved = await generate(page, '整理日报');
    const visible = page.getByText(saved.content, { exact: true });
    await expect(visible).toBeVisible();
    await button(page, '后一天').click();
    await expect(visible).toBeHidden();
    await button(page, '前一天').click();
    await expect(visible).toBeVisible();
    expect(await read(request, saved.id)).toEqual(saved);
    await button(page, '报告').click();
    await expect(visible).toBeVisible();
    await more(page, '删除报告');
    await expect(page.getByText('还没有报告，点右上角整理一份。')).toBeVisible();
    await button(page, '今日').click();
    await expect(page.getByPlaceholder('随手记下今天的进展')).toHaveValue(fact);
    await expect(visible).toHaveCount(0);
  } finally {
    gate.resolve();
    await clean(request, date);
  }
});

test('01 · 手改稿和工作志连续写入，只让最新的日视图读取占用连接', async ({ page, request }) => {
  const date = '2033-10-10';
  await prepare(request, page, date);
  const url = `${base}/day?date=${date}`;
  const held = await holdReply(page, url);
  const reading = page.waitForRequest(url);
  try {
    const original = await manual(request, date, '日结 A82', { content: '初稿 A82' });
    await held.received;
    const saved = await request.patch(`${base}/reports/${original.id}`, {
      headers: AUTH,
      data: { updatedAt: original.updatedAt, content: '暂不发布 B83' },
    });
    await expect(saved).toBeOK();
    await append(request, date, '追加复核 C84');
    await expect(page.getByText('暂不发布 B83', { exact: true })).toBeVisible();
    await expect(page.getByText(/有新进展/)).toBeVisible();
    await expect(page.getByPlaceholder('随手记下今天的进展')).toHaveValue(/追加复核 C84/);
    // 已失效的请求不能继续排在同一 URL 的新读取前。让旧响应到达，核对真实浏览器已取消它。
    held.release();
    const stale = await reading;
    expect(await stale.response()).toBeNull();
    expect(stale.failure()).not.toBeNull();
    await expect(page.getByText('初稿 A82', { exact: true })).toHaveCount(0);
  } finally {
    held.release();
    await clean(request, date);
  }
});
