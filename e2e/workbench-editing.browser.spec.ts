import {
  BUILTIN_DAILY_STANDARD_TEMPLATE_ID,
  ThemeId,
  WorkbenchReportStatus,
  WorkbenchTodoStatus,
  workbenchDayResponseSchema,
  workbenchNoteSchema,
  workbenchReportSchema,
  workbenchTodoSchema,
} from '@aw/shared';
import { type APIRequestContext, expect, type Page, test } from '@playwright/test';
import { holdReply } from './collaboration-samples.ts';
import { API_BASE, AUTH } from './env.ts';
import { createProject, patchSettings } from './helpers.ts';

const base = `${API_BASE}/workbench`;
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const noteBody = (page: Page) => page.getByPlaceholder('写下排查记录');
const noteTitle = (page: Page) => page.getByPlaceholder('笔记标题');

async function choose(page: Page, name: string) {
  await button(page, '更多操作').last().click();
  await page.getByRole('menuitem', { name, exact: true }).click();
}

async function draftReport(request: APIRequestContext, date: string, title: string, content: string) {
  const result = await request.post(`${base}/reports/draft`, {
    headers: AUTH,
    data: {
      kind: 'daily',
      periodStart: date,
      periodEnd: date,
      templateId: BUILTIN_DAILY_STANDARD_TEMPLATE_ID,
      title,
      content,
    },
  });
  await expect(result).toBeOK();
  return workbenchReportSchema.parse(await result.json());
}

test.beforeEach(async ({ request, page }) => {
  await createProject(request, null);
  await patchSettings(request, { 'ui.theme': ThemeId.Codex });
  await page.setViewportSize({ width: 1024, height: 700 });
});

test('03 · 空标题笔记切页即保存，标签和慢回执不会重填标题或覆盖后来输入', async ({ page, request }, info) => {
  await page.goto('/workbench');
  await button(page, '笔记').click();
  const created = page.waitForResponse(`${base}/notes/save`);
  await button(page, '新建笔记').click();
  const note = workbenchNoteSchema.parse(await (await created).json());
  try {
    const title = noteTitle(page);
    const body = noteBody(page);
    await title.fill('   ');
    await body.fill('\n\n清算核查 H73\n等待回执');
    await button(page, '今日').click();
    await button(page, '笔记').click();
    await expect(body).toHaveValue('\n\n清算核查 H73\n等待回执');
    await expect(title).toHaveValue('');
    await expect(page.getByText('清算核查 H73', { exact: true })).toBeVisible();
    const held = await holdReply(page, `${base}/notes/save`);
    try {
      await body.fill('清算核查 H73\n初查通过');
      await body.press('Tab');
      await held.received;
      await body.fill('清算核查 H73\n复核通过');
      const tags = page.getByPlaceholder('+ 标签回车');
      await tags.fill('联调');
      await tags.press('Enter');
    } finally {
      held.release();
    }
    await expect(page.getByText('# 联调', { exact: true })).toBeVisible();
    await expect(body).toHaveValue('清算核查 H73\n复核通过');
    await expect(title).toHaveValue('');
    await expect
      .poll(async () => {
        const res = await request.get(`${base}/notes`, { headers: AUTH });
        const { items }: { items: Array<{ id: string }> } = await res.json();
        return items.find((n) => n.id === note.id);
      })
      .toMatchObject({ title: '', content: '清算核查 H73\n复核通过', tags: ['联调'] });
    await page.getByPlaceholder('搜索全部笔记').fill('复核通过');
    await expect(page.getByRole('button', { name: /清算核查 H73/ })).toBeVisible();
    await page.screenshot({ path: info.outputPath('note-light.png'), animations: 'disabled' });
  } finally {
    await request.delete(`${base}/notes/${note.id}`, { headers: AUTH });
  }
});

