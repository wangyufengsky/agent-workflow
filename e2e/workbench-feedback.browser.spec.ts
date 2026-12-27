import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  exportWorkbenchMarkdownOp,
  previewWorkbenchExportOp,
  settingsSchema,
  ThemeId,
  WorkbenchReportKind,
  workbenchReportSchema,
  workbenchTemplateSchema,
} from '@aw/shared';
import { type APIRequestContext, expect, type Locator, type Page } from '@playwright/test';
import { test } from './assistant-fixtures.ts';
import { API_BASE, AUTH } from './env.ts';
import { createProject, MIN_WINDOW, newConversation, patchSettings } from './helpers.ts';

const base = `${API_BASE}/workbench`;
const markdown = '## 退款联调\n\n**暂缓上线**\n\n> 等待 `R71` 回执';
const plain = '退款联调\n\n暂缓上线\n\n等待 R71 回执';
const previous = '原剪贴板 · QA-37';
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const success = (page: Page) => page.getByText(/^已复制/);
const failure = (scope: Page | Locator) => scope.getByText(/无法写入剪贴板|复制失败/);

// 只控制本次浏览器的写入时机和权限。成功路径和最终检查均使用真实剪贴板。
async function clipboard(page: Page) {
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const state = await page.evaluateHandle(async (original) => {
    const native = navigator.clipboard;
    await native.writeText(original);
    const writes: string[] = [];
    const nativeWrites: Promise<void>[] = [];
    const completed: string[] = [];
    const rejected: string[] = [];
    window.addEventListener('unhandledrejection', (event) => rejected.push(String(event.reason)));
    const gate = Promise.withResolvers<void>();
    return {
      writes,
      completed,
      drain: () => Promise.all(nativeWrites),
      rejected,
      // Windows 系统剪贴板读回 CRLF。只在读回时统一换行，写入参数和完成顺序仍逐字核对。
      read: async () => (await native.readText()).replaceAll('\r\n', '\n'),
      release: gate.resolve,
      set: (mode: 'delay' | 'deny' | 'missing' | 'allow') => {
        const writeText = async (text: string) => {
          writes.push(text);
          if (mode === 'delay') await gate.promise;
          if (mode === 'deny') throw new DOMException('Permission denied', 'NotAllowedError');
          const writing = native.writeText(text);
          nativeWrites.push(writing);
          await writing;
          completed.push(text);
        };
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: mode === 'missing' ? undefined : { writeText },
        });
      },
    };
  }, previous);
  return {
    set: (mode: 'delay' | 'deny' | 'missing' | 'allow') => state.evaluate((s, m) => s.set(m), mode),
    release: () => state.evaluate((s) => s.release()),
    writes: () => state.evaluate((s) => s.writes),
    completed: () => state.evaluate((s) => s.completed),
    drain: () => state.evaluate((s) => s.drain()),
    read: () => state.evaluate((s) => s.read()),
    check: async () => {
      expect(await state.evaluate((s) => s.rejected)).toEqual([]);
      expect(errors).toEqual([]);
    },
  };
}

// 共享后台按测试清理，只登记本例创建的 ID。进入页面或申请剪贴板权限时也可能失败。
const createdReports = new Set<string>();
function createdReport(value: unknown) {
  const report = workbenchReportSchema.parse(value);
  createdReports.add(report.id);
  return report;
}

test.afterEach(async ({ request }) => {
  const ids = [...createdReports];
  createdReports.clear();
  for (const id of ids) await expect(await request.delete(`${base}/reports/${id}`, { headers: AUTH })).toBeOK();
});

async function open(page: Page, request: APIRequestContext, theme: ThemeId, date: string, templateId?: string) {
  await createProject(request, null);
  await patchSettings(request, { 'ui.theme': theme });
  await page.setViewportSize(MIN_WINDOW);
  await page.clock.setFixedTime(new Date(`${date}T12:00:00`));
  const response = await request.post(`${base}/reports/draft`, {
    headers: AUTH,
    data: {
      kind: WorkbenchReportKind.Daily,
      periodStart: date,
      periodEnd: date,
      templateId,
      title: '退款核验 R71',
      content: markdown,
    },
  });
  await expect(response).toBeOK();
  const report = createdReport(await response.json());
  await page.goto('/workbench');
  await expect(page.getByText('暂缓上线', { exact: true })).toBeVisible();
  return { date, url: `${base}/reports/${report.id}`, clip: await clipboard(page) };
}

