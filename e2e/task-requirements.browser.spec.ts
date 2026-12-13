import { taskRequirementsSchema } from '@aw/shared';
import { expect, test } from '@playwright/test';
import { API_BASE, AUTH } from './env.ts';
import {
  createProject,
  passReview,
  patchSettings,
  pickWorkflow,
  queueTurn,
  submitResult,
  TASK_RUN_TIMEOUT_MS,
} from './helpers.ts';

// The acceptance checklist (31, Q-03): written when starting the task, verified by the last step, decided on the
// result card. The file name sorts after onboarding.browser.spec.ts, which needs the shared backend without projects.

test.beforeEach(({ request }) => patchSettings(request, { 'ui.theme': 'codex' }));

test('验收清单：开始任务时填写 → 核验步骤逐项给结论 → 未满足的必需项挡住交付 → 人工确认后合并', async ({
  page,
  request,
}) => {
  const project = await createProject(request, null);
  await queueTurn(request, project, { title: '定位根因' }, [submitResult('找到了原因')]);
  await queueTurn(request, project, { title: '修复' }, [
    { type: 'edit', file: 'search.ts', content: 'export const search = () => [];\n' },
    submitResult('修好了'),
  ]);
  await queueTurn(request, project, { agent: 'aw-reviewer', title: '修复' }, [passReview]);
  // The verify step gives no AI conclusion here: the AI item stays unverified.
  await queueTurn(request, project, { title: '核验验收清单' }, [
    {
      type: 'tool',
      tool: 'read',
      input: { filePath: 'search.ts' },
      output: '<content>1: export const search = () => [];</content>',
    },
    { type: 'permission', permission: 'bash', patterns: ['node verify-search.mjs'] },
    submitResult('核验完成'),
  ]);

  await page.goto(`/?projectId=${project.id}`);
  await pickWorkflow(page, '修 Bug');
  await page.getByRole('textbox', { name: '需求', exact: true }).fill('订单搜索不到');
  await page.getByRole('button', { name: '验收要求' }).click();
  await page.getByLabel('要求 1').fill('按订单号搜索');
  await page.getByLabel('预期结果 1').fill('只显示匹配订单');
  await page.getByRole('button', { name: '添加一项' }).click();
  await page.getByLabel('要求 2').fill('单元测试通过');
  await page.getByLabel('预期结果 2').fill('退出码 0');
  await page.getByLabel('核验方式 2').selectOption('command');
  const start = page.getByRole('button', { name: /^开始/ });
  await expect(start).toBeDisabled();
  await page.getByLabel('命令 2').fill('false');
  await start.click();
  await expect(page).toHaveURL(/\/tasks\/[0-9a-f-]+/, { timeout: TASK_RUN_TIMEOUT_MS });

  await page.getByRole('button', { name: '跟随 AI 阅读', exact: true }).click();
  await expect(page.getByRole('region', { name: '项目文件阅读' }).locator('mark')).toContainText(
    'export const search',
    { timeout: TASK_RUN_TIMEOUT_MS },
  );
  await page.getByRole('button', { name: '返回成果' }).click();
  await page.getByRole('button', { name: '允许一次' }).click();
  const checklist = page.getByTestId('requirements');
  await expect(checklist).toContainText('2 项必需：0 项满足，2 项未满足', { timeout: TASK_RUN_TIMEOUT_MS });
  await expect(checklist).toContainText('未通过');
  await expect(checklist).toContainText('未核验');

  // Unmet required items hold delivery back until the user accepts them.
  const notice = page.getByTestId('unmet-requirements');
  await expect(notice).toContainText('有 2 项必需的验收要求未满足');
  const merge = page.getByRole('button', { name: /^合并到 main/ });
  await expect(merge).toBeDisabled();
  await notice.getByLabel('我知道这些项未满足，仍然交付').check();
  await expect(merge).toBeEnabled();
  // Editing the checklist schedules verification of the existing result.
  await queueTurn(request, project, { title: '核验验收清单' }, [submitResult('再次核验完成')]);
  await checklist.getByRole('button', { name: '编辑清单' }).click();
  const edit = page.getByRole('dialog', { name: '编辑验收清单' });
  await edit.getByLabel('预期结果 1').fill('只显示匹配订单，忽略大小写');
  await edit.getByRole('button', { name: '保存并重新核验' }).click();
  await expect(page.getByTestId('result-card')).toBeVisible({ timeout: TASK_RUN_TIMEOUT_MS });
  await expect(edit).toBeHidden();
  await expect(notice.getByLabel('我知道这些项未满足，仍然交付')).not.toBeChecked();
  await expect(merge).toBeDisabled();

  await checklist.getByText('查看清单与核验历史').click();
  const history = checklist.locator('details', { has: page.getByText(/^版本 1 ·/) }).last();
  await history.getByText(/^版本 1 ·/).click();
  await expect(history.getByText('预期：只显示匹配订单', { exact: false })).toBeVisible();
  await expect(history.getByText('false', { exact: true })).toBeVisible();
  await expect(history.getByText('未通过 · 命令', { exact: false })).toBeVisible();

  const currentHistory = checklist.locator('details', { has: page.getByText(/^版本 2 ·/) }).last();
  await currentHistory.getByText(/^版本 2 ·/).click();
  await expect(currentHistory.getByText('预期：只显示匹配订单，忽略大小写', { exact: false })).toBeVisible();

  // The user passes the AI item and accepts the failing command as not done, with a reason.
  await checklist
    .locator('details', { hasText: '按订单号搜索' })
    .getByRole('button', { name: '通过', exact: true })
    .click();
  await page.getByRole('dialog').getByLabel('说明').fill('亲自搜了一单');
  await page.getByRole('dialog').getByRole('button', { name: '通过', exact: true }).click();
  await expect(currentHistory.getByText('亲自搜了一单')).toBeVisible();
  await checklist.locator('details', { hasText: '单元测试通过' }).getByRole('button', { name: '接受未完成' }).click();
  const waive = page.getByRole('dialog');
  await expect(waive.getByRole('button', { name: '接受未完成' })).toBeDisabled();
  await waive.getByLabel('原因（必填）').fill('测试环境暂时没有数据库');
  await waive.getByRole('button', { name: '接受未完成' }).click();

  await expect(checklist).toContainText('2 项必需：全部满足');
  await expect(notice).toBeHidden();
  await merge.click();
  await expect(page.getByTestId('task-page').getByText('已完成', { exact: true }).first()).toBeVisible({
    timeout: TASK_RUN_TIMEOUT_MS,
  });

  const taskPath = new URL(page.url()).pathname;
  const saved = await request.get(`${API_BASE}${taskPath}/requirements`, { headers: AUTH });
  await expect(saved).toBeOK();
  const requirements = taskRequirementsSchema.parse(await saved.json());
  const previous = requirements.history.find((revision) => revision.seq === 1);
  const orderSearch = requirements.items.find((item) => item.title === '按订单号搜索');
  if (previous === undefined || orderSearch === undefined) throw new Error('没有保留原验收项和版本');
  const search = new URLSearchParams({ requirement: orderSearch.id, requirementRevision: previous.id });
  await page.goto(`${taskPath}?${search}`);
  const historicalItem = checklist.locator('strong').filter({ hasText: '按订单号搜索' });
  await expect(historicalItem).toBeFocused();
  await expect(historicalItem.locator('..')).toContainText('预期：只显示匹配订单 · 必需');
});

