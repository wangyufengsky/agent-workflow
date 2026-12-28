import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { listCollaborationsOp, listWorkflowsOp, McpToolName, runScheduleOp, ThemeId } from '@aw/shared';
import { expect } from '@playwright/test';
import { test } from './assistant-fixtures.ts';
import { API_BASE, AUTH } from './env.ts';
import {
  createProject,
  deferredAppTool,
  git,
  MIN_WINDOW,
  patchSettings,
  queueAssistantTurn,
  queueCodeReviewerTurn,
  queueTurn,
  submitResult,
  TASK_RUN_TIMEOUT_MS,
} from './helpers.ts';
import { inspectPage } from './walkthrough.ts';

test('五类工作从原卡分屏选择具体位置，专页追问与返回都保留原讨论草稿', async ({ page, request }, info) => {
  const project = await createProject(request, null);
  const projectId = project.id;
  writeFileSync(join(project.repoPath, 'refund.ts'), 'export const cents=125;\n');
  git(project.repoPath, 'add', 'refund.ts');
  git(project.repoPath, 'commit', '-m', 'Check refund rounding');
  const sha = git(project.repoPath, 'rev-parse', 'HEAD');
  const workflows = await request.get(API_BASE + '/workflows', { headers: AUTH });
  const workflowId = listWorkflowsOp.output
    .parse(await workflows.json())
    .items.find((w) => w.key === 'code_review')?.id;
  if (!workflowId) throw new Error('Missing code review workflow');
  const saved = await (await request.get(API_BASE + '/settings', { headers: AUTH })).json();
  try {
    await patchSettings(request, {
      'assistant.alwaysAllow': ['designs.create', 'initiatives.create', 'batches.create', 'schedules.create'],
      'ui.theme': ThemeId.Codex,
    });
    for (const label of ['批内审查', '定时审查']) await queueTurn(request, project, {}, [submitResult(label)]);
    await queueCodeReviewerTurn(request, project, [
      {
        type: 'callTool',
        name: McpToolName.SubmitFindings,
        args: {
          summary: '本次变更涉及退款取整。',
          findings: [
            {
              severity: 'major',
              category: 'correctness',
              path: 'refund.ts',
              line: 1,
              title: '退款金额精度',
              description: '核对退款分位取整规则。',
            },
          ],
        },
      },
    ]);
    await queueAssistantTurn(request, [
      deferredAppTool('designs_create', { projectId, aiReviewEnabled: false }),
      deferredAppTool('initiatives_create', {
        projectId,
        templateKey: 'tests_then_refactor',
        requirement: '核对退款上限',
        review: true,
      }),
      deferredAppTool('batches_create', {
        projectId,
        workflowId,
        requirementTemplate: '检查 {{target}}',
        targets: ['refund.ts'],
      }),
      deferredAppTool('schedules_create', {
        projectId,
        workflowKey: 'code_review',
        requirement: '定期核对退款规则',
        frequency: { kind: 'weekly', weekdays: [1], time: '04:00' },
      }),
      deferredAppTool('gitReviews_start', { id: projectId, target: { kind: 'commit', sha } }),
      { type: 'text', text: '已准备好退款检查。' },
    ]);
    await queueAssistantTurn(request, [{ type: 'text', text: '已收到审查启动回执。' }]);
    await queueAssistantTurn(request, [{ type: 'text', text: '审查已完成，请核对退款金额精度。' }]);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/?assistantProjectId=' + projectId);
    const input = page.getByLabel('告诉助手，或开始任务', { exact: true });
    const question = '准备退款项目的五项工作';
    await input.fill(question);
    await input.press('ControlOrMeta+Enter');
    const stream = page.getByTestId('home-messages');
    const cards = stream.getByTestId('entity-card');
    await expect(stream).toContainText('已准备好退款检查。', { timeout: TASK_RUN_TIMEOUT_MS });
    await stream
      .getByTestId('confirmation-card')
      .filter({ hasText: '审查' })
      .getByRole('button', { name: '确认', exact: true })
      .click();
    await expect(stream).toContainText('已收到审查启动回执。', { timeout: TASK_RUN_TIMEOUT_MS });
    await expect(stream).toContainText('审查已完成，请核对退款金额精度。', { timeout: TASK_RUN_TIMEOUT_MS });
    await expect(cards).toHaveCount(5);
    const id = new URL(page.url()).searchParams.get('conversation');
    const works = listCollaborationsOp.output.parse(
      await (await request.get(API_BASE + '/assistant/collaborations?id=' + id, { headers: AUTH })).json(),
    ).items;
    expect(works).toHaveLength(5);
    const schedule = works.find((w) => w.kind === 'schedule');
    if (!schedule) throw new Error('Missing schedule');
    const triggered = await request.post(API_BASE + '/schedules/' + schedule.id + '/run', { headers: AUTH, data: {} });
    await expect(triggered).toBeOK();
    const run = runScheduleOp.output.parse(await triggered.json()).runs[0];
    expect(run?.task).toBeTruthy();
    const draft = '先保留这段尚未发送的核对意见';
    await input.fill(draft);
    for (const [cardLabel, target] of [
      ['项目设计', 'li:has(input[type=checkbox])'],
      ['需求计划', '[data-testid=initiative-item]'],
      ['批量任务', '[data-testid=batch-item]'],
      ['定时任务', '[data-testid=schedule-run]'],
      ['Git 审查', '[id^="finding-"]'],
    ] as const) {
      const card = cards.filter({ hasText: cardLabel });
      await card.getByRole('button', { name: '更多工作操作' }).click();
      await page.getByRole('button', { name: '在旁边看', exact: true }).click();
      const detail = page.getByTestId('business-detail');
      const choices = detail.getByLabel('选择引用位置');
      if (cardLabel === 'Git 审查') await choices.selectOption({ label: '退款金额精度' });
      else await choices.selectOption({ index: 1 });
      const position = await choices.inputValue();
      expect(position).toBeTruthy();
      if (cardLabel === '定时任务') {
        expect(position).toBe(run?.id);
        await expect(detail).toContainText(run?.task?.key ?? 'missing');
      }
      if (cardLabel === 'Git 审查') {
        await expect(detail).toContainText(sha.slice(0, 8));
        for (const theme of [ThemeId.Codex, ThemeId.Default]) {
          await patchSettings(request, { 'ui.theme': theme });
          await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
          await page.setViewportSize(theme === ThemeId.Default ? MIN_WINDOW : { width: 1440, height: 900 });
          expect(await inspectPage(page)).toMatchObject({ contrast: [], overflow: [] });
          await page.screenshot({ path: info.outputPath('business-' + theme + '.png'), animations: 'disabled' });
        }
        await page.setViewportSize({ width: 1440, height: 900 });
      }
      await detail.getByRole('button', { name: '打开原件' }).click();
      const focused = page.locator(target + ':focus');
      await expect(focused).toBeInViewport();
      const row = cardLabel === 'Git 审查' ? focused.locator('..') : focused;
      await row.getByRole('button', { name: '问主助手', exact: true }).click();
      const panel = page.getByRole('complementary', { name: '应用助手' });
      await expect(panel.getByTestId('assistant-recipient')).toBeVisible();
      await expect(panel.getByLabel('发给助手的消息')).toHaveValue(draft);
      await panel.getByRole('button', { name: '收起助手' }).click();
      await page.getByRole('link', { name: '返回原讨论', exact: true }).click();
      await expect(input).toHaveValue(draft);
      await expect(stream.getByText(question, { exact: true })).toBeInViewport();
      expect(new URL(page.url()).searchParams.get('conversation')).toBe(id);
    }
    const refs = page.getByRole('group', { name: '讨论引用' });
    await expect(refs.getByRole('button')).toHaveCount(5);
    await queueAssistantTurn(request, [{ type: 'text', text: '已按选定的五个位置逐一核实。' }]);
    await input.press('ControlOrMeta+Enter');
    await expect(stream).toContainText('已按选定的五个位置逐一核实。');
    await expect(stream.getByTestId('work-links').locator('button.chip')).toHaveCount(5);
    await expect(refs).toHaveCount(0);
  } finally {
    await patchSettings(request, {
      'assistant.alwaysAllow': saved['assistant.alwaysAllow'],
      'ui.theme': saved['ui.theme'],
    });
  }
});