test('12 · 今日卡延迟写入，切到报告复制 Markdown 后剪贴板最终保留后一次内容', async ({ page, request }) => {
  const { clip } = await open(page, request, ThemeId.Codex, '2036-08-11');
  try {
    await clip.set('delay');
    await button(page, '复制发群').press('Enter');
    await expect.poll(clip.writes).toEqual([plain]);
    await button(page, '查看报告').click();
    await expect(button(page, '编辑')).toBeVisible();
    await clip.set('allow');
    const trigger = button(page, '报告操作');
    await expect(trigger).toHaveAttribute('title', '报告操作');
    await trigger.press('Enter');
    await page.getByRole('menuitem', { name: '复制 Markdown' }).press('Enter');
    await expect(page.getByRole('status').filter({ hasText: /正在复制|已复制/ })).toHaveCount(1);
    // 等已启动的原生写入完成，再放行第一份，避免用计时器碰运气。
    await clip.drain();
    expect.soft(await clip.read()).toBe(previous);
    expect.soft(await success(page).count()).toBe(0);
    await clip.release();
    await expect.poll(clip.completed).toHaveLength(2);
    expect.soft(await clip.read()).toBe(markdown);
    expect(await clip.completed()).toEqual([plain, markdown]);
    await expect(success(page)).toHaveText('已复制 Markdown');
    await expect(trigger).toBeFocused();
    await clip.check();
  } finally {
    if (!page.isClosed()) await clip.release();
  }
});

test('12 · 导出窗口排队复制遇权限拒绝只提示该次失败，关闭后不再冒出旧成功', async ({ page, request }) => {
  const { clip } = await open(page, request, ThemeId.Codex, '2036-08-12');
  try {
    await clip.set('delay');
    await button(page, '复制发群').press('Enter');
    await expect.poll(clip.writes).toEqual([plain]);
    await button(page, '工作台操作').click();
    await page.getByRole('menuitem', { name: '导出 Markdown' }).click();
    const dialog = page.getByRole('dialog', { name: /导出 Markdown/ });
    const preview = dialog.getByRole('textbox', { name: 'Markdown 预览' });
    await expect(preview).not.toHaveValue('');
    const file = await preview.inputValue();
    await clip.set('deny');
    await button(page, '复制当前内容').press('Enter');
    await expect(dialog.getByRole('status')).toBeVisible();
    expect.soft(await failure(dialog).count()).toBe(0);
    await clip.release();
    await expect(failure(dialog)).toHaveCount(1);
    await expect.poll(clip.completed).toEqual([plain]);
    expect(await clip.read()).toBe(plain);
    expect(await clip.writes()).toEqual([plain, file]);
    await expect(preview).toHaveValue(file);
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    expect(await success(page).count()).toBe(0);
    await clip.check();
  } finally {
    if (!page.isClosed()) await clip.release();
  }
});

test('12 · 今日卡等待写入完成才确认，拒绝后只提示一次并保留可选正文', async ({ page, request }, info) => {
  const { clip } = await open(page, request, ThemeId.Codex, '2036-08-13');
  try {
    await clip.set('delay');
    const copy = button(page, '复制发群');
    await copy.press('Enter');
    await expect.poll(clip.writes).toEqual([plain]);
    expect(await clip.read()).toBe(previous);
    await page.screenshot({ path: info.outputPath('today-pending-light.png'), animations: 'disabled' });
    expect(await success(page).count()).toBe(0);
    await clip.release();
    await expect(success(page)).toHaveCount(1);
    expect(await clip.read()).toBe(plain);
    await expect(copy).toBeFocused();
    await page.screenshot({ path: info.outputPath('today-copied-light.png'), animations: 'disabled' });

    await clip.set('deny');
    await copy.press('Enter');
    await expect(failure(page)).toBeInViewport({ ratio: 1 });
    expect(await success(page).count()).toBe(0);
    expect(await clip.read()).toBe(plain);
    await page.getByText('暂缓上线', { exact: true }).selectText();
    expect(await page.evaluate(() => window.getSelection()?.toString())).toBe('暂缓上线');
    await clip.check();
  } finally {
    if (!page.isClosed()) await clip.release();
  }
});