test('「直接开始」默认收起：展开后 Esc 收起并还焦点，开始任务模式下从标签换流程（36 §5）', async ({
  page,
  request,
}) => {
  const project = await createProject(request, null);
  await page.goto(`/?projectId=${project.id}`);
  const toggle = page.getByRole('button', { name: '添加资料与上下文', exact: true });
  const flows = page.getByRole('group', { name: '选择流程开始任务' });
  const menu = page.getByRole('menu', { name: '添加资料与上下文', exact: true });
  await expect(menu).toBeHidden();
  await expect(flows).toBeHidden();

  await toggle.press('Enter');
  await expect(menu).toBeVisible();
  await expect(menu.getByRole('menuitem').first()).toBeFocused();
  await menu.getByRole('menuitem', { name: '直接开始', exact: true }).press('Enter');
  await expect(menu).toBeHidden();
  await expect(flows).toBeVisible();
  // The panel comes before the foot, so opening moves focus into it.
  await expect(flows.getByRole('button', { name: '新功能开发', exact: true })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(flows).toBeHidden();
  await expect(toggle).toBeFocused();

  await pickWorkflow(page, '修 Bug');
  await expect(flows).toBeHidden();
  await expect(page.getByRole('textbox', { name: '需求', exact: true })).toBeFocused();
  const change = page.getByRole('button', { name: '换一个流程 · 开始任务 · 修 Bug' });
  await expect(change).toHaveAttribute('aria-expanded', 'false');
  await change.click();
  await expect(change).toHaveAttribute('aria-expanded', 'true');
  await expect(flows.getByRole('button', { name: '修 Bug', exact: true })).toBeFocused();
  await flows.getByRole('button', { name: '代码审查', exact: true }).click();
  await expect(page.getByText('开始任务 · 代码审查')).toBeVisible();
});
