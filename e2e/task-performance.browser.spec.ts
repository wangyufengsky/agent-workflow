import { PERF_DIAGNOSE_WORKFLOW_KEY, ThemeId } from '@aw/shared';
import { expect, test } from '@playwright/test';
import { createProject, patchSettings, queueTurn, TASK_RUN_TIMEOUT_MS } from './helpers.ts';

test.afterEach(({ request }) => patchSettings(request, { 'ui.theme': ThemeId.Codex }));

test('诊断启动说明随输入变化，已保存的结构化报告可重开', async ({ page, request }, info) => {
  await patchSettings(request, { 'ui.theme': ThemeId.Codex, 'ui.mode': 'simple' });
  const project = await createProject(request, null);
  const home = `/?projectId=${project.id}&workflow=${PERF_DIAGNOSE_WORKFLOW_KEY}`;
  const requirement = '检查 GC 暂停和尾延迟';
  await page.goto(home);
  await page.getByLabel('需求', { exact: true }).fill(requirement);
  await expect(page.getByText('请添加诊断附件，或在项目设置中配置压测命令。')).toBeVisible();
  await expect(page.getByRole('main').getByRole('button', { name: /^开始(?:\s|$)/ })).toBeDisabled();

  await page.goto(`/projects/${project.id}`);
  await page.getByLabel('压测命令', { exact: true }).fill('node benchmark.mjs');
  await page.getByRole('region', { name: '项目' }).getByRole('button', { name: '保存修改' }).click();
  await expect(page.getByRole('status').getByText('已保存', { exact: true })).toBeVisible();
  await page.goto(home);
  await page.getByLabel('需求', { exact: true }).fill(requirement);
  await expect(page.getByText('本次将运行一次压测命令：node benchmark.mjs')).toBeVisible();
  await page.locator('input[type="file"]').setInputFiles({
    name: 'gc.log',
    mimeType: 'text/plain',
    buffer: Buffer.from('[gc] Pause Young 40ms'),
  });
  await expect(page.getByText('本次将根据已上传的附件诊断。')).toBeVisible();
  await queueTurn(request, project, { title: '诊断性能瓶颈' }, [
    {
      type: 'callTool',
      name: 'submit_result',
      args: {
        summary: '需进一步核对 GC 暂停与尾延迟的关系。',
        performanceDiagnosis: {
          candidates: [{ cause: '年轻代回收暂停', evidence: ['GC 日志记录 40ms 暂停'], alternatives: ['连接池排队'] }],
          additionalData: ['补采暂停时间与请求延迟的对齐曲线'],
          experiments: ['保持负载不变，对比收集器的尾延迟'],
        },
      },
    },
  ]);
  await page
    .getByRole('main')
    .getByRole('button', { name: /^开始(?:\s|$)/ })
    .click();
  const report = page.getByTestId('result-card');
  await expect(report.getByRole('heading', { name: '候选原因' })).toBeVisible({ timeout: TASK_RUN_TIMEOUT_MS });
  await expect(report.getByText('GC 日志记录 40ms 暂停')).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('data-theme', ThemeId.Codex);
  await report.screenshot({ animations: 'disabled', path: info.outputPath('performance-report-light.png') });
  await patchSettings(request, { 'ui.theme': ThemeId.Default });
  await page.reload();
  await expect(report.getByText('保持负载不变，对比收集器的尾延迟')).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('data-theme', ThemeId.Default);
  await report.screenshot({ animations: 'disabled', path: info.outputPath('performance-report-dark.png') });
});