test('12、6A · 报告保存失败仍能选择原文，复制用当前编辑稿，菜单键盘焦点可继续', async ({ page, request }, info) => {
  const { url, clip } = await open(page, request, ThemeId.Dracula, '2036-08-14');
  await button(page, '查看报告').click();
  await button(page, '编辑').click();
  const editor = page.getByRole('textbox', { name: '报告正文' });
  const current = '**人工结论**\n\n请勿发群';
  await page.route(url, (route) => (route.request().method() === 'PATCH' ? route.abort() : route.continue()));
  await editor.fill(current);
  await editor.press('Tab');
  const alert = page.getByRole('alert').filter({ hasText: '保存失败' });
  await expect(alert).toBeInViewport({ ratio: 1 });
  await clip.set('deny');
  const trigger = button(page, '报告操作');
  const copyMarkdown = async () => {
    await trigger.press('Enter');
    await page.keyboard.press('ArrowDown');
    await expect(page.getByRole('menuitem', { name: '复制 Markdown' })).toBeFocused();
    await page.keyboard.press('Enter');
  };
  await copyMarkdown();
  await expect(trigger).toBeFocused();
  await expect(failure(page)).toBeInViewport({ ratio: 1 });
  expect(await success(page).count()).toBe(0);
  expect(await clip.writes()).toEqual([current]);
  expect(await clip.read()).toBe(previous);
  await expect(alert).toBeInViewport({ ratio: 1 });
  await editor.press('ControlOrMeta+a');
  expect(await editor.evaluate((el: HTMLTextAreaElement) => el.value.slice(el.selectionStart, el.selectionEnd))).toBe(
    current,
  );
  await page.screenshot({ path: info.outputPath('report-errors-dark.png'), animations: 'disabled' });
  await patchSettings(request, { 'ui.theme': ThemeId.Codex });
  await expect(page.locator('html')).toHaveAttribute('data-theme', ThemeId.Codex);
  await expect(editor).toBeFocused();
  await expect(alert).toBeInViewport({ ratio: 1 });
  await expect(failure(page)).toBeInViewport({ ratio: 1 });
  await page.screenshot({ path: info.outputPath('report-errors-light.png'), animations: 'disabled' });

  await clip.set('allow');
  await copyMarkdown();
  await expect(success(page)).toHaveCount(1);
  expect(await clip.read()).toBe(current);
  await button(page, '复制发群').press('Enter');
  await expect.poll(clip.read).toBe('人工结论\n\n请勿发群');
  await expect(page.getByRole('status').filter({ hasText: '已复制纯文本' })).toHaveCount(1);
  expect(await success(page).count()).toBe(1);
  await expect(failure(page)).toHaveCount(0);
  await expect(alert).toBeVisible();
  await expect(editor).toHaveValue(current);
  await clip.check();
});

test('12 · 导出预览中剪贴板不可用，提示留在窗口内，恢复后复制所选文件含元数据', async ({ page, request }, info) => {
  const { date, clip } = await open(page, request, ThemeId.Codex, '2036-08-15');
  try {
    // 先放一份不同的工作志，避免总是复制列表首项也能通过。
    const other = '2036-08-20';
    await expect(
      await request.post(`${base}/journals/${other}/append`, { headers: AUTH, data: { content: '其他工作志 J72' } }),
    ).toBeOK();
    await clip.set('missing');
    const preview = page.waitForResponse(`${base}/export/preview`);
    const dialog = await openExport(page);
    const { files } = previewWorkbenchExportOp.output.parse(await (await preview).json());
    const file = files.find((f) => f.path.includes(date) && f.content.includes(markdown));
    if (!file) throw new Error('缺少刚建立的日报文件');
    await expect(dialog).toBeInViewport({ ratio: 0.99 });
    const selected = dialog.getByRole('button', { name: file.path, exact: true });
    const journal = dialog.getByRole('button', { name: `journals/${other}.md`, exact: true });
    await journal.press('Enter');
    await selected.press('Enter');
    const body = dialog.getByRole('textbox', { name: 'Markdown 预览' });
    await expect(body).toHaveValue(file.content);
    const copy = button(page, '复制当前内容');
    await copy.press('Enter');
    await expect(failure(dialog)).toBeInViewport({ ratio: 1 });
    expect(await success(page).count()).toBe(0);
    expect(await clip.read()).toBe(previous);
    await body.press('ControlOrMeta+a');
    expect(await body.evaluate((el: HTMLTextAreaElement) => el.value.slice(el.selectionStart, el.selectionEnd))).toBe(
      file.content,
    );
    await page.screenshot({ path: info.outputPath('export-missing-light.png'), animations: 'disabled' });
    await journal.press('Enter');
    await expect(body).toHaveValue(/其他工作志 J72/);
    await expect(failure(dialog)).toHaveCount(0);
    const otherContent = await body.inputValue();
    await clip.set('delay');
    await copy.press('Enter');
    await expect.poll(clip.writes).toEqual([otherContent]);
    await selected.press('Enter');
    await expect(body).toHaveValue(file.content);
    expect(await failure(dialog).count()).toBe(0);
    await clip.set('allow');
    await copy.press('Enter');
    await expect(dialog.getByRole('status')).toBeVisible();
    await clip.drain();
    expect.soft(await clip.read()).toBe(previous);
    await clip.release();
    await expect.poll(clip.completed).toHaveLength(2);
    await expect(dialog.getByText(/^已复制/)).toBeVisible();
    expect(await success(page).count()).toBe(1);
    expect(await clip.read()).toBe(file.content);
    await expect(failure(page)).toHaveCount(0);
    await clip.check();
  } finally {
    if (!page.isClosed()) await clip.release();
  }
});