test('04 · 报告切页即保存，超长稿提示失败并留在原处，改短后才能定稿', async ({ page, request }, info) => {
  await patchSettings(request, { 'ui.theme': ThemeId.Dracula });
  const { id } = await draftReport(request, '2031-05-16', '报告 R91', '退款核查中');
  const url = `${base}/reports/${id}`;
  const read = async () => workbenchReportSchema.parse(await (await request.get(url, { headers: AUTH })).json());
  try {
    await page.goto('/workbench');
    await button(page, '报告').click();
    await page.getByRole('button', { name: /报告 R91/ }).click();
    await button(page, '编辑').click();
    const body = page.getByRole('main').getByRole('textbox');
    await body.fill('未上线，请勿发群');
    await button(page, '笔记').click();
    await button(page, '报告').click();
    await expect(page.getByText('未上线，请勿发群', { exact: true })).toBeVisible();
    await expect.poll(read).toMatchObject({ id, content: '未上线，请勿发群', manuallyEdited: true });

    await button(page, '编辑').click();
    const rejected = page.waitForResponse((r) => r.url() === url && r.request().method() === 'PATCH');
    const long = '甲'.repeat(100_001);
    await body.fill(long);
    await button(page, '预览').click();
    expect((await rejected).status()).toBe(400);
    await expect(page.getByRole('alert')).toContainText('保存失败');
    await expect(page.getByText('已保存', { exact: true })).toHaveCount(0);
    await choose(page, '标记定稿');
    await button(page, '今日').click();
    await button(page, '报告').click();
    await expect(page.getByRole('alert')).toContainText('保存失败');
    await button(page, '编辑').click();
    await expect(body).toHaveValue(long);
    expect(await read()).toMatchObject({ status: WorkbenchReportStatus.Draft, content: '未上线，请勿发群' });
    await page.screenshot({ path: info.outputPath('report-dark.png'), animations: 'disabled' });

    await body.fill('修订版，仍未上线');
    await choose(page, '标记定稿');
    await expect(button(page, '编辑')).toHaveCount(0);
    await expect.poll(read).toMatchObject({ status: WorkbenchReportStatus.Finalized, content: '修订版，仍未上线' });
    await choose(page, '退回为草稿');
    await expect(button(page, '编辑')).toBeVisible();
  } finally {
    await request.delete(url, { headers: AUTH });
    await patchSettings(request, { 'ui.theme': ThemeId.Codex });
  }
});

test('2A · 笔记提炼等待真实回执，保存失败不打开助手', async ({ page, request }) => {
  const created = await request.post(`${base}/notes/save`, {
    headers: AUTH,
    data: { title: '会议 K39', content: '旧版' },
  });
  const note = workbenchNoteSchema.parse(await created.json());
  const input = page.getByRole('textbox', { name: '发给助手的消息' });
  try {
    await page.goto('/workbench');
    await button(page, '笔记').click();
    await page.getByRole('button', { name: /会议 K39/ }).click();
    await noteBody(page).fill('禁'.repeat(100_001));
    await choose(page, '提炼为助手记忆');
    await expect(page.getByRole('alert')).toContainText('保存失败');
    await expect(input).toBeHidden();
    const held = await holdReply(page, `${base}/notes/save`);
    try {
      await noteBody(page).fill('只勾选已核验记录');
      await choose(page, '提炼为助手记忆');
      await held.received;
      await expect(input).toBeHidden();
    } finally {
      held.release();
    }
    await expect(input).toBeVisible();
    const notes = await request.get(`${base}/notes`, { headers: AUTH });
    expect((await notes.json()).items).toContainEqual(
      expect.objectContaining({ id: note.id, content: '只勾选已核验记录' }),
    );
  } finally {
    await request.delete(`${base}/notes/${note.id}`, { headers: AUTH });
  }
});

