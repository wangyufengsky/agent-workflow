import { cpSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type CollaborationDTO, ThemeId } from '@aw/shared';
import { expect, test } from '@playwright/test';
import { auditRefundPage } from './collaboration-audit.ts';
import { desktop, handoff, projects, restoreSettings } from './collaboration-desktop.ts';
import { collaborationModel, decision, jobs, prompt, question, ready, receipt } from './collaboration-model.ts';
import { amended, citeAndAsk, editSlide, expectDraft, openBeside, summary } from './collaboration-samples.ts';

type Session = Awaited<ReturnType<typeof desktop>>;
const ids = (items: CollaborationDTO[]) => items.map((i) => i.id).sort();
const record = (items: CollaborationDTO[]) =>
  items.map((item) => ({
    kind: item.kind,
    id: item.id,
    conversationId: item.conversationId,
    seq: item.seq,
    status: item.status,
    inboxIds: item.inboxIds,
    ...('attemptId' in item ? { attemptId: item.attemptId } : {}),
    ...(item.kind === 'delegation' ? { childId: item.childId } : {}),
  }));
const pending = (items: CollaborationDTO[]) => new Set(items.flatMap((item) => item.inboxIds)).size;
const ownerDraft = '还需要确认哪些退款渠道？';
const otherDraft = '清算数据明早核对。';