test('6A · 整理日报期间切到笔记并在助手输入，后台完成不夺焦点、不遮挡附件', async ({ page, request }, info) => {
  const day = '2036-08-21';
  const url = `${base}/reports/generate`;
  const sent = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await createProject(request, null);
  await patchSettings(request, { 'ui.theme': ThemeId.Dracula });
  await page.clock.setFixedTime(new Date(`${day}T12:00:00`));
  await page.setViewportSize(MIN_WINDOW);
  await expect(
    await request.post(`${base}/journals/${day}/append`, { headers: AUTH, data: { content: plain } }),
  ).toBeOK();
  const text = JSON.stringify({
    title: '联调日报 R71',
    content: plain,
    evidenceKeys: [`journal:${day}`],
    tomorrowSuggestions: [],
  });
  await expect(
    await request.post(`${API_BASE}/dev/fake-opencode/scripts`, {
      headers: AUTH,
      data: { match: { title: 'Workbench report draft' }, steps: [{ type: 'text', text }] },
    }),
  ).toBeOK();
  await page.goto('/workbench');
  await expect(page.getByPlaceholder('随手记下今天的进展')).toHaveValue(plain);
  await page.route(url, async (route) => {
    sent.resolve();
    await release.promise;
    await route.continue();
  });
  const response = page.waitForResponse(url).then(async (res) => createdReport(await res.json()));
  await button(page, '整理日报').press('Enter');
  await sent.promise;
  try {
    await expect(button(page, '整理中…')).toBeDisabled();
    await button(page, '笔记').press('Enter');
    await expect(button(page, '新建笔记')).toBeEnabled();
    await button(page, '主 Agent').press('Enter');
    const panel = page.getByRole('complementary', { name: '应用助手' });
    await newConversation(panel);
    await panel
      .locator('input[type=file]')
      .setInputFiles({ name: '核对 R71.txt', mimeType: 'text/plain', buffer: Buffer.from(plain) });
    const file = button(page, '查看 核对 R71.txt');
    await expect(file).toBeVisible();
    const editor = panel.getByLabel('发给助手的消息');
    const draft = '暂不发送，等回执。';
    await editor.fill(draft);
    release.resolve();
    const report = await response;
    await expect(editor).toBeFocused();
    await expect(editor).toHaveValue(draft);
    await expect(file).toBeInViewport({ ratio: 1 });
    await file.click({ trial: true });
    await expect(page.getByPlaceholder('搜索全部笔记')).toBeVisible();
    await page.keyboard.insertText(' R71');
    await expect(editor).toHaveValue(`${draft} R71`);
    expect(await page.getByText(/^(已保存|已生成)/).count()).toBe(0);
    await page.screenshot({ path: info.outputPath('background-dark.png'), animations: 'disabled' });
    expect(report.content).toBe(plain);
  } finally {
    release.resolve();
    await response;
  }
});

