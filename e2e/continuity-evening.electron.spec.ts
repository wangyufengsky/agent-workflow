import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BUILTIN_DAILY_STANDARD_TEMPLATE_ID,
  BUILTIN_WEEKLY_TECH_TEMPLATE_ID,
  createProjectOp,
  insightsSummaryOp,
  listWorkbenchReportsOp,
  listWorkbenchTodosOp,
  ThemeId,
  workbenchReportSchema,
  workbenchTodoSchema,
} from '@aw/shared';
import { expect, type Page, test } from '@playwright/test';
import { desktop } from './collaboration-desktop.ts';
import { collaborationModel } from './collaboration-model.ts';
import { createRepo } from './helpers.ts';

const existing = '复核原路退款 B28';
const later = '整理验收记录 T24';
const pending = '确认渠道开关 W73';
const fact = '联调失败，发布阻塞 C39';
const edit = '人工批注 M41，未上线，请勿发群。';
const latest = '退款重测仍然阻塞 D52';
const title = '退款日报 C39';
const weekly = '本周退款进展 D52';
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const day = (time: Date) =>
  [time.getFullYear(), String(time.getMonth() + 1).padStart(2, '0'), String(time.getDate()).padStart(2, '0')].join('-');
type Session = Awaited<ReturnType<typeof desktop>>;

// 本旅程两次冷启动沿用同一固定时区，使真实调度远离午夜、周界和夏令时切换。
const originalTZ = process.env.TZ;
test.afterEach(() => {
  if (originalTZ === undefined) delete process.env.TZ;
  else process.env.TZ = originalTZ;
});

