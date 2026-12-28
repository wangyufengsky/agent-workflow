import { expect, test } from '@playwright/test';
import { API_BASE, AUTH } from './env.ts';
import { createProject, passReview, pickWorkflow, queueTurn, submitResult, TASK_RUN_TIMEOUT_MS } from './helpers.ts';

test('将待确认的 AI 计划保存为固定流程', async ({ page, request }) => {
  const project = await createProject(request, 'true');
  await queueTurn(request, project, { agent: 'aw-planner' }, [
    {
      type: 'callTool',
      name: 'submit_plan',
      args: {
        summary: '实现并验证',
        nodes: [
          { key: 'impl', title: '实现功能', role: 'tester', instructions: 'Implement' },
          { key: 'final_verify', title: '整体验证', role: 'tester', instructions: 'Verify', depends_on: ['impl'] },
        ],
      },
    },
  ]);
  await page.goto(`/?projectId=${project.id}`);
  await pickWorkflow(page, '新功能开发');
  await page.getByRole('textbox', { name: '需求', exact: true }).fill('实现功能');
  await page.getByRole('button', { name: '更多选项' }).click();
  await page.getByRole('switch', { name: '运行前让我确认计划' }).check();
  await page.getByRole('button', { name: /^开始/ }).click();
  const saveTemplate = page.getByRole('link', { name: '存为流程模板' });
  await expect(saveTemplate).toBeVisible({ timeout: TASK_RUN_TIMEOUT_MS });
  const sourceUrl = page.url();
  const original = await saveTemplate.getAttribute('href');
  if (!original) throw new Error('Missing link to plan version 1');
  await page.getByRole('button', { name: '编辑计划' }).click();
  // 编辑器已选中第一步。画布初次缩放时重复点击可能落在空白处，清掉选择。
  await expect(page.getByTestId('step-impl')).toBeVisible();
  const title = page.getByTestId('plan-node-form').getByLabel('标题');
  await expect(title).toHaveValue('实现功能');
  await title.fill('实现功能第二版');
  await page.getByRole('button', { name: '保存修改' }).click();
  await expect(page.getByText('AI 的计划 · 第 2 版')).toBeVisible();
  // 旧链接应仍指向第一版，不影响当前正在确认的计划。
  const previous = await page.context().newPage();
  try {
    await previous.goto(original);
    await expect(previous.getByText(/来源任务.*计划第 1 版/)).toBeVisible();
    await expect(previous.getByTestId('step-impl')).toContainText('实现功能');
    await expect(previous.getByTestId('step-impl')).not.toContainText('第二版');
  } finally {
    await previous.close();
  }
  await saveTemplate.click();
  await expect(page.getByText(/来源任务.*计划第 2 版/)).toBeVisible();
  const editorUrl = page.url();
  await expect(page.getByTestId('step-impl')).toContainText('实现功能第二版');
  await expect(page.getByTestId('step-impl')).toBeVisible();
  const suffix = project.id.slice(0, 8);
  const workflowKey = `from_plan_${suffix}`;
  const workflowName = `计划复用测试 ${suffix}`;
  await page.getByLabel('流程标识').fill(workflowKey);
  await page.getByLabel('名称').fill(workflowName);
  await page.getByRole('button', { name: '保存为新版本' }).click();
  await expect(page).toHaveURL(`/workflows/${workflowKey}`);
  const versions = await (
    await request.get(`${API_BASE}/workflows/by-key/${workflowKey}/versions`, { headers: AUTH })
  ).json();
  const saved = await (await request.get(`${API_BASE}/workflows/${versions.items[0].id}`, { headers: AUTH })).json();
  expect(saved.planning).toBe('fixed');
  expect(
    saved.definition.template.nodes.map((node: { key: string; dependsOn: string[] }) => [node.key, node.dependsOn]),
  ).toEqual([
    ['impl', []],
    ['final_verify', ['impl']],
  ]);
  expect(saved.definition.allowedRoles).toEqual(['tester', 'developer']);
  expect(JSON.stringify(saved.definition)).toContain('$PROJECT_CHECK');

  // The source task completes independently, and its finished result still opens the original plan version.
  await queueTurn(request, project, { title: '实现功能第二版' }, [
    { type: 'edit', file: 'first.txt', content: 'first\n' },
    submitResult('完成实现'),
  ]);
  await queueTurn(request, project, { title: '整体验证' }, [submitResult('完成验证')]);
  await queueTurn(request, project, { agent: 'aw-reviewer' }, [passReview]);
  // 从已保存的流程经编辑页回到原任务，验证历史导航也保留任务和计划版本。
  await page.goBack();
  await expect(page).toHaveURL(editorUrl);
  await page.goBack();
  await expect(page).toHaveURL(sourceUrl);
  await page.getByRole('button', { name: '确认并开始' }).click();
  const result = page.getByTestId('result-card');
  await expect(result).toContainText('已完成 2 个步骤', { timeout: TASK_RUN_TIMEOUT_MS });
  await result.getByRole('button', { name: '合并到 main' }).click();
  await expect(result.getByTestId('delivery-outcome')).toContainText('已合并到 main', { timeout: TASK_RUN_TIMEOUT_MS });
  await page.getByRole('tab', { name: '流程画布' }).click();
  await expect(page.getByTestId('step-impl')).toBeVisible();
  await page.getByRole('tab', { name: '代码改动' }).click();
  await page.getByRole('link', { name: '存为流程模板' }).click();
  await expect(page.getByText(/来源任务.*计划第 2 版/)).toBeVisible();
  await expect(page.getByTestId('step-impl')).toBeVisible();

  // A new task executes the saved fixed graph without another planner turn.
  await queueTurn(request, project, { title: '实现功能第二版' }, [
    { type: 'edit', file: 'second.txt', content: 'second\n' },
    submitResult('完成另一项需求'),
  ]);
  await queueTurn(request, project, { title: '整体验证' }, [submitResult('完成验证')]);
  await queueTurn(request, project, { agent: 'aw-reviewer' }, [passReview]);
  await page.goto(`/?projectId=${project.id}`);
  await pickWorkflow(page, workflowName);
  await page.getByRole('textbox', { name: '需求', exact: true }).fill('完成另一项需求');
  await page.getByRole('button', { name: /^开始/ }).click();
  await expect(page.getByTestId('result-card')).toContainText('已完成 2 个步骤', { timeout: TASK_RUN_TIMEOUT_MS });
  await expect(page.getByTestId('result-card')).toContainText('second.txt');
  const secondTaskId = new URL(page.url()).pathname.split('/').at(-1);
  const second = await (await request.get(`${API_BASE}/tasks/${secondTaskId}`, { headers: AUTH })).json();
  expect(
    second.nodes.map((node: { key: string; roleKey: string; dependsOn: string[] }) => [
      node.key,
      node.roleKey,
      node.dependsOn,
    ]),
  ).toEqual([
    ['impl', 'tester', []],
    ['final_verify', 'developer', ['impl']],
  ]);
  const verify = second.nodes.find((node: { key: string }) => node.key === 'final_verify');
  const detail = await (
    await request.get(`${API_BASE}/tasks/${secondTaskId}/nodes/${verify.id}`, { headers: AUTH })
  ).json();
  expect(detail.acceptance.checks).toEqual(
    expect.arrayContaining([expect.objectContaining({ kind: 'command', command: 'true' })]),
  );
});