test('12 · 同日同正文的两份文件可辨认，切换时反馈不串到另一份，删除后不改选', async ({ page, request }, info) => {
  const { date, clip } = await open(page, request, ThemeId.Dracula, '2036-08-16');
  const another = await request.post(`${base}/reports/draft`, {
    headers: AUTH,
    data: {
      kind: WorkbenchReportKind.Daily,
      periodStart: date,
      periodEnd: date,
      title: '退款核验复核 R72',
      content: markdown,
    },
  });
  await expect(another).toBeOK();
  const report = createdReport(await another.json());
  const secondUrl = `${base}/reports/${report.id}`;
  try {
    // 让两行文件名位于可滚动列表末尾，键盘选中的整行也要留在窗口内。
    for (let i = 1; i <= 8; i++) {
      await expect(
        await request.post(`${base}/journals/2036-09-0${i}/append`, {
          headers: AUTH,
          data: { content: `交接记录 ${i}` },
        }),
      ).toBeOK();
    }
    const preview = async () => {
      const response = page.waitForResponse(`${base}/export/preview`);
      await openExport(page);
      return previewWorkbenchExportOp.output.parse(await (await response).json()).files;
    };
    const files = (await preview()).filter((file) => file.path.includes(date) && file.content.includes(markdown));
    expect(files).toHaveLength(2);
    const second = files.find((file) => file.path.includes(report.id.slice(0, 6)));
    const first = files.find((file) => file !== second);
    if (!first || !second) throw new Error('缺少两份日报');
    expect(first.content).toBe(second.content);
    const dialog = page.getByRole('dialog', { name: '导出 Markdown' });
    const one = dialog.getByRole('button', { name: first.path, exact: true });
    const two = dialog.getByRole('button', { name: second.path, exact: true });
    const body = dialog.getByRole('textbox', { name: 'Markdown 预览' });
    const copy = button(page, '复制当前内容');
    await one.press('Enter');
    await expect(body).toHaveValue(first.content);
    await expect(one).toHaveAttribute('aria-pressed', 'true');
    expect(await one.evaluate(({ parentElement: list }) => list && list.scrollHeight > list.clientHeight)).toBe(true);
    await expect(one).toBeInViewport({ ratio: 1 });
    expect(await one.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath('same-files-dark.png'), animations: 'disabled' });
    await clip.set('deny');
    await copy.press('Enter');
    await expect(failure(dialog)).toBeVisible();
    await two.press('Enter');
    await expect(body).toHaveValue(second.content);
    await expect(failure(dialog)).toHaveCount(0);
    await expect(two).toBeFocused();
    await expect(two).toHaveAttribute('aria-pressed', 'true');
    await expect(two).toBeInViewport({ ratio: 1 });
    await patchSettings(request, { 'ui.theme': ThemeId.Codex });
    await expect(page.locator('html')).toHaveAttribute('data-theme', ThemeId.Codex);
    await expect(two).toBeFocused();
    expect(await two.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath('same-files-light.png'), animations: 'disabled' });
    await clip.set('delay');
    await copy.press('Enter');
    await expect(dialog.getByText('正在复制…')).toBeVisible();
    await one.press('Enter');
    await expect(dialog.getByRole('status')).toHaveCount(0);
    await clip.release();
    await expect.poll(clip.completed).toEqual([second.content]);
    await two.press('Enter');
    await expect(dialog.getByRole('status')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(await request.delete(secondUrl, { headers: AUTH })).toBeOK();
    createdReports.delete(report.id);
    await preview();
    await expect(two).toHaveCount(0);
    await expect(body).toHaveValue('');
    await expect(copy).toBeDisabled();
    await expect(button(page, '下载 .md')).toBeDisabled();
    await expect(dialog.getByText(/所选文件已不存在/)).toBeInViewport({ ratio: 1 });
    await page.screenshot({ path: info.outputPath('deleted-light.png'), animations: 'disabled' });
    await one.press('Enter');
    await clip.set('allow');
    await copy.press('Enter');
    await expect(dialog.getByText(/^已复制/)).toBeVisible();
    expect(await clip.read()).toBe(first.content);
    await clip.check();
  } finally {
    if (!page.isClosed()) await clip.release();
  }
});

async function openExport(page: Page) {
  await button(page, '工作台操作').press('Enter');
  await page.keyboard.press('End');
  await expect(page.getByRole('menuitem', { name: '导出 Markdown' })).toBeFocused();
  await page.keyboard.press('Enter');
  return page.getByRole('dialog', { name: '导出 Markdown' });
}

test('12 · 导出预览刷新失败时不复制旧文件，可在窗口内重试', async ({ page, request }, info) => {
  await open(page, request, ThemeId.Codex, '2036-08-17');
  const dialog = await openExport(page);
  const body = dialog.getByRole('textbox', { name: 'Markdown 预览' });
  await expect(body).toHaveValue(/source: agent-workflow/);
  const before = await body.inputValue();
  const submit = button(page, '导出到目录');
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  const release = Promise.withResolvers<void>();
  await page.route(
    `${base}/export/preview`,
    async (route) => {
      await release.promise;
      await route.abort();
    },
    { times: 1 },
  );
  try {
    await openExport(page);
    await expect(body).toHaveValue(before);
    await expect(dialog.getByRole('status')).toContainText('正在更新预览');
    await expect(dialog.getByRole('status')).toBeInViewport({ ratio: 1 });
    await dialog.getByPlaceholder(/目标绝对目录/).fill('/tmp/aw59-md-preview');
    await dialog.getByRole('checkbox', { name: '覆盖已有同名文件' }).check();
    await expect(submit).toBeDisabled();
    await page.screenshot({ path: info.outputPath('preview-updating.png'), animations: 'disabled' });
    await expect(button(page, '复制当前内容')).toBeDisabled();
    await expect(button(page, '下载 .md')).toBeDisabled();
  } finally {
    release.resolve();
  }
  const alert = dialog.getByRole('alert');
  await expect(alert).toContainText('无法连接后台服务');
  await expect(dialog.getByText(/正在更新预览/)).toHaveCount(0);
  await expect(alert).toBeInViewport({ ratio: 1 });
  await expect(button(page, '复制当前内容')).toBeDisabled();
  await expect(button(page, '下载 .md')).toBeDisabled();
  await expect(submit).toBeDisabled();
  await page.screenshot({ path: info.outputPath('preview-failed-light.png'), animations: 'disabled' });
  await alert.getByRole('button', { name: '重试' }).press('Enter');
  await expect(alert).toHaveCount(0);
  await expect(body).toHaveValue(before);
  await expect(submit).toBeEnabled();
  await expect(button(page, '复制当前内容')).toBeEnabled();
});

