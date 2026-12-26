import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AttemptStatus,
  BUILTIN_DAILY_STANDARD_TEMPLATE_ID,
  createDeckFromConversationOp,
  createProjectOp,
  DeckStatus,
  getDeckOp,
  listWorkbenchNotesOp,
  MCP_TOOL_PREFIX,
  McpToolName,
  ThemeId,
  WorkbenchReportKind,
  WorkbenchReportStatus,
  workbenchNoteSchema,
  workbenchReportSchema,
} from '@aw/shared';
import { expect, test } from '@playwright/test';
import { desktop } from './collaboration-desktop.ts';
import { briefing, collaborationModel, inaccurate, respond } from './collaboration-model.ts';
import { secondPage } from './collaboration-samples.ts';
import { createRepo, MIN_WINDOW } from './helpers.ts';

const title = '退款范围与到账提醒';
const instruction = '请分两条列出退款范围，并在讲稿里提醒到账时间。';
const bullets = ['全额退款按原支付渠道退回', '部分退款仅限已开通的商户'];
const notes = '到账时间以发卡行回执为准。';
const submit = MCP_TOOL_PREFIX + McpToolName.SubmitSlide;

// 只有 OpenCode 收到第 2 页原稿和这次指令，才通过实际写页工具修改要点与讲稿。
const revise: typeof respond = (input, context) => {
  const user = input.messages.findLastIndex((m) => m.role === 'user');
  const text = JSON.stringify(input.messages[user]?.content ?? '');
  if (
    text.includes('## Now: revise these pages') &&
    text.includes(inaccurate) &&
    text.includes(instruction) &&
    input.tools?.some((tool) => tool.function.name === submit) &&
    !input.messages.slice(user + 1).some((m) => m.tool_calls?.length)
  )
    return {
      name: submit,
      args: { ...secondPage, content: { ...secondPage.content, title: inaccurate, bullets }, notes },
    };
  return respond(input, context);
};

