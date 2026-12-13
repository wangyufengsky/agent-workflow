import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { listCollaborationsOp } from '@aw/shared';
import { expect } from '@playwright/test';
import { test } from './assistant-fixtures.ts';
import {
  amended,
  answer,
  citeAndAsk,
  editSlide,
  expectDraft,
  file,
  firstPage,
  initial,
  inquiry,
  outline,
  secondPage,
  subject,
  summary,
} from './collaboration-samples.ts';
import { API_BASE, AUTH } from './env.ts';
import { createProject, queueAssistantTurn, queueResearchTurn, queueWriterTurn } from './helpers.ts';

test('C04 从空白会话选资料，取消时保留草稿，提交后在原问答追问，编辑同份 PPT', async ({ page, request }) => {
  const project = await createProject(request, null);
  writeFileSync(join(project.repoPath, file), initial);
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.goto(`/?assistantProjectId=${project.id}`);
  const create = async (name: string, fromComposer = false) => {
    if (fromComposer) {
      await page.getByRole('button', { name: '添加资料与上下文', exact: true }).click();
      await page.getByRole('menuitem', { name: '发起协作' }).click();
      await page.getByRole('dialog', { name: '发起协作' }).getByRole('button', { name, exact: true }).click();
    } else {
      await page.getByRole('button', { name, exact: true }).click();
      await expect(page.getByRole('dialog', { name: '发起协作' })).toHaveCount(0);
    }
    return page.getByRole('dialog', { name, exact: true });
  };
  const form = await create('知识问答');
  await expect(form.getByRole('combobox', { name: '项目', exact: true })).toHaveValue(project.id);
  await form.getByLabel('向项目提问').fill(inquiry);
  await form.getByRole('button', { name: /将从 代码/ }).click();
  await expect(page.getByText('这个项目没有关联数据库', { exact: false })).toBeVisible();
  await page.getByRole('checkbox', { name: '文档' }).uncheck();
  await page.getByRole('checkbox', { name: /项目设计/ }).uncheck();
  await form.getByRole('button', { name: '取消' }).click();
  await expect(page).not.toHaveURL(/conversation=/);
  await create('知识问答');
  await expect(form.getByLabel('向项目提问')).toHaveValue(inquiry);
  await expect(form.getByRole('button', { name: /将从 代码 中查找依据/ })).toBeVisible();
  for (const next of [false, true]) {
    await queueResearchTurn(request, project, [{ type: 'callTool', name: 'submit_answer', args: answer(next) }]);
  }
  await queueAssistantTurn(request, [{ type: 'text', text: '已收到知识问答结论。' }]);
  await form.getByRole('button', { name: '发送', exact: true }).click();
  const knowledge = page.getByRole('complementary', { name: '知识问答' });
  await citeAndAsk(knowledge, 'keyboard');
  await expect(page.getByTestId('home-messages').getByText('已收到知识问答结论。')).toHaveCount(1);
  const owner = new URL(page.url()).searchParams.get('conversation');
  expect(owner).toBeTruthy();
  const items = async () => {
    const response = await request.get(`${API_BASE}/assistant/collaborations?id=${owner}`, { headers: AUTH });
    await expect(response).toBeOK();
    return listCollaborationsOp.output.parse(await response.json()).items;
  };
  expect(await items()).toMatchObject([
    { kind: 'knowledge_conversation', projectId: project.id, conversationId: owner },
  ]);
  await knowledge.getByRole('link', { name: '打开完整问答' }).click();
  await expect(page.getByTestId('knowledge-turn')).toHaveCount(2);
  await page.getByRole('link', { name: '返回原讨论' }).click();
  await expect(knowledge.getByTestId('knowledge-turn')).toHaveCount(2);
  await page.getByLabel('告诉助手，或开始任务', { exact: true }).fill('为清算同事做一份介绍\n原讨论里的退款案例');
  const deckForm = await create('制作 PPT', true);
  await expect(deckForm.getByLabel('这份 PPT 讲什么')).toHaveValue('为清算同事做一份介绍');
  await expect(deckForm.getByRole('list', { name: '资料' })).toContainText('原讨论里的退款案例');
  await deckForm.getByLabel('这份 PPT 讲什么').fill(subject);
  await deckForm.getByRole('button', { name: '文字或文件' }).click();
  await deckForm.getByLabel('添加文字').fill('退款开关');
  await deckForm.getByRole('button', { name: '添加', exact: true }).click();
  await expect(deckForm.getByRole('list', { name: '资料' })).toContainText('退款开关');
  await queueWriterTurn(request, project, [{ type: 'error', name: 'APIError', message: '大纲生成服务不可用' }]);
  await deckForm.getByRole('button', { name: '生成大纲' }).click();
  const deck = page.getByRole('complementary', { name: 'PPT' });
  const cards = page.getByTestId('home-messages').getByTestId('entity-card');
  await expect(deck.getByRole('button', { name: '重试', exact: true })).toBeVisible();
  await cards.filter({ hasText: inquiry }).getByRole('button', { name: '打开' }).click();
  await expect(knowledge.getByTestId('knowledge-turn')).toHaveCount(2);
  await cards.filter({ hasText: subject }).getByRole('button', { name: '打开' }).click();
  await queueWriterTurn(request, project, [{ type: 'callTool', name: 'submit_outline', args: outline }]);
  await deck.getByRole('button', { name: '重试', exact: true }).click();
  await expect(deck.getByLabel('按大纲跳转').getByRole('button')).toHaveCount(2);
  await queueWriterTurn(
    request,
    project,
    [firstPage, secondPage].map((args) => ({ type: 'callTool', name: 'submit_slide', args })),
  );
  await deck.getByRole('button', { name: '确认大纲，开始制作' }).click();
  await editSlide(deck);
  await deck.getByRole('button', { name: '上一页' }).click();
  await expect(deck.getByTestId('slide-canvas')).toContainText(subject);
  await deck.getByLabel('按大纲跳转').getByRole('button').nth(1).click();
  await expectDraft(deck);
  await cards.filter({ hasText: inquiry }).getByRole('button', { name: '打开' }).click();
  await expect(knowledge.getByTestId('knowledge-turn')).toHaveCount(2);
  await cards.filter({ hasText: subject }).getByRole('button', { name: '打开' }).click();
  await expectDraft(deck);
  await expect(page.getByRole('tablist', { name: '工作台标签' }).getByRole('tab')).toHaveCount(2);
  await deck.getByRole('button', { name: '保存本页' }).click();
  await expect(deck.getByTestId('slide-canvas')).toContainText(amended);
  await expect(deck.getByLabel('按大纲跳转').locator('button[aria-current="page"]')).toContainText(amended);
  await deck.getByRole('link', { name: '打开完整 PPT' }).click();
  await expect(page.getByTestId('slide-canvas').filter({ hasText: summary }).first()).toBeVisible();
  await expect(page.getByRole('button', { name: `第 2 页 ${amended}` })).toHaveAttribute('aria-current', 'true');
  await page.getByRole('link', { name: '返回原讨论' }).click();
  await expect(deck.getByTestId('slide-canvas')).toContainText(summary);
  expect((await items()).map((x) => x.kind).sort()).toEqual(['deck', 'knowledge_conversation']);
});