test('2A · 排除活动、外部连续追加后，旧工作志冲突可查看新正文，切日不丢本地稿', async ({ page, request }, info) => {
  const date = '2031-05-17';
  await page.clock.setFixedTime(new Date(2031, 4, 17, 12));
  const url = `${base}/journals/${date}`;
  const done = await request.post(`${base}/todos/upsert`, {
    headers: AUTH,
    data: { date, title: '已发送测试凭证', status: WorkbenchTodoStatus.Done },
  });
  const todo = workbenchTodoSchema.parse(await done.json());
  try {
    await page.goto('/workbench');
    const journal = page.getByPlaceholder('随手记下今天的进展');
    const submitted = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const refresh = Promise.withResolvers<void>();
    const rejected = page.waitForResponse((response) => response.url() === url && response.status() === 409);
    await page.route(
      url,
      async (route) => {
        submitted.resolve();
        await release.promise;
        await route.continue();
      },
      { times: 1 },
    );
    try {
      await journal.fill('未发送的草稿');
      await journal.press('Tab');
      await submitted.promise;
      const excluded = page.waitForResponse(url);
      await button(page, '排除').click();
      const response = await excluded;
      expect(response.request().postDataJSON()).toEqual({ activity: { key: `todo:${todo.id}`, excluded: true } });
      await expect(button(page, '恢复纳入')).toHaveCount(1);
      // 多项目的活动汇集可能比写入慢很多。让工作志 409 先返回，独立控制后续日视图的读取。
      await page.route(`${base}/day?date=${date}`, async (route) => {
        await refresh.promise;
        await route.continue();
      });
      for (let i = 0; i < 2; i++) {
        await expect(await request.post(`${url}/append`, { headers: AUTH, data: { content: '追加备忘' } })).toBeOK();
      }
    } finally {
      release.resolve();
    }
    try {
      expect((await (await rejected).json()).error.code).toBe('WORKBENCH_EDIT_CONFLICT');
      await expect(page.getByRole('alert')).toContainText('外部已更新');
      await expect(journal).toHaveValue('未发送的草稿');
      await expect(page.getByText('查看最新内容', { exact: true })).toHaveCount(0);
    } finally {
      refresh.resolve();
    }
    await expect(page.getByText('查看最新内容', { exact: true })).toBeVisible();
    await button(page, '后一天').click();
    await expect(journal).toHaveValue('');
    await button(page, '前一天').click();
    await expect(journal).toHaveValue('未发送的草稿');
    await page.getByText('查看最新内容', { exact: true }).click();
    await expect(page.getByText('追加备忘\n\n追加备忘', { exact: true })).toBeVisible();
    const day = async () =>
      workbenchDayResponseSchema.parse(await (await request.get(`${base}/day?date=${date}`, { headers: AUTH })).json());
    expect((await day()).journal).toMatchObject({
      content: '追加备忘\n\n追加备忘',
      excludedActivityKeys: [`todo:${todo.id}`],
    });
    await page.setViewportSize({ width: 920, height: 700 });
    await button(page, '保存当前稿').scrollIntoViewIfNeeded();
    await page.screenshot({ path: info.outputPath('journal-conflict-narrow.png'), animations: 'disabled' });
    await journal.fill('追加备忘\n\n追加备忘\n\n合并我的草稿');
    await button(page, '保存当前稿').click();
    await expect
      .poll(async () => (await day()).journal)
      .toMatchObject({ content: '追加备忘\n\n追加备忘\n\n合并我的草稿', excludedActivityKeys: [`todo:${todo.id}`] });
  } finally {
    await request.delete(`${base}/todos/${todo.id}`, { headers: AUTH });
  }
});

