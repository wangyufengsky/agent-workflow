import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  GitReviewTarget,
  getBatchOp,
  getDeckOp,
  getDesignOp,
  getGitReviewOp,
  getInitiativeOp,
  getKnowledgeOp,
  getScheduleOp,
  listWorkflowsOp,
  McpToolName,
  THEME_IDS,
} from '@aw/shared';
import { type APIRequestContext, expect } from '@playwright/test';
import { test } from './assistant-fixtures.ts';
import { answer, file, holdReply, initial, inquiry, outline, subject } from './collaboration-samples.ts';
import { API_BASE, AUTH } from './env.ts';
import {
  createProject,
  MIN_WINDOW,
  patchSettings,
  queueAssistantTurn,
  queueCodeReviewerTurn,
  queueResearchTurn,
  queueTurn,
  queueWriterTurn,
  TASK_RUN_TIMEOUT_MS,
} from './helpers.ts';
import { inspectPage } from './walkthrough.ts';

async function create(request: APIRequestContext, path: string, data: object) {
  const response = await request.post(API_BASE + path, { headers: AUTH, data });
  await expect(response).toBeOK();
  return response.json();
}

test('60 · 结果与行内卡片按轮、按页复用原会话工作台，相关工作同步，删除后保留原链接', async ({
  page,
  request,
}, info) => {
  const project = await createProject(request, null);
  writeFileSync(join(project.repoPath, file), initial);
  await page.setViewportSize({ width: 1500, height: 1140 });
  await page.goto('/?assistantProjectId=' + project.id);
  await page.getByRole('button', { name: '知识问答', exact: true }).click();
  const form = page.getByRole('dialog', { name: '知识问答' });
  await form.getByLabel('向项目提问').fill(inquiry);
  await queueResearchTurn(request, project, [
    { type: 'permission', permission: 'bash', patterns: ['ls refund.cjs'] },
    { type: 'callTool', name: 'submit_answer', args: answer(false) },
  ]);
  await queueAssistantTurn(request, [{ type: 'text', text: '已核对初始配置。' }]);
  const response = page.waitForResponse(
    (r) => r.request().method() === 'POST' && r.url().endsWith('/assistant/collaborations/knowledge'),
  );
  await form.getByRole('button', { name: '发送', exact: true }).click();
  const knowledge = getKnowledgeOp.output.parse(await (await response).json());
  const stream = page.getByTestId('home-messages');
  const results = stream.getByTestId('entity-card');
  await expect(results).toContainText('待处理 1');
  await page.getByRole('button', { name: '新标签页', exact: true }).click();
  await results.getByRole('button', { name: /去处理/ }).click();
  const originalQuestion = page.getByRole('complementary', { name: '知识问答' });
  await expect(originalQuestion).toContainText('ls refund.cjs');
  await originalQuestion.getByRole('button', { name: '允许一次' }).click();
  await expect(stream).toContainText('已核对初始配置。');
  const id = new URL(page.url()).searchParams.get('conversation');
  await expect(results).toContainText('默认值为 false。');
  const cite = results.getByRole('button', { name: '引用卡片' });
  const draft = page.getByLabel('告诉助手，或开始任务', { exact: true });
  await draft.fill('追问工作结论');
  await cite.click();
  await expect(draft).toBeFocused();
  await expect(draft).toHaveValue('追问工作结论');
  await cite.click();
  const selection = page.getByRole('group', { name: '讨论引用' });
  await expect(selection.getByRole('button')).toHaveCount(1);
  await expect(selection).toContainText(inquiry);
  await selection.getByRole('button').click();
  await draft.clear();
  await queueWriterTurn(request, project, [{ type: 'callTool', name: 'submit_outline', args: outline }]);
  const created = getDeckOp.output.parse(
    await create(request, '/assistant/collaborations/decks', {
      source: { id },
      deck: { projectId: project.id, brief: subject, materials: [{ kind: 'text', content: '退款流程' }] },
    }),
  );
  const deckCard = results.filter({ hasText: subject });
  await expect(deckCard).toContainText('大纲待确认');
  const deck = getDeckOp.output.parse(
    await (await request.get(API_BASE + '/decks/' + created.id, { headers: AUTH })).json(),
  );
  const turn = `/knowledge/${knowledge.id}?turn=${knowledge.turns[0]?.id}`;
  const slide = `/ppt/${deck.id}?slide=${deck.slides[1]?.id}`;
  await queueAssistantTurn(request, [{ type: 'text', text: `请核对[原回答](${turn})和[范围页](${slide})。` }]);
  const input = page.getByLabel('告诉助手，或开始任务', { exact: true });
  await input.fill('定位原回答和第二页');
  await input.press('ControlOrMeta+Enter');
  const first = stream.getByRole('link', { name: /原回答/ });
  const second = stream.getByRole('link', { name: /范围页/ });
  await expect(first).toContainText('第 1 轮 · 1 处引用');
  await expect(second).toContainText('第 2 页 · 范围');
  await expect(second).toHaveAttribute('href', slide);
  await expect(second).toHaveCSS('display', 'inline-flex');
  await expect(second.locator(':not(span)')).toHaveCount(0);
  await second.click();
  const ppt = page.getByRole('complementary', { name: 'PPT', exact: true });
  await expect(ppt.getByLabel('按大纲跳转').locator('[aria-current="page"]')).toContainText('范围');
  await first.click();
  await expect(page.getByRole('complementary', { name: '知识问答' }).getByTestId('knowledge-turn')).toContainText(
    '默认值为 false',
  );
  await expect(page).toHaveURL((url) => url.pathname === '/' && url.searchParams.get('conversation') === id);
  await page.getByRole('button', { name: '新标签页', exact: true }).click();
  await page
    .getByRole('complementary', { name: '新标签页' })
    .getByRole('button', { name: '上下文', exact: true })
    .click();
  const rail = page.getByRole('complementary', { name: '上下文', exact: true });
  await expect(rail.getByRole('region', { name: '相关工作' }).getByTestId('entity-card')).toHaveCount(2);
  await expect(rail).toContainText(inquiry);
  await expect(rail).toContainText(subject);
  const settings = await request.get(API_BASE + '/settings', { headers: AUTH });
  const original = (await settings.json())['ui.theme'];
  try {
    for (const theme of THEME_IDS) {
      await patchSettings(request, { 'ui.theme': theme });
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      await second.scrollIntoViewIfNeeded();
      await rail.getByTestId('entity-card').last().scrollIntoViewIfNeeded();
      await expect(rail.getByRole('button', { name: /去确认/ })).toBeVisible();
      expect(await inspectPage(page)).toMatchObject({ overflow: [], contrast: [] });
      await page.screenshot({ path: info.outputPath(`work-cards-${theme}.png`), animations: 'disabled', scale: 'css' });
    }
  } finally {
    await patchSettings(request, { 'ui.theme': original });
  }
  await page.setViewportSize(MIN_WINDOW);
  expect(await inspectPage(page)).toMatchObject({ overflow: [], contrast: [] });
  await page.setViewportSize({ width: 1500, height: 960 });
  for (const path of ['/decks/' + deck.id, '/knowledge/conversations/' + knowledge.id]) {
    await expect(await request.delete(API_BASE + path, { headers: AUTH })).toBeOK();
  }
  await page.reload();
  await expect(results.getByText('已删除')).toHaveCount(2);
  await expect(results.getByRole('button', { name: '打开', disabled: true })).toHaveCount(2);
  await expect(results.getByRole('button', { name: '更多工作操作' })).toHaveCount(0);
  await expect(first).toHaveText('原回答');
  await expect(first).toHaveAttribute('href', turn);
  await expect(second).toHaveText('范围页');
  await expect(second).toHaveAttribute('href', slide);
});