test('12 · 导出目录误填为文件时保留预览与路径，改正后可导出', async ({ page, request }, info) => {
  await open(page, request, ThemeId.Dracula, '2036-08-18');
  const blocked = info.outputPath('blocked.md');
  writeFileSync(blocked, '原文件内容');
  const dialog = await openExport(page);
  const body = dialog.getByRole('textbox', { name: 'Markdown 预览' });
  await expect(body).toHaveValue(/source: agent-workflow/);
  const preview = await body.inputValue();
  const target = dialog.getByPlaceholder(/目标绝对目录/);
  await target.fill(blocked);
  const submit = button(page, '导出到目录');
  const endpoint = `${base}/export/markdown`;
  const failed = page.waitForResponse(endpoint);
  await submit.press('Enter');
  expect((await failed).ok()).toBe(false);
  const alert = dialog.getByRole('alert');
  await expect(alert).toContainText('导出失败');
  await expect(alert).toBeInViewport({ ratio: 1 });
  await expect(target).toHaveValue(blocked);
  await expect(body).toHaveValue(preview);
  await expect(dialog.getByText('技术详情')).toBeVisible();
  expect(readFileSync(blocked, 'utf8')).toBe('原文件内容');
  await page.screenshot({ path: info.outputPath('directory-failed-dark.png'), animations: 'disabled' });
  const folder = info.outputPath('archive');
  await target.fill(folder);
  await expect(alert).toHaveCount(0);
  const saved = page.waitForResponse(endpoint);
  await submit.press('Enter');
  const response = await saved;
  expect(response.ok()).toBe(true);
  const [written] = exportWorkbenchMarkdownOp.output.parse(await response.json()).written;
  if (!written) throw new Error('目录中缺少导出的文件');
  expect(readFileSync(join(folder, written), 'utf8')).toBe(preview);
});

test('6A · 长模板名和复制失败同时出现时，报告正文与操作菜单仍可见', async ({ page, request }, info) => {
  const name = '跨境商户退款账务清算与支付渠道对账联调'.repeat(3);
  const result = await request.post(`${base}/templates/upsert`, {
    headers: AUTH,
    data: { name, kind: WorkbenchReportKind.Daily, sections: ['进展', '风险'] },
  });
  await expect(result).toBeOK();
  const template = workbenchTemplateSchema.parse(await result.json());
  try {
    const { clip } = await open(page, request, ThemeId.Dracula, '2036-08-19', template.id);
    await button(page, '查看报告').click();
    const select = page.getByRole('combobox', { name: '报告模板' });
    await expect(select).toHaveValue(template.id);
    await expect(select).toHaveAttribute('title', name);
    const trigger = button(page, '报告操作');
    await expect(trigger).toBeInViewport({ ratio: 1 });
    await clip.set('deny');
    await button(page, '复制发群').press('Enter');
    await expect(failure(page)).toBeInViewport({ ratio: 1 });
    await page.setViewportSize({ width: 700, height: 520 });
    await expect(select).toBeInViewport({ ratio: 1 });
    await expect(trigger).toBeInViewport({ ratio: 1 });
    await expect(failure(page)).toBeInViewport({ ratio: 1 });
    await expect(page.getByText('暂缓上线', { exact: true })).toBeInViewport({ ratio: 1 });
    await trigger.press('Enter');
    await expect(page.getByRole('menu', { name: '报告操作' })).toBeInViewport({ ratio: 1 });
    await page.keyboard.press('Escape');
    await expect(trigger).toBeFocused();
    expect(await clip.read()).toBe(previous);
    await clip.check();
    await page.screenshot({ path: info.outputPath('report-long-template.png'), animations: 'disabled' });
  } finally {
    await expect(await request.delete(`${base}/templates/${template.id}`, { headers: AUTH })).toBeOK();
  }
});

async function openTemplates(page: Page) {
  await button(page, '工作台操作').click();
  await page.getByRole('menuitem', { name: '模板与定时' }).click();
  return page.getByRole('dialog', { name: '模板与定时' });
}

