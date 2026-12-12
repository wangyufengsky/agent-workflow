import { expect, test } from '@playwright/test';
import { createProject, patchSettings } from './helpers.ts';

// What simple mode shows (38, D158): eight sidebar items, six workflow chips under「直接开始」with the others under
//「更多流程」, no theme switch in the header.

test('简单模式：侧栏 8 项、顶栏没有主题切换；「直接开始」6 个流程，其余在「更多流程」里', async ({ page, request }) => {
  await patchSettings(request, { 'ui.theme': 'codex', 'ui.mode': 'simple' });
  await createProject(request, null);
  await page.goto('/');

  const nav = page.getByRole('navigation', { name: 'Agent Workflow' });
  // Besides the items: the「开始任务」button above them and the runtime chip below;「任务」may carry the inbox count.
  await expect(nav.getByRole('link')).toHaveText([
    '开始任务',
    '主页',
    /^任务\d*$/,
    '项目',
    '知识问答',
    '助手记忆',
    '浏览器',
    '我的 Skill',
    '设置',
    /opencode/,
  ]);
  await expect(page.getByRole('combobox', { name: '切换主题' })).toHaveCount(0);

  await page.getByRole('button', { name: '直接开始', exact: true }).click();
  const panel = page.getByRole('group', { name: '选择流程开始任务' });
  const primary = ['新功能开发', '前端开发', '修 Bug', '补单元测试', '代码审查', '重构'];
  await expect(panel.getByRole('button', { name: new RegExp(`^(?:${primary.join('|')})$`) })).toHaveText(primary);
  for (const name of primary) await expect(panel.getByRole('button', { name, exact: true })).toBeVisible();
  const more = page.getByRole('list', { name: '更多流程' });
  await expect(more).toBeHidden();
  await panel.getByRole('button', { name: /^更多流程/ }).click();
  await expect(more.getByRole('button')).toHaveText([
    /^文档与表格/,
    /^功能测试/,
    /^浏览器测试/,
    /^新老系统业务比对/,
    /^版本比对审查/,
    /^安全审查/,
    /^清理告警/,
    /^性能诊断/,
    /^性能优化/,
    /^方案设计/,
    /^详细设计/,
    /^需求拆解/,
  ]);
  await expect(more.getByRole('button', { name: /^功能测试/ })).toBeVisible();
  await expect(more.getByRole('button', { name: /浏览器测试/ })).toBeVisible();
  // The next click can target the submit button as soon as task mode is shown.
  const [closedHeight] = await Promise.all([
    panel.evaluate(
      (el) =>
        new Promise<number>((resolve) => {
          el.addEventListener('click', () => requestAnimationFrame(() => resolve(el.getBoundingClientRect().height)), {
            once: true,
          });
        }),
    ),
    more.getByRole('button', { name: /浏览器测试/ }).click(),
  ]);
  expect(closedHeight).toBe(0);
  const submitBrowserTest = page.getByRole('main').getByRole('button', { name: /^开始(?:\s|$)/ });
  await page.getByRole('textbox', { name: '需求' }).fill('验证订单表单');
  await expect(submitBrowserTest).toBeDisabled();
  const scopeApproval = page.getByRole('checkbox', { name: /我确认这是测试环境/ });
  await page.getByLabel('测试地址').fill('/orders');
  await page.getByLabel('允许写入的接口').fill('POST /api/orders');
  await expect(scopeApproval).toBeEnabled();
  await scopeApproval.check();
  await expect(submitBrowserTest).toBeEnabled();
  await page.getByLabel('允许写入的接口').fill('DELETE /api/orders');
  await expect(scopeApproval).not.toBeChecked();
  await expect(submitBrowserTest).toBeDisabled();
  await page.getByRole('button', { name: /^换一个流程/ }).click();
  await more.getByRole('button', { name: /安全审查/ }).click();
  await expect(page.getByText('开始任务 · 安全审查')).toBeVisible();

  // Pro mode lists the moved pages in its own group.
  await patchSettings(request, { 'ui.mode': 'pro' });
  await page.reload();
  for (const name of ['助手记忆', '我的 Skill', 'PPT', '质量与用量', '团队']) {
    await expect(nav.getByRole('link', { name, exact: true })).toBeVisible();
  }
  await patchSettings(request, { 'ui.mode': 'simple' });
});