test('59 收工和次日 · 人工修订保留，定时任务只生成周报，重启顺延仍沿用原待办', async ({ request }, info) => {
  test.setTimeout(300_000);
  const hour = new Date().getUTCHours();
  const timeZone = hour >= 6 && hour < 18 ? 'UTC' : 'Etc/GMT-12';
  process.env.TZ = timeZone;
  const root = mkdtempSync(join(tmpdir(), 'aw-continuity-evening-'));
  const data = join(root, 'profile');
  const date = day(new Date());
  const nextDay = new Date(`${date}T12:00:00`);
  nextDay.setDate(nextDay.getDate() + 1);
  const tomorrow = day(nextDay);
  let originalId = '';
  const documents: string[] = [];
  // 真实文档会话只拿到本轮输入的事实。检验凭证与服务端读回分开，未见来源时不生成测试答案。
  const model = collaborationModel({ projectId: '', workflowId: '' }, ({ messages }) => {
    const text = JSON.stringify(messages.findLast((item) => item.role === 'user')?.content);
    if (!text?.includes(fact)) return '未看到当天工作志';
    if (text.includes(latest)) {
      documents.push('weekly');
      return JSON.stringify({
        title: weekly,
        content: latest,
        evidenceKeys: [`journal:${date}`],
        tomorrowSuggestions: [],
      });
    }
    if (!originalId || !text.includes(existing) || !text.includes(originalId)) return '未看到原待办';
    documents.push('daily');
    return JSON.stringify({
      title,
      content: fact,
      evidenceKeys: [`journal:${date}`, `todo:${originalId}`],
      tomorrowSuggestions: [{ text: existing, todoId: originalId }, { text: later }],
    });
  });
  await new Promise<void>((resolve) => model.server.listen(0, '127.0.0.1', resolve));
  const address = model.server.address();
  if (!address || typeof address === 'string') throw new Error('Missing local model port');
  const open = () => desktop(root, data, `http://127.0.0.1:${address.port}`, request);
  const weekOf = async (s: Session) => {
    const { period } = insightsSummaryOp.output.parse(await s.read('/insights?period=week'));
    expect(period).toMatchObject({ timeZone, to: date });
    expect(await s.page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone)).toBe(timeZone);
    return period;
  };
  const todos = async (s: Session) => listWorkbenchTodosOp.output.parse(await s.read('/workbench/todos')).items;
  const reports = async (s: Session) => listWorkbenchReportsOp.output.parse(await s.read('/workbench/reports')).items;
  let current: Session | undefined;
  try {
    const first = await open();
    current = first;
    const { page, read, post, patch, app } = first;
    await expect(page.getByTestId('check-可用的模型')).toContainText('已就绪', { timeout: 60000 });
    const week = await weekOf(first);
    const sunday = new Date(`${week.from}T12:00:00`);
    sunday.setDate(sunday.getDate() + 6);
    const project = createProjectOp.output.parse(await (await post('/projects', { repoPath: createRepo() })).json());
    await patch(`/projects/${project.id}`, { name: '退款服务' });
    const make = async (name: string) =>
      workbenchTodoSchema.parse(
        await (await post('/workbench/todos/upsert', { date, title: name, projectId: project.id })).json(),
      );
    const original = await make(existing);
    originalId = original.id;
    const deferred = await make(pending);
    const journal = `/workbench/journals/${date}/append`;
    await post(journal, { content: fact });
    await patch('/settings', { 'ui.theme': ThemeId.Codex });
    await page.goto(`${first.origin}/`);
    await page.getByRole('link', { name: /^今日工作台/ }).click();
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(1024, 700));
    await expect(page.getByText(existing, { exact: true })).toBeVisible();
    const receipt = (path: string, method = 'POST') =>
      page.waitForResponse(
        (response) =>
          response.url() === `${first.origin}/api/v1/workbench/reports/${path}` &&
          response.request().method() === method,
        { timeout: 60000 },
      );
    const generating = receipt('generate');
    await button(page, '整理日报').click();
    const result = await generating;
    expect(result.status()).toBe(200);
    const generated = workbenchReportSchema.parse(await result.json());
    expect(generated).toMatchObject({
      kind: 'daily',
      title,
      periodStart: date,
      periodEnd: date,
      trigger: 'manual',
      content: fact,
      evidence: [
        { key: `journal:${date}`, summary: fact },
        { key: `todo:${originalId}`, title: existing, projectId: project.id },
      ],
      tomorrowSuggestions: [{ text: existing, todoId: originalId }, { text: later }],
      manuallyEdited: false,
      evidenceAt: expect.any(Number),
    });
    const id = generated.id;
    const readReport = async () => workbenchReportSchema.parse(await read(`/workbench/reports/${id}`));
    await button(page, '查看报告').click();
    await button(page, '编辑').click();
    const body = page.getByRole('textbox', { name: '报告正文' });
    await expect(body).toHaveValue(fact);
    const saving = receipt(id, 'PATCH');
    await body.press('ControlOrMeta+a');
    await body.press('ArrowRight');
    await page.keyboard.insertText(`\n\n${edit}`);
    await button(page, '预览').click();
    expect((await saving).status()).toBe(200);
    const manual = await readReport();
    expect(manual).toMatchObject({
      content: `${fact}\n\n${edit}`,
      manuallyEdited: true,
      evidenceAt: generated.evidenceAt,
      evidence: generated.evidence,
    });
    expect(await todos(first)).toHaveLength(2);
    const plan = page.getByRole('region', { name: '明日计划' });
    await plan.getByRole('checkbox', { name: /复核原路退款/ }).check();
    await plan.getByRole('checkbox', { name: /整理验收记录/ }).check();
    const arranging = receipt(`${id}/arrange`);
    await button(page, '安排到明天').press('Enter');
    expect((await arranging).status()).toBe(200);
    await expect(plan.getByRole('checkbox', { name: /整理验收记录.*已安排/ })).toBeDisabled();
    await page.screenshot({ path: info.outputPath('evening-manual.png'), animations: 'disabled', scale: 'css' });
    const arranged = await readReport();
    const added = arranged.tomorrowSuggestions[1]?.todoId;
    expect(added).toBeTruthy();
    expect(arranged).toMatchObject({
      id,
      content: manual.content,
      evidenceAt: manual.evidenceAt,
      manuallyEdited: true,
    });
    const before = await todos(first);
    expect(before).toHaveLength(3);
    expect(before).toContainEqual(
      expect.objectContaining({ id: originalId, date: tomorrow, projectId: project.id, title: existing }),
    );
    expect(before).toContainEqual(expect.objectContaining({ id: added, date: tomorrow, title: later }));
    await post(journal, { content: latest });
    await button(page, '全部').click();
    // 两项在同一分钟到期。调度器先检查日报，随后实际保存的周报证明此次定时检查已经结束。
    const earliest = Date.now() + 10_000;
    const due = new Date(Math.ceil(earliest / 60_000) * 60_000);
    const scheduled = { enabled: true, weekdays: [due.getDay()], time: due.toTimeString().slice(0, 5) };
    // 设置只保留到分钟，核对实际交给调度器的时刻。
    const slot = new Date(`${date}T${scheduled.time}:00`).getTime();
    expect(slot).toBeGreaterThanOrEqual(earliest);
    await patch('/settings', {
      'workbench.scheduleDaily': { ...scheduled, templateId: BUILTIN_DAILY_STANDARD_TEMPLATE_ID },
      'workbench.scheduleWeekly': { ...scheduled, templateId: BUILTIN_WEEKLY_TECH_TEMPLATE_ID },
    });
    const enabledAt = Date.now();
    expect(enabledAt).toBeLessThan(slot);
    await expect(page.getByRole('button', { name: /本周退款进展 D52/ })).toBeVisible({
      timeout: slot - enabledAt + 60_000,
    });
    await expect(page.getByRole('button', { name: /退款日报 C39/, pressed: true })).toBeVisible();
    await expect(page.getByText(edit, { exact: false })).toBeVisible();
    const after = await reports(first);
    expect(after).toHaveLength(2);
    expect(after).toContainEqual(arranged);
    const scheduledReport = after.find((report) => report.kind === 'weekly');
    if (!scheduledReport) throw new Error('Missing scheduled weekly report');
    expect(scheduledReport).toMatchObject({
      trigger: 'schedule',
      periodStart: week.from,
      periodEnd: day(sunday),
      title: weekly,
      content: latest,
      evidence: [{ key: `journal:${date}`, summary: `${fact}\n\n${latest}` }],
    });
    expect(scheduledReport.evidenceAt).toBeGreaterThanOrEqual(slot);
    expect(scheduledReport.createdAt).toBeGreaterThanOrEqual(slot);
    expect(await todos(first)).toEqual(before);
    expect(documents).toEqual(['daily', 'weekly']);
    await page.screenshot({ path: info.outputPath('evening-scheduled.png'), animations: 'disabled', scale: 'css' });
    await app.close();
    current = undefined;
    const second = await open();
    current = second;
    await expect(second.page.getByRole('link', { name: 'OpenCode 运行中', exact: true })).toBeVisible({
      timeout: 60_000,
    });
    expect(await weekOf(second)).toEqual(week);
    // 只推进界面日历。顺延请求的目标日与持久化记录仍须逐一核对。
    await second.page.clock.setFixedTime(nextDay);
    await second.patch('/settings', { 'ui.theme': ThemeId.Dracula });
    await second.page.goto(`${second.origin}/`);
    await second.page.getByRole('link', { name: /^今日工作台/ }).click();
    await expect(second.page.getByText('昨天还有 1 项未完成')).toBeVisible();
    const carrying = second.page.waitForResponse(
      (r) => r.url().endsWith('/workbench/todos/carry-over') && r.request().method() === 'POST',
    );
    await button(second.page, '顺延到今天').click();
    const carried = await carrying;
    expect(carried.status()).toBe(200);
    expect(carried.request().postDataJSON()).toEqual({ ids: [deferred.id], targetDate: tomorrow });
    for (const name of [existing, later, pending])
      await expect(second.page.getByText(name, { exact: true })).toBeVisible();
    expect((await todos(second)).map((item) => [item.id, item.date]).sort()).toEqual(
      [originalId, added, deferred.id].map((key) => [key, tomorrow]).sort(),
    );
    expect(await reports(second)).toEqual(after);
    expect(documents).toEqual(['daily', 'weekly']);
    await second.page.screenshot({ path: info.outputPath('evening-next.png'), animations: 'disabled', scale: 'css' });
    writeFileSync(
      info.outputPath('evening.json'),
      JSON.stringify(
        {
          date,
          tomorrow,
          documents,
          originalId,
          added,
          carried: deferred.id,
          report: id,
          kept: arranged.content,
          timeZone,
          enabledAt,
          scheduled: scheduled.time,
          slot,
          dailyEvidence: generated.evidence.map((item) => item.key),
          weekly: {
            id: scheduledReport.id,
            title: scheduledReport.title,
            periodStart: scheduledReport.periodStart,
            periodEnd: scheduledReport.periodEnd,
            evidenceAt: scheduledReport.evidenceAt,
            createdAt: scheduledReport.createdAt,
            evidence: scheduledReport.evidence.map((item) => item.key),
          },
        },
        null,
        2,
      ),
    );
  } finally {
    await current?.app.close();
    model.server.close();
  }
});