test('6A · 定时写入失败仍按实际开关显示，错误留在原处', async ({ page, request }, info) => {
  await createProject(request, null);
  const url = `${API_BASE}/settings`;
  const read = async () => settingsSchema.parse(await (await request.get(url, { headers: AUTH })).json());
  const original = (await read())['workbench.scheduleWeekly'];
  await patchSettings(request, { 'ui.theme': ThemeId.Codex });
  await page.setViewportSize(MIN_WINDOW);
  await page.goto('/workbench');
  const dialog = await openTemplates(page);
  await button(page, '定时整理').click();
  const weekly = dialog.getByRole('switch', { name: '自动草拟周报' });
  const received = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route(
    url,
    async (route) => {
      if (route.request().method() !== 'PATCH') return route.continue();
      received.resolve();
      await release.promise;
      await route.abort();
    },
    { times: 1 },
  );
  try {
    await weekly.click();
    await received.promise;
    await expect(weekly).toBeDisabled();
    await expect(dialog.getByLabel('自动草拟周报模板', { exact: true })).toBeDisabled();
    await expect(dialog.getByLabel('自动草拟周报时间', { exact: true })).toBeDisabled();
    await expect(weekly).toBeChecked({ checked: original.enabled });
  } finally {
    release.resolve();
  }
  await expect(dialog.getByRole('alert')).toBeInViewport({ ratio: 1 });
  await expect(weekly).toBeEnabled();
  await expect(weekly).toBeChecked({ checked: original.enabled });
  await expect(page.getByText('已保存', { exact: true })).toBeHidden();
  expect((await read())['workbench.scheduleWeekly']).toEqual(original);
  await page.screenshot({ path: info.outputPath('schedule-rejected.png'), animations: 'disabled' });

  // 改完小时继续改分钟，前一次响应不能带走输入焦点，也不能回写旧时间。
  const time = dialog.getByLabel('自动草拟周报时间', { exact: true });
  const sent = Promise.withResolvers<void>();
  const allow = Promise.withResolvers<void>();
  const changes: string[] = [];
  await page.route(url, async (route) => {
    if (route.request().method() !== 'PATCH') return route.continue();
    changes.push(route.request().postDataJSON()['workbench.scheduleWeekly'].time);
    if (changes.length === 1) {
      sent.resolve();
      await allow.promise;
    }
    await route.continue();
  });
  try {
    try {
      await time.fill('16:00');
      await sent.promise;
      await expect(time).toBeFocused();
      await time.fill('16:35');
      await expect(time).toBeFocused();
      await expect(time).toHaveValue('16:35');
      await expect(weekly).toBeDisabled();
      expect(changes).toEqual(['16:00']);
    } finally {
      allow.resolve();
    }
    await expect(weekly).toBeEnabled();
    await expect(time).toHaveValue('16:35');
    await expect(time).toBeFocused();
    await expect(dialog.getByRole('alert')).toBeHidden();
    expect(changes).toEqual(['16:00', '16:35']);
    expect((await read())['workbench.scheduleWeekly']).toEqual({ ...original, time: '16:35' });
  } finally {
    await patchSettings(request, { 'workbench.scheduleWeekly': original });
  }
});