test('59 编辑与返回 · 人工标题与 AI 要点合并到原页，笔记和报告切页后保留原文', async ({ request }, info) => {
  // 桌面冷启动、OpenCode 起服、大纲、制作和修订三轮真实执行。
  test.setTimeout(180000);
  const root = mkdtempSync(join(tmpdir(), 'aw-continuity-edit-'));
  const model = collaborationModel({ projectId: '', workflowId: '' }, revise);
  await new Promise<void>((resolve) => model.server.listen(0, '127.0.0.1', resolve));
  const addr = model.server.address();
  if (!addr || typeof addr === 'string') throw new Error('Expected TCP address');
  const evidence: Record<string, unknown> = { tools: model.calls };
  let session: Awaited<ReturnType<typeof desktop>> | undefined;
  try {
    session = await desktop(root, join(root, 'profile'), `http://127.0.0.1:${addr.port}`, request);
    const { app, page, origin, post, patch, read } = session;
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    const response = (path: string, method = 'POST') =>
      page.waitForResponse((r) => r.url() === `${origin}/api/v1${path}` && r.request().method() === method);
    const theme = async (value: ThemeId) => {
      await patch('/settings', { 'ui.theme': value });
      await expect(page.locator('html')).toHaveAttribute('data-theme', value);
    };
    const shot = (name: string) =>
      page.screenshot({ path: info.outputPath(`${name}.png`), animations: 'disabled', scale: 'css' });

    const split = page.getByRole('complementary', { name: 'PPT', exact: true });
    const field = split.getByLabel('标题', { exact: true });

    const { owner, path, before, readDeck } = await test.step('从讨论制作两页 PPT，键盘打开第 2 页', async () => {
      await expect(page.getByTestId('check-可用的模型')).toContainText('已就绪', { timeout: 60000 });
      const project = createProjectOp.output.parse(await (await post('/projects', { repoPath: createRepo() })).json());
      await patch(`/projects/${project.id}`, { name: '退款服务' });
      await page.goto(`${origin}/?assistantProjectId=${project.id}`);
      await theme(ThemeId.Codex);
      await button('PPT').click();
      const form = page.getByRole('dialog', { name: '制作 PPT' });
      await form.getByLabel('这份 PPT 讲什么').fill(briefing);
      const creation = response('/assistant/collaborations/decks');
      await form.getByRole('button', { name: '生成大纲' }).click();
      const created = await creation;
      const owner = createDeckFromConversationOp.input.parse(created.request().postDataJSON()).source.id;
      const deck = createDeckFromConversationOp.output.parse(await created.json());
      expect(deck.project?.id).toBe(project.id);
      const path = `/decks/${deck.id}`;
      const readDeck = async () => getDeckOp.output.parse(await read(path));
      await expect(split.getByText('大纲待确认')).toBeVisible({ timeout: 60000 });
      await split.getByRole('button', { name: '确认大纲，开始制作' }).click();
      await expect(split.getByText('已做好', { exact: true })).toBeVisible({ timeout: 60000 });
      await split.getByLabel('按大纲跳转').getByRole('button').last().press('Enter');
      await expect(split.getByTestId('slide-canvas')).toContainText('全额退款');
      const before = (await readDeck()).slides;
      expect(before).toHaveLength(2);
      expect(before[1]).toMatchObject({
        content: { ...secondPage.content, title: inaccurate },
        notes: secondPage.notes,
      });
      Object.assign(evidence, { owner, deckId: deck.id, before: before[1] });
      return { owner, path, before, readDeck };
    });
    const slideId = before[1]?.id;

    await test.step('保留分屏手改标题，到完整 PPT 让 AI 修改原页要点和讲稿', async () => {
      await split.getByText('编辑这一页', { exact: true }).press('Enter');
      await field.fill(title);
      await shot('01-split-light');
      await split.getByRole('link', { name: '打开完整 PPT' }).click();
      await expect(page.getByLabel('标题', { exact: true })).toHaveValue(title);
      expect(new URL(page.url()).searchParams.get('slide')).toBe(slideId);
      await page.getByRole('textbox', { name: '让 AI 改' }).fill(instruction);
      const revision = response(`${path}/revise`);
      await button('发送').click();
      const sent = await revision;
      expect(sent.ok()).toBe(true);
      expect(sent.request().postDataJSON()).toMatchObject({ slideIds: [slideId], instruction });
      await expect(page.getByLabel('要点（每行一条）')).toHaveValue(bullets.join('\n'), { timeout: 60000 });
      await expect(page.getByLabel('讲稿')).toHaveValue(notes);
      await expect(page.getByTestId('slide-preview')).toContainText(title);
      await expect.poll(async () => (await readDeck()).status, { timeout: 60000 }).toBe(DeckStatus.Ready);
      const revised = await readDeck();
      const run = revised.runs.at(-1);
      expect(run).toMatchObject({
        targets: [slideId],
        done: [slideId],
        instruction,
        attempt: { status: AttemptStatus.Succeeded },
      });
      expect(revised.slides[1]).toMatchObject({ id: slideId, content: { title: inaccurate, bullets }, notes });
      Object.assign(evidence, { revised: revised.slides[1], revisionId: run?.id, instruction });
      await shot('02-revised-light');
    });

    await test.step('返回原讨论，在最小窗口用键盘保存标题', async () => {
      await page.getByRole('link', { name: '返回原讨论' }).click();
      await expect(field).toHaveValue(title);
      expect(new URL(page.url()).searchParams.get('conversation')).toBe(owner);
      await expect(split.getByLabel('摘要（每行一条）')).toHaveValue(bullets.join('\n'));
      await app.evaluate(
        ({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0]?.setSize(size.width, size.height),
        MIN_WINDOW,
      );
      const save = split.getByRole('button', { name: '保存本页' });
      for (const value of [ThemeId.Codex, ThemeId.Default]) {
        await theme(value);
        await split.getByRole('button', { name: '放弃本地修改' }).press('Tab');
        await expect(save).toBeFocused();
        await expect(save).toBeInViewport({ ratio: 1 });
        await expect(split.getByText(/本页已更新/)).toBeInViewport();
        await shot(`03-return-${value}-narrow`);
      }
      const saving = response(`${path}/slides/${slideId}`, 'PATCH');
      await save.press('Enter');
      const saved = await saving;
      expect(saved.ok()).toBe(true);
      evidence.patch = saved.request().postDataJSON();
      expect(evidence.patch).toEqual({ content: { layout: 'bullets', title } });
      await expect(field).toHaveCount(0);
      await expect(split.getByTestId('slide-canvas')).toContainText(title);
    });

    await test.step('在笔记和报告之间往返，回读两份原稿', async () => {
      const date = new Date().toLocaleDateString('en-CA');
      const draft = await post('/workbench/reports/draft', {
        kind: WorkbenchReportKind.Daily,
        periodStart: date,
        periodEnd: date,
        templateId: BUILTIN_DAILY_STANDARD_TEMPLATE_ID,
        title: '退款上线核查',
        content: '退款范围核对中。',
      });
      const report = workbenchReportSchema.parse(await draft.json());
      await split.getByRole('button', { name: '收起工作台', exact: true }).click();
      await button('打开侧栏').click();
      await page.getByRole('link', { name: /^今日工作台/ }).click();
      await button('笔记').click();
      const creating = response('/workbench/notes/save');
      await button('新建笔记').click();
      const note = workbenchNoteSchema.parse(await (await creating).json());
      const body = page.getByPlaceholder('写下排查记录');
      const record = '退款渠道核对\n等待银行回执。';
      const conclusion = '已核对退款范围，尚未上线，请勿发群。';
      await page.getByPlaceholder('笔记标题').fill('');
      await body.fill(record);
      await button('报告').click();
      await page.getByRole('button', { name: /退款上线核查/ }).click();
      await button('编辑').click();
      await page.getByRole('main').getByRole('textbox').fill(conclusion);
      await button('笔记').click();
      await expect(body).toHaveValue(record);
      await expect(page.getByPlaceholder('笔记标题')).toHaveValue('');
      await shot('04-note-dark-narrow');
      await button('报告').click();
      await expect(page.getByText(conclusion, { exact: true })).toBeVisible();
      await theme(ThemeId.Codex);
      await shot('05-report-light-narrow');

      const readNote = async () =>
        listWorkbenchNotesOp.output.parse(await read(`/workbench/notes?id=${note.id}`)).items;
      const readReport = async () => workbenchReportSchema.parse(await read(`/workbench/reports/${report.id}`));
      await expect.poll(readNote).toMatchObject([{ id: note.id, title: '', content: record }]);
      await expect.poll(readReport).toMatchObject({
        id: report.id,
        title: report.title,
        content: conclusion,
        status: WorkbenchReportStatus.Draft,
        manuallyEdited: true,
      });
      Object.assign(evidence, { note: (await readNote())[0], report: await readReport() });
    });

    const stored = (await readDeck()).slides;
    expect(stored).toHaveLength(2);
    expect(stored[0]).toEqual(before[0]);
    expect(stored[1]).toMatchObject({ id: slideId, content: { layout: 'bullets', title, bullets }, notes });
    evidence.stored = stored[1];
  } finally {
    model.submitRevision();
    model.finish();
    writeFileSync(info.outputPath('journey.json'), JSON.stringify(evidence, null, 2));
    await session?.app.close();
    model.server.close();
  }
});