test('2A · 重排等最后一次编辑写入，取消后保留人工稿，旧回执不能定稿别人的修订', async ({ page, request }) => {
  const { id } = await draftReport(request, '2031-05-19', '报告 M35', '草稿');
  const url = `${base}/reports/${id}`;
  const read = async () => workbenchReportSchema.parse(await (await request.get(url, { headers: AUTH })).json());
  try {
    await page.goto('/workbench');
    await button(page, '报告').click();
    await page.getByRole('button', { name: /报告 M35/ }).click();
    await button(page, '编辑').click();
    const body = page.getByRole('textbox', { name: '报告正文' });
    const dialog = page.getByRole('dialog', { name: '重新整理这份手改过的报告？' });
    const first = await holdReply(page, url);
    try {
      await body.fill('正在查账');
      await choose(page, '按当前模板重排');
      await first.received;
      await body.fill('正在查账，暂不发布');
      await expect(dialog).toBeHidden();
    } finally {
      first.release();
    }
    await expect(dialog).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    expect(await read()).toMatchObject({ id, content: '正在查账，暂不发布', manuallyEdited: true });
    const second = await holdReply(page, url);
    const finalized = page.waitForResponse(`${url}/finalize`);
    try {
      await body.fill('账已核对');
      await choose(page, '标记定稿');
      await second.received;
      const saved = await read();
      expect(saved.status).toBe(WorkbenchReportStatus.Draft);
      await expect(
        await request.patch(url, { headers: AUTH, data: { content: '新发现一笔差错', updatedAt: saved.updatedAt } }),
      ).toBeOK();
    } finally {
      second.release();
    }
    expect((await finalized).status()).toBe(409);
    await expect(page.getByRole('alert')).toContainText('外部已更新');
    expect(await read()).toMatchObject({ status: WorkbenchReportStatus.Draft, content: '新发现一笔差错' });
    await expect(body).toHaveValue('新发现一笔差错');
    const final = await holdReply(page, url);
    try {
      await body.fill('已补正差错');
      await choose(page, '标记定稿');
      await final.received;
      await button(page, '笔记').click();
    } finally {
      final.release();
    }
    await expect.poll(read).toMatchObject({ status: WorkbenchReportStatus.Finalized, content: '已补正差错' });
    await expect(page.getByPlaceholder('搜索全部笔记')).toBeVisible();
  } finally {
    await request.delete(url, { headers: AUTH });
  }
});

test('2A · 随手记追加在途可继续写，旧回执不能关掉新输入', async ({ page, request }) => {
  const date = '2031-05-20';
  await page.clock.setFixedTime(new Date(2031, 4, 20, 12));
  await page.goto('/workbench');
  await button(page, '更多操作').first().click();
  await page.getByRole('menuitem', { name: '随手记' }).click();
  const capture = page.getByRole('dialog', { name: '随手记' });
  await capture.getByRole('button', { name: '工作志' }).click();
  const input = capture.getByRole('textbox');
  const held = await holdReply(page, `${base}/journals/${date}/append`);
  try {
    await input.fill('交接第一项');
    await input.press('Control+Enter');
    await held.received;
    await input.fill('交接第二项');
  } finally {
    held.release();
  }
  await expect(page.getByText('已保存', { exact: true })).toBeVisible();
  await expect(input).toHaveValue('交接第二项');
  await capture.getByRole('button', { name: '保存' }).click();
  await expect(capture).toBeHidden();
  const day = workbenchDayResponseSchema.parse(
    await (await request.get(`${base}/day?date=${date}`, { headers: AUTH })).json(),
  );
  expect(day.journal.content).toBe('- 交接第一项\n\n- 交接第二项');
});