test('6A · 长模板名不挤掉操作，修改和删除失败保留当前模板与输入', async ({ page, request }, info) => {
  await createProject(request, null);
  const name = 'R85'.repeat(26);
  const res = await request.post(`${base}/templates/upsert`, {
    headers: AUTH,
    data: { name, kind: WorkbenchReportKind.Daily, sections: ['核对进度'] },
  });
  await expect(res).toBeOK();
  const template = workbenchTemplateSchema.parse(await res.json());
  const url = `${base}/templates/${template.id}`;
  try {
    await patchSettings(request, { 'ui.theme': ThemeId.Dracula });
    await page.setViewportSize(MIN_WINDOW);
    await page.goto('/workbench');
    const dialog = await openTemplates(page);
    await dialog.getByRole('button', { name: new RegExp(name) }).click();
    const field = dialog.getByRole('textbox', { name: '名称' });
    const remove = dialog.getByRole('button', { name: '删除', exact: true });
    await expect(field).toHaveValue(name);
    await expect(remove).toBeInViewport({ ratio: 1 });
    expect(await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
    await field.fill('暂缓对外同步 R85');
    await page.route(url, (route) => route.abort(), { times: 1 });
    await remove.click();
    const alert = dialog.getByRole('alert');
    await expect(alert).toBeInViewport({ ratio: 1 });
    await expect(field).toHaveValue('暂缓对外同步 R85');
    await page.route(`${base}/templates/upsert`, (route) => route.abort(), { times: 1 });
    const save = dialog.getByRole('button', { name: '保存', exact: true });
    const rejected = page.waitForEvent('requestfailed', (r) => r.url().endsWith('/templates/upsert'));
    await save.click();
    await rejected;
    await expect(alert).toBeInViewport({ ratio: 1 });
    await expect(field).toHaveValue('暂缓对外同步 R85');
    await expect(page.getByText('已保存', { exact: true })).toBeHidden();
    await page.screenshot({ path: info.outputPath('template-rejected.png'), animations: 'disabled' });
    // 在服务端真正写入前暂停，避免列表已经通过事件流刷新。
    const sent = Promise.withResolvers<void>();
    const allow = Promise.withResolvers<void>();
    await page.route(
      `${base}/templates/upsert`,
      async (route) => {
        sent.resolve();
        await allow.promise;
        await route.continue();
      },
      { times: 1 },
    );
    try {
      await save.click();
      await sent.promise;
      await field.fill('只对沙箱开放 R86');
      await expect(dialog.getByRole('button', { name: /标准研发日报/ })).toBeDisabled();
      await expect(save).toBeDisabled();
    } finally {
      allow.resolve();
    }
    await expect(alert).toBeHidden();
    await expect(save).toBeEnabled();
    await expect(dialog.getByRole('button', { name: /暂缓对外同步 R85/ })).toBeVisible();
    await expect(field).toHaveValue('只对沙箱开放 R86');
    await expect(field).toBeFocused();
    const list = await request.get(`${base}/templates`, { headers: AUTH });
    expect((await list.json()).items).toContainEqual(
      expect.objectContaining({ id: template.id, name: '暂缓对外同步 R85' }),
    );
  } finally {
    await patchSettings(request, { 'ui.theme': ThemeId.Codex });
    await expect(await request.delete(url, { headers: AUTH })).toBeOK();
  }
});

test('6A · 定时写入跨页未完成时，返回工作台不会用旧模板改写时间', async ({ page, request }) => {
  await createProject(request, null);
  const url = `${API_BASE}/settings`;
  const read = async () =>
    settingsSchema.parse(await (await request.get(url, { headers: AUTH })).json())['workbench.scheduleWeekly'];
  const original = await read();
  await page.setViewportSize({ width: 1360, height: 850 });
  await page.goto('/workbench');
  const dialog = await openTemplates(page);
  await button(page, '定时整理').click();
  const choice = dialog.getByLabel('自动草拟周报模板', { exact: true });
  const time = dialog.getByLabel('自动草拟周报时间', { exact: true });
  const templateId = 'builtin-weekly-exec';
  await expect(choice).toHaveValue(original.templateId);
  expect(original.templateId).not.toEqual(templateId);
  const sent = Promise.withResolvers<void>();
  const allow = Promise.withResolvers<void>();
  await page.route(url, async (route) => {
    if (route.request().method() !== 'PATCH') return route.continue();
    sent.resolve();
    await allow.promise;
    await route.continue();
  });
  const reply = page.waitForResponse((r) => r.url() === url && r.request().method() === 'PATCH');
  try {
    try {
      await choice.selectOption(templateId);
      await sent.promise;
      await button(page, '完成').click();
      await page.getByRole('link', { name: '主页', exact: true }).click();
      await expect(button(page, '工作台操作')).toHaveCount(0);
      await page.getByRole('link', { name: /^今日工作台/ }).click();
      await openTemplates(page);
      await button(page, '定时整理').click();
      await expect(time).toBeDisabled();
      await expect(choice).toHaveValue(original.templateId);
    } finally {
      allow.resolve();
      expect((await reply).ok()).toBe(true);
    }
    await expect(time).toBeEnabled();
    await expect(choice).toHaveValue(templateId);
    expect(await read()).toEqual({ ...original, templateId });
  } finally {
    await patchSettings(request, { 'workbench.scheduleWeekly': original });
  }
});

test('6A · 模板列表读取失败可重试，后续刷新失败仍展示刚写入的模板', async ({ page, request }) => {
  await createProject(request, null);
  await page.setViewportSize(MIN_WINDOW);
  const url = `${base}/templates`;
  await page.route(url, (route) => route.abort());
  await page.goto('/workbench');
  const dialog = await openTemplates(page);
  const retry = dialog.getByRole('button', { name: '重试' });
  await expect(retry).toBeInViewport({ ratio: 1 });
  await page.unroute(url);
  await retry.click();
  await expect(dialog.getByRole('button', { name: /标准研发日报/ })).toBeVisible();
  await expect(dialog.getByRole('alert')).toBeHidden();

  await page.route(url, (route) => route.abort());
  const create = page.waitForResponse(`${url}/upsert`);
  await button(page, '空白新建').click();
  const template = workbenchTemplateSchema.parse(await (await create).json());
  try {
    const field = dialog.getByRole('textbox', { name: '名称' });
    await expect(retry).toBeVisible();
    await expect(field).toHaveValue(template.name);
    await field.fill('沙箱验证中 R87');
    const save = dialog.getByRole('button', { name: '保存', exact: true });
    const updated = page.waitForResponse(`${url}/upsert`);
    await save.click();
    expect((await updated).ok()).toBe(true);
    await expect(save).toBeEnabled();
    await expect(field).toHaveValue('沙箱验证中 R87');
    await expect(dialog.getByRole('button', { name: /沙箱验证中 R87/ })).toHaveAttribute('aria-pressed', 'true');
    await page.unroute(url);
    await retry.click();
    await expect(dialog.getByRole('alert')).toBeHidden();
    await expect(field).toHaveValue('沙箱验证中 R87');
    const list = await request.get(url, { headers: AUTH });
    expect((await list.json()).items).toContainEqual(
      expect.objectContaining({ id: template.id, name: '沙箱验证中 R87' }),
    );
  } finally {
    await expect(await request.delete(`${url}/${template.id}`, { headers: AUTH })).toBeOK();
  }
});