test('60 · 裸地址与自定义标题共用原件卡片，组合键和中键保留默认行为，404 从骨架还原为链接', async ({
  page,
  request,
}) => {
  const project = await createProject(request, null);
  const plan = getInitiativeOp.output.parse(
    await create(request, '/initiatives', {
      projectId: project.id,
      templateKey: 'tests_then_refactor',
      review: true,
      requirement: '订单金额计算',
    }),
  );
  const design = getDesignOp.output.parse(
    await create(request, '/designs', { projectId: project.id, aiReviewEnabled: false }),
  );
  const missing = '/schedules/' + randomUUID();
  const reply = await holdReply(page, API_BASE + missing);
  const target = `/initiatives/${plan.id}`;
  const path = `/designs/${design.id}`;
  await queueAssistantTurn(request, [
    { type: 'text', text: `对照${target} 与[**项目方案**](${path})，另见[每日检查](${missing})。` },
  ]);
  await page.goto('/?assistant=true');
  const input = page.getByLabel('告诉助手，或开始任务', { exact: true });
  await input.fill('找出相关工作');
  await input.press('ControlOrMeta+Enter');
  const stream = page.getByTestId('home-messages');
  const link = stream.getByRole('link', { name: '每日检查' });
  try {
    await reply.received;
    await expect(link).toHaveAttribute('aria-busy', 'true');
  } finally {
    reply.release();
  }
  await expect(link).toHaveAttribute('href', missing);
  await expect(link.locator('span')).toHaveCount(0);
  const initiative = stream.locator(`a[href="${target}"]`);
  await expect(initiative).toContainText(plan.title);
  await expect(initiative).toContainText(plan.key);
  await expect(initiative.getByRole('progressbar')).toHaveAttribute('aria-valuemax', String(plan.itemCount));
  const doc = stream.getByRole('link', { name: /项目方案/ });
  await expect(doc).toContainText(design.title);
  await expect(doc.locator(':not(span)')).toHaveCount(0);
  // 在 React 处理后、浏览器新开标签之前记录是否拦截，测试本身不创建新窗口。
  const blocked = await doc.evaluate((element) => {
    const result: boolean[] = [];
    for (const init of [{ ctrlKey: true }, { metaKey: true }, { button: 1 }]) {
      const type = 'button' in init ? 'auxclick' : 'click';
      document.addEventListener(
        type,
        (e) => {
          result.push(e.defaultPrevented);
          e.preventDefault();
        },
        { once: true },
      );
      element.dispatchEvent(new MouseEvent(type, { ...init, bubbles: true, cancelable: true }));
    }
    return result;
  });
  expect(blocked).toEqual([false, false, false]);
  await doc.click();
  await expect(page).toHaveURL((url) => url.pathname === path);
});