test('03 · 非法标签留在输入框，不影响正文、标题或项目，窄窗能修改和取消', async ({ page, request }, info) => {
  const project = await createProject(request, null);
  const tags = Array.from({ length: 19 }, (_, i) => `核查${i + 1}`);
  const original = await request.post(`${base}/notes/save`, {
    headers: AUTH,
    data: { title: '差异 P27', content: '初次核查', tags, projectId: project.id },
  });
  const note = workbenchNoteSchema.parse(await original.json());
  const read = async () => {
    const res = await request.get(`${base}/notes`, { headers: AUTH });
    const { items }: { items: Array<{ id: string }> } = await res.json();
    return items.find((n) => n.id === note.id);
  };
  try {
    await page.setViewportSize({ width: 700, height: 710 });
    await page.goto('/workbench');
    await button(page, '笔记').click();
    await page.getByRole('button', { name: /差异 P27/ }).click();
    const input = page.getByPlaceholder('+ 标签回车');
    const body = noteBody(page);
    const alert = page.getByRole('alert');
    const boundary = '长'.repeat(40);
    const invalid = `${boundary}甲`;
    await input.fill(invalid);
    await input.press('Enter');
    await expect(input).toBeFocused();
    await input.press('Tab');
    await expect(body).toBeFocused();
    const updated = page.waitForResponse(
      (response) =>
        response.url() === `${base}/notes/save` && response.request().postDataJSON().content === '正文独立保存',
    );
    await body.fill('正文独立保存');
    await body.press('Shift+Tab');
    expect((await updated).status()).toBe(200);
    await expect.poll(read).toMatchObject({ content: '正文独立保存', tags });
    await expect(input).toHaveValue(invalid);
    await expect(alert).toContainText('40');
    await expect(input).toHaveAttribute('aria-invalid', 'true');
    await input.fill(boundary);
    await input.dispatchEvent('keydown', { key: 'Enter', isComposing: true });
    await expect(input).toHaveValue(boundary);
    await input.press('Enter');
    await expect(alert).toHaveCount(0);
    await expect(input).toHaveValue('');
    await expect.poll(read).toMatchObject({ tags: [...tags, boundary] });
    await input.fill('第 21 个标签');
    await input.press('Enter');
    await expect(alert).toContainText('20');
    await expect(input).toHaveValue('第 21 个标签');
    await noteTitle(page).fill('');
    await choose(page, '归属项目：跨项目');
    await expect.poll(read).toMatchObject({
      title: '',
      content: '正文独立保存',
      projectId: null,
      tags: [...tags, boundary],
    });
    await expect(input).toHaveValue('第 21 个标签');
    const badge = page.getByText(`# ${boundary}`, { exact: true });
    await expect(badge).toBeInViewport({ ratio: 1 });
    await page.screenshot({ path: info.outputPath('note-tag-narrow.png'), animations: 'disabled' });
    await input.press('Escape');
    await expect(input).toHaveValue('');
    await expect(alert).toHaveCount(0);
    expect(await read()).toMatchObject({ tags: [...tags, boundary] });
  } finally {
    await request.delete(`${base}/notes/${note.id}`, { headers: AUTH });
  }
});

test('04 · 定稿请求在途时仅当前报告只读，切走切回来仍受保护', async ({ page, request }) => {
  const first = await draftReport(request, '2031-05-22', '待定稿 T83', '初始草稿');
  const other = await draftReport(request, '2031-05-23', '另一份 T84', '今日工作');
  const url = `${base}/reports/${first.id}`;
  const posted = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route(
    `${url}/finalize`,
    async (route) => {
      posted.resolve();
      await release.promise;
      await route.continue();
    },
    { times: 1 },
  );
  try {
    await page.goto('/workbench');
    await button(page, '报告').click();
    await page.getByRole('button', { name: /待定稿 T83/ }).click();
    await button(page, '编辑').click();
    const body = page.getByRole('textbox', { name: '报告正文' });
    try {
      await body.fill('确认金额 A');
      await choose(page, '标记定稿');
      await posted.promise;
      await body.press('End');
      await page.keyboard.type('B');
      await expect(body).toHaveValue('确认金额 A');
      await expect(body).not.toBeEditable();
      await page.getByRole('button', { name: /另一份 T84/ }).click();
      await button(page, '编辑').click();
      await expect(body).toBeEditable();
      await body.fill('独立修订');
      await page.getByRole('button', { name: /待定稿 T83/ }).click();
      await button(page, '笔记').click();
      await button(page, '报告').click();
      await button(page, '编辑').click();
      await expect(body).toHaveValue('确认金额 A');
      await expect(body).not.toBeEditable();
    } finally {
      release.resolve();
    }
    // 在途时按钮显示「预览」，textarea 仍含相同文字。等选中报告真正转为定稿再读库。
    const row = page.getByRole('button', { name: /待定稿 T83/, pressed: true });
    await expect(row.getByText('定稿', { exact: true })).toBeVisible();
    await expect(body).toHaveCount(0);
    await expect(button(page, '编辑')).toHaveCount(0);
    await expect(page.getByText('确认金额 A', { exact: true })).toBeVisible();
    const read = async (id: string) =>
      workbenchReportSchema.parse(await (await request.get(`${base}/reports/${id}`, { headers: AUTH })).json());
    expect(await read(first.id)).toMatchObject({ status: WorkbenchReportStatus.Finalized, content: '确认金额 A' });
    await expect.poll(() => read(other.id)).toMatchObject({ status: WorkbenchReportStatus.Draft, content: '独立修订' });
  } finally {
    await request.delete(url, { headers: AUTH });
    await request.delete(`${base}/reports/${other.id}`, { headers: AUTH });
  }
});