test('C05 同一讨论的五项协作、交接与交付，重启及删除来源后保留成果', async ({ request }, info) => {
  // 三次真实桌面冷启动、OpenCode、任务独立工作区、测试、审查和合并。
  const live = process.env.AW_COLLABORATION_LIVE === '1';
  test.setTimeout(live ? 900000 : 300000);
  const root = mkdtempSync(join(tmpdir(), 'aw-collab-'));
  const data = join(root, 'profile');
  const copy = join(root, 'removed');
  const fixture = projects();
  const context: Parameters<typeof collaborationModel>[0] = { projectId: '', workflowId: '' };
  const model = collaborationModel(context);
  await new Promise<void>((resolve) => model.server.listen(0, '127.0.0.1', resolve));
  const addr = model.server.address();
  if (!addr || typeof addr === 'string') throw new Error('Expected TCP address');
  const site = `http://127.0.0.1:${addr.port}`;
  const evidence: Record<string, unknown> = { tools: model.calls };
  let session: Session | undefined;
  try {
    const current = await desktop(root, data, site, request, live);
    session = current;
    const { a, b, projectId, workflowId } = await current.prepare(fixture.repo, fixture.other);
    Object.assign(context, { projectId, workflowId });
    const { page, items, origin } = current;
    const messages = page.getByTestId('home-messages');
    const input = page.getByLabel('告诉助手，或开始任务', { exact: true });
    const nav = page.getByRole('navigation', { name: 'Agent Workflow' });
    const select = (name: string) => nav.getByRole('button', { name, exact: true }).click();
    const panel = (name: string) => page.getByRole('complementary', { name, exact: true });
    const entry = page.getByRole('region', { name: '对话工具' }).getByRole('button', { name: '协作 5', exact: true });
    const work = panel('协作');
    const deck = panel('PPT');
    const tab = (name: string) => page.getByRole('tab', { name, exact: true });
    const shot = (name: string) =>
      page.screenshot({ path: info.outputPath(`${name}.png`), animations: 'disabled', scale: 'css' });

    const answers: string[] = [];
    page.on('request', (request) => {
      if (request.method() === 'POST' && /\/inbox\/[^/]+\/resolve$/.test(request.url()))
        answers.push(new URL(request.url()).pathname);
    });
    await page.goto(`${origin}/?conversation=${a}`);
    await input.fill(prompt);
    await input.press('ControlOrMeta+Enter');
    for (const title of ['新建 PPT', '开始任务']) {
      const card = messages.getByTestId('confirmation-card').filter({ hasText: title });
      await expect(card).toBeVisible({ timeout: 30000 });
      await card.getByRole('button', { name: '确认', exact: true }).click();
      await expect(card).toContainText('已执行');
      await expect(card).toBeHidden();
    }
    await expect(entry).toBeVisible({ timeout: 30000 });
    await expect(messages.getByText('查看执行过程', { exact: true })).toHaveCount(1);
    await expect(messages.getByTestId('entity-card')).toHaveCount(3);
    await expect(messages).toContainText(question, { timeout: 30000 });
    await entry.click();
    const rows = work.getByRole('region').getByTestId('work-row');
    await expect(rows).toHaveCount(5);
    await expect(rows.filter({ hasText: '子智能体' })).toHaveCount(2);
    await expect(messages).toContainText(question, { timeout: 30000 });
    const notice = page.getByRole('region', { name: '有件事需要你处理' }).filter({ hasText: question });
    await notice.getByRole('button', { name: '知道了' }).click();
    await expect(notice).toHaveCount(0);
    for (const value of [ThemeId.Default, ThemeId.Codex]) {
      await current.patch('/settings', { 'ui.theme': value });
      await expect(page.locator('html')).toHaveAttribute('data-theme', value);
      await shot(value === ThemeId.Default ? 'five-dark' : 'five');
    }
    const started = await items(a);
    expect(new Set(ids(started)).size).toBe(5);
    const original = messages.locator('[data-message-key="1"]').getByTestId('assistant-user-message');
    await expect(original).toHaveText(prompt);
    expect(started.every((item) => item.conversationId === a && item.seq === 1)).toBe(true);
    expect(started.filter((item) => item.kind === 'delegation')).toHaveLength(2);
    expect(new Set(started.filter((i) => i.kind === 'delegation').map((i) => i.childId)).size).toBe(2);
    evidence.started = record(started);
    const knowledge = started.find((i) => i.kind === 'knowledge_conversation');
    const presentation = started.find((i) => i.kind === 'deck');
    const task = started.find((i) => i.kind === 'task');
    if (!knowledge || !presentation || !task) throw new Error('Incomplete collaboration list');
    const taskCard = messages.getByTestId('entity-card').filter({ hasText: task.key });
    await expect(taskCard).toHaveCount(1);
    await expect(taskCard).toContainText(question);
    await expect(work.getByRole('region', { name: '需要你处理' })).toContainText(question);
    const center = panel('任务').getByRole('button').filter({ hasText: task.key });
    const showTasks = () => nav.getByRole('button', { name: /^任务(?:\s*\d+)?$/ }).click();
    for (const item of [task, knowledge, presentation]) {
      expect(await current.source(item.kind, item.id)).toMatchObject({
        conversationId: a,
        available: true,
        seq: item.seq,
      });
    }
    for (const { goal, result } of jobs) {
      await openBeside(rows.filter({ hasText: goal }));
      await expect(panel('子智能体')).toContainText(result, { timeout: 30000 });
      await tab('协作').click();
    }
    await openBeside(rows.filter({ hasText: '知识问答' }));
    await citeAndAsk(panel('知识问答'), 'button');
    await tab('协作').click();
    await openBeside(rows.filter({ hasText: 'PPT' }));
    await deck.getByRole('button', { name: '确认大纲，开始制作' }).click();
    const child = started.find((i) => i.kind === 'delegation' && i.title === jobs[0]?.goal);
    if (child?.kind !== 'delegation') throw new Error('Missing switch investigation');
    await auditRefundPage(
      current,
      a,
      started,
      { task, knowledge, presentation, child },
      context,
      model.submitRevision,
      shot,
      evidence,
    );
    await editSlide(deck);
    await select('清算讨论');
    await expect(page).toHaveURL(new RegExp(b));
    await expect(entry).toHaveCount(0);
    expect(await items(b)).toEqual([]);
    // 全部任务跨会话可见。查看另一个讨论的任务，不会给当前讨论增加协作。
    await showTasks();
    await expect(center).toContainText('需要你处理');
    await center.click();
    await expect(panel('任务详情').getByTestId('inbox-question')).toContainText(question);
    await expect(entry).toHaveCount(0);
    expect(await items(b)).toEqual([]);
    await input.fill(otherDraft);
    await select('退款改造');
    await expectDraft(deck);
    const waiting = pending(await items(a));
    expect(waiting).toBe(1);
    await nav.getByRole('button', { name: /^待处理/ }).click();
    const requestCard = panel('待处理').getByTestId('inbox-question').filter({ hasText: question });
    await expect(requestCard).toBeVisible();
    const inline = taskCard.getByLabel('输入你的回答……');
    await current.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(1440, 740));
    await inline.fill(decision);
    await inline.evaluate((field) => field.scrollIntoView({ block: 'end' }));
    await expect(messages.getByRole('button', { name: /^回到最新/ })).toBeVisible();
    // 回看早先的任务卡，鼠标仍可点进输入框，不能被「回到最新」盖住。
    await expect
      .poll(() =>
        inline.evaluate((element) => {
          const { x, y, width, height } = element.getBoundingClientRect();
          return document.elementFromPoint(x + width / 2, y + height / 2) === element;
        }),
      )
      .toBe(true);
    await expect(requestCard.getByLabel('输入你的回答……')).toHaveValue(decision);
    await shot('question');
    await taskCard.getByRole('button', { name: '提交' }).click();
    await expect(requestCard).toHaveCount(0);
    await current.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(1440, 900));
    await model.fixing;
    const continued = await items(a);
    expect(pending(continued)).toBe(0);
    expect(ids(continued)).toEqual(ids(started));
    expect(continued.find((item) => item.id === task.id)?.status).toBe('running');
    evidence.continued = record(continued);
    expect(answers).toHaveLength(1);
    expect(answers[0]).toContain('/inbox/' + task.inboxIds[0] + '/resolve');
    evidence.answered = answers;
    await expect(taskCard).not.toContainText(question);
    await expect(taskCard).toContainText('已完成 1 / 2 步');
    await tab('协作').click();
    const active = work.getByRole('region', { name: '进行中' }).getByRole('button').filter({ hasText: task.key });
    await expect(active).toContainText('已完成 1 / 2 步');
    await expect(work).not.toContainText(question);
    await showTasks();
    await expect(center).toContainText('执行中');
    await tab('任务').press('Delete');
    await tab(presentation.title).click();
    await expectDraft(deck);
    await select('清算讨论');
    await expect(input).toHaveValue(otherDraft);
    await select('退款改造');
    await expectDraft(deck);

    evidence.browser = await handoff(current, site, a, presentation.title);
    await restoreSettings(current, presentation.title, ownerDraft, evidence);
    const tabs = page.getByRole('tablist', { name: '工作台标签' }).getByRole('tab');
    const before = await tabs.allTextContents();
    await tab(presentation.title).press('Shift+ArrowLeft');
    expect(await tabs.allTextContents()).not.toEqual(before);
    await tab('待处理').press('Delete');
    await expect(tab('待处理')).toHaveCount(0);
    await tab(presentation.title).click();
    await expectDraft(deck);
    await deck.getByRole('button', { name: '保存本页' }).click();
    await expect(deck.getByLabel('标题', { exact: true })).toHaveCount(0);
    await expect(deck.getByTestId('slide-canvas')).toContainText(amended);
    await expect(deck.getByTestId('slide-canvas')).toContainText(summary);
    evidence.material = await current.material(knowledge.id, presentation.id);
    await shot('second-page');
    expect((await items(a)).find((i) => i.id === task.id)?.status).toBe('running');
    model.finish();
    await tab('协作').click();
    await openBeside(rows.filter({ hasText: task.key }));
    await expect(panel('任务详情').getByRole('button', { name: '合并到 main' })).toBeVisible({ timeout: 90000 });
    // 直接开发的父会话处理待合并通知时仍持有 main。核实通知到达与回合结束，再向同一目录交付。
    const busy = async () => (await current.read(`/assistant/conversations/${a}`)).busy;
    await expect(messages.getByText(ready, { exact: true })).toHaveCount(1);
    await expect.poll(busy).toBe(false);
    const delivery = panel('任务详情').getByTestId('result-card');
    await expect(delivery.getByRole('button', { name: 'refund.cjs' })).toBeHidden();
    await delivery.getByText('查看交付详情', { exact: true }).click();
    await expect(delivery.getByRole('button', { name: 'refund.cjs' })).toBeVisible();
    await panel('任务详情').getByRole('link', { name: '打开完整任务' }).click();
    const result = page.getByTestId('result-card');
    const merge = result.getByRole('button', { name: '合并到 main' });
    await expect(merge).toBeVisible();
    await merge.click();
    await expect(result.getByTestId('delivery-outcome')).toContainText('已合并到 main');
    await page.getByRole('link', { name: '返回原讨论' }).click();
    await expect(page).toHaveURL(new RegExp(a));
    await expect(original).toBeInViewport();
    await expect(input).toHaveValue(ownerDraft);
    const commit = fixture.verify();
    evidence.commit = commit;
    const complete = await items(a);
    expect(ids(complete)).toEqual(ids(started));
    expect(complete.map((i) => i.status).sort()).toEqual(['answered', 'completed', 'completed', 'completed', 'ready']);
    evidence.complete = record(complete);
    expect(answers).toHaveLength(1);
    await expect(taskCard).toContainText('已完成 2 / 2 步');
    await shot('delivered');
    // 交付回执也要在原讨论落地后才重启。
    evidence.busyBeforeReceipt = await busy();
    await expect(messages.getByText(receipt(commit), { exact: true })).toHaveCount(1);
    await expect.poll(busy).toBe(false);
    evidence.receipt = receipt(commit);
    await current.app.close();
    session = undefined;

    cpSync(data, copy, { recursive: true });
    const resumed = await desktop(root, data, site, request, live);
    session = resumed;
    await resumed.page.goto(`${resumed.origin}/?conversation=${a}`);
    await expect(resumed.page.getByTestId('home-messages')).toContainText(prompt);
    await expect(resumed.page.getByTestId('home-messages').getByText(receipt(commit), { exact: true })).toHaveCount(1);
    const history = resumed.page.getByTestId('home-messages');
    await expect(history.getByTestId('entity-card').filter({ hasText: task.key })).toContainText('已完成 2 / 2 步');
    await expect(history.getByTestId('confirmation-card')).toHaveCount(3);
    await expect(history.getByTestId('confirmation-card').first()).toBeHidden();
    await history.getByText('查看执行过程', { exact: true }).first().click();
    for (const title of ['新建 PPT', '开始任务']) {
      const previous = history.getByTestId('confirmation-card').filter({ hasText: title });
      await expect(previous).toBeVisible();
      await expect(previous).toContainText('已执行');
      await expect(previous.getByRole('button', { name: '确认', exact: true })).toHaveCount(0);
    }
    const restored = await resumed.items(a);
    expect(record(restored)).toEqual(expect.arrayContaining(record(complete)));
    for (const item of [task, knowledge, presentation]) {
      expect(await resumed.source(item.kind, item.id)).toMatchObject({
        conversationId: a,
        available: true,
        seq: item.seq,
      });
    }
    const { items: cards }: { items: { id: string; operationId: string }[] } = await resumed.read(
      `/assistant/conversations/${a}/confirmations`,
    );
    const confirmation = cards.find((card) => card.operationId === 'tasks.create');
    if (!confirmation) throw new Error('Missing task approval');
    evidence.replayed = await resumed.duplicate(confirmation.id);
    expect(ids(await resumed.items(a))).toEqual(ids(started));
    expect(await resumed.material(knowledge.id, presentation.id)).toEqual(evidence.material);
    evidence.restored = record(restored);
    await resumed.app.close();
    session = undefined;

    const detached = await desktop(root, copy, site, request, live);
    session = detached;
    await expect(detached.page.getByRole('link', { name: 'OpenCode 运行中', exact: true })).toBeVisible({
      timeout: 60000,
    });
    await detached.remove(a);
    await detached.page.goto(`${detached.origin}/tasks/${task.id}`);
    await expect(detached.page.getByText(/原讨论已删除/)).toBeVisible();
    await expect(detached.page.getByTestId('delivery-outcome')).toContainText('已合并到 main');
    expect(await detached.material(knowledge.id, presentation.id)).toEqual(evidence.material);
    evidence.removed = await detached.source(task.kind, task.id);
    expect(evidence.removed).toMatchObject({ available: false });
    expect(fixture.verify()).toBe(evidence.commit);
  } finally {
    model.submitRevision();
    model.finish();
    writeFileSync(info.outputPath('journey.json'), JSON.stringify(evidence, null, 2));
    await session?.app.close();
    model.server.close();
  }
});