test('60 · Git 审查、批量与定时任务按真实状态显示进度和工作范围', async ({ page, request }) => {
  const project = await createProject(request, null);
  const projectId = project.id;
  const workflows = await request.get(API_BASE + '/workflows', { headers: AUTH });
  const workflow = listWorkflowsOp.output.parse(await workflows.json()).items.find((w) => w.key === 'unit_tests');
  if (!workflow) throw new Error('Missing unit test workflow');
  const schedule = getScheduleOp.output.parse(
    await create(request, '/schedules', {
      projectId,
      workflowKey: workflow.key,
      requirement: '复核退款单元测试',
      frequency: { kind: 'daily', time: '03:30' },
    }),
  );
  await create(request, '/schedules/' + schedule.id + '/pause', {});
  await queueTurn(request, project, { title: '分析测试缺口' }, [{ type: 'hang' }]);
  const batch = getBatchOp.output.parse(
    await create(request, '/batches', {
      projectId,
      workflowId: workflow.id,
      requirementTemplate: '为 {{target}} 编写测试',
      targets: ['退款流程'],
    }),
  );
  writeFileSync(join(project.repoPath, file), initial);
  await queueCodeReviewerTurn(request, project, [
    { type: 'callTool', name: McpToolName.SubmitFindings, args: { summary: '符合要求', findings: [] } },
  ]);
  const review = getGitReviewOp.output.parse(
    await create(request, `/projects/${projectId}/git/reviews`, {
      target: { kind: GitReviewTarget.Worktree },
      focus: '检查退款开关',
    }),
  );
  const paths = [`/schedules/${schedule.id}`, `/batches/${batch.id}`, `/git/reviews/${review.id}`];
  await queueAssistantTurn(request, [{ type: 'text', text: paths.map((path) => '- ' + path).join('\n') }]);
  await page.goto('/?assistant=true');
  const input = page.getByLabel('告诉助手，或开始任务', { exact: true });
  await input.fill('查看任务进度和审查结论');
  await input.press('ControlOrMeta+Enter');
  const stream = page.getByTestId('home-messages');
  const links = stream.getByRole('listitem').getByRole('link');
  await expect(links).toHaveCount(3);
  await expect(links.nth(0)).toContainText('每天 03:30');
  await expect(links.nth(0)).toContainText('已暂停');
  await expect(links.nth(1)).toContainText(batch.key);
  const progress = links.nth(1).getByRole('progressbar');
  await expect(progress).toHaveAttribute('aria-valuenow', '0');
  // 只有进入终态才计入已结束。通过真实的任务取消事件验证原卡同步更新。
  await create(request, `/tasks/${batch.items[0]?.task.id}/cancel`, {});
  await expect(progress).toHaveAttribute('aria-valuenow', '1', {
    timeout: TASK_RUN_TIMEOUT_MS,
  });
  await expect(links.nth(2)).toContainText('检查退款开关');
  await expect(links.nth(2)).toContainText('无问题');
  await expect(links.locator(':not(span)')).toHaveCount(0);
  await links.nth(2).click();
  await expect(page).toHaveURL((url) => url.pathname === paths[2]);
});