test('04 · 外部定稿只展示和复制已确认的正文，本地改动仍可取回', async ({ page, request }, info) => {
  const draft = await draftReport(request, '2031-05-24', '异地复核 F32', '**已核验 A**');
  const url = `${base}/reports/${draft.id}`;
  const sent = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  try {
    await page.goto('/workbench');
    await button(page, '报告').click();
    await page.getByRole('button', { name: /异地复核 F32/ }).click();
    await button(page, '编辑').click();
    await page.route(
      url,
      async (route) => {
        sent.resolve();
        await release.promise;
        await route.continue();
      },
      { times: 1 },
    );
    const rejected = page.waitForResponse((res) => res.url() === url && res.request().method() === 'PATCH');
    try {
      const body = page.getByRole('textbox', { name: '报告正文' });
      await body.fill('本地暂记 B');
      await body.press('Tab');
      await sent.promise;
      await expect(
        await request.post(`${url}/finalize`, { headers: AUTH, data: { updatedAt: draft.updatedAt } }),
      ).toBeOK();
    } finally {
      release.resolve();
    }
    expect((await rejected).status()).toBe(409);
    await expect(button(page, '编辑')).toHaveCount(0);
    await expect(page.getByText('已核验 A', { exact: true })).toBeVisible();
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    const copied = () => page.evaluate(() => navigator.clipboard.readText());
    await button(page, '复制发群').click();
    await expect.poll(copied).toBe('已核验 A');
    await choose(page, '复制 Markdown');
    await expect.poll(copied).toBe('**已核验 A**');
    await button(page, '笔记').click();
    await button(page, '报告').click();
    await page.getByText('查看未写入定稿的内容', { exact: true }).click();
    const local = page.getByRole('textbox', { name: '未保存的本地正文' });
    await expect(local).toHaveValue('本地暂记 B');
    await expect(local).not.toBeEditable();
    await expect(page.getByText('已核验 A', { exact: true })).toBeVisible();
    await page.screenshot({ path: info.outputPath('report-finalized-local.png'), animations: 'disabled' });
    await choose(page, '退回为草稿');
    await expect(page.getByRole('alert')).toContainText('外部已更新');
    await page.getByText('查看最新内容', { exact: true }).click();
    await expect(page.getByText('**已核验 A**', { exact: true })).toBeVisible();
    await button(page, '保存当前稿').click();
    await expect
      .poll(async () => workbenchReportSchema.parse(await (await request.get(url, { headers: AUTH })).json()))
      .toMatchObject({ status: WorkbenchReportStatus.Draft, content: '本地暂记 B' });
  } finally {
    await request.delete(url, { headers: AUTH });
  }
});
