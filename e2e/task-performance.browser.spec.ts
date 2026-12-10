import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PERF_DIAGNOSE_WORKFLOW_KEY, ThemeId } from '@aw/shared';
import { expect, test } from '@playwright/test';
import {
  createProject,
  GIT_HEAVY_SPECS_SLOW,
  git,
  passReview,
  patchSettings,
  queueTurn,
  submitResult,
  TASK_RUN_TIMEOUT_MS,
} from './helpers.ts';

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
  await expect(report.getByLabel('选择一个实验')).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('data-theme', ThemeId.Default);
  await report.screenshot({ animations: 'disabled', path: info.outputPath('performance-report-dark.png') });
});

test('从诊断选择实验后创建性能优化，用同一参数复验普通反馈改动并交付', async ({ page, request }, info) => {
  test.slow(GIT_HEAVY_SPECS_SLOW, '多个 Git 工作区与复验阶段');
  await page.setViewportSize({ width: 1400, height: 1200 });
  await patchSettings(request, { 'ui.theme': ThemeId.Codex, 'ui.mode': 'simple' });
  const project = await createProject(request, null);
  writeFileSync(join(project.repoPath, 'fixture.txt'), 'baseline');
  writeFileSync(
    join(project.repoPath, 'benchmark.mjs'),
    `
import { readFileSync, writeFileSync } from 'node:fs';
const content = readFileSync('fixture.txt', 'utf8');
const round = Number(process.argv[5]);
const improved = content.startsWith('optimized');
writeFileSync(process.argv[7], JSON.stringify({
  throughput: (improved ? 120 : 80) + round, p95: improved ? 18 : 27, p99: improved ? 44 : 65,
  errorRate: 0.005, backlogAfterDrain: 0
}));
process.exit(improved ? 0 : 1);
`,
  );
  git(project.repoPath, 'add', '-A');
  git(project.repoPath, 'commit', '-m', 'Benchmark fixture');
  await page.goto(`/projects/${project.id}`);
  await page.getByLabel('压测命令', { exact: true }).fill('node benchmark.mjs');
  await page.getByRole('region', { name: '项目' }).getByRole('button', { name: '保存修改' }).click();
  await expect(page.getByRole('status').getByText('已保存', { exact: true })).toBeVisible();

  const experiment = '只调整连接池参数并比较尾延迟';
  await page.goto(`/?projectId=${project.id}&workflow=${PERF_DIAGNOSE_WORKFLOW_KEY}`);
  await page.getByLabel('需求', { exact: true }).fill('检查尾延迟');
  await page.locator('input[type="file"]').setInputFiles({
    name: 'gc.log',
    mimeType: 'text/plain',
    buffer: Buffer.from('[gc] Pause Young 40ms'),
  });
  await queueTurn(request, project, { title: '诊断性能瓶颈' }, [
    {
      type: 'callTool',
      name: 'submit_result',
      args: {
        summary: '连接池可能限制吞吐量。',
        performanceDiagnosis: { candidates: [], additionalData: [], experiments: [experiment] },
      },
    },
  ]);
  const start = () => page.getByRole('main').getByRole('button', { name: /^开始(?:\s|$)/ });
  await start().click();
  const report = page.getByTestId('result-card');
  await report.getByLabel('选择一个实验').selectOption(experiment);
  await report.getByRole('link', { name: '据此优化' }).click();
  await expect(page.getByLabel('需求', { exact: true })).toHaveValue(experiment);
  await expect(start()).toBeDisabled();
  await page.getByLabel('每阶段压测轮数').fill('2');
  await page.getByLabel('允许改动的路径（每行一个 glob）').fill('fixture.txt');
  await queueTurn(request, project, { title: '实施优化实验' }, [
    { type: 'edit', file: 'fixture.txt', content: 'optimized' },
    submitResult('应用单项实验。'),
  ]);
  await queueTurn(request, project, { agent: 'aw-reviewer' }, [passReview]);
  await start().click();
  const table = report.getByRole('table', { name: '压测指标' });
  await expect(table).toBeVisible({ timeout: TASK_RUN_TIMEOUT_MS });
  await expect(table.getByText('81.5 ± 0.5')).toBeVisible();
  await expect(table.getByText('121.5 ± 0.5')).toBeVisible();
  await expect(table.getByText('达到压测阈值', { exact: true })).toHaveCount(2);
  await expect(table.getByText('未达到压测阈值', { exact: true })).toHaveCount(2);
  const reminder = page.getByRole('button', { name: '知道了', exact: true });
  while ((await reminder.count()) > 0) await reminder.first().click();
  await table.screenshot({ animations: 'disabled', path: info.outputPath('optimization-light.png') });
  await patchSettings(request, { 'ui.theme': ThemeId.Default });
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-theme', ThemeId.Default);
  while ((await reminder.count()) > 0) await reminder.first().click();
  await table.screenshot({ animations: 'disabled', path: info.outputPath('optimization-dark.png') });

  const previous = await table.locator('tbody tr').first().getByRole('cell').last().textContent();
  await queueTurn(request, project, { title: '按反馈修改' }, [
    { type: 'edit', file: 'fixture.txt', content: 'optimized after feedback' },
    submitResult('根据反馈调整。'),
  ]);
  await report.getByRole('button', { name: '让 AI 再改改…', exact: true }).click();
  const revise = page.getByRole('dialog', { name: '让 AI 再改改' });
  await revise.getByRole('textbox', { name: '告诉 AI 还需要怎么改……' }).fill('按相同路径调整参数。');
  await revise.getByRole('button', { name: '发送', exact: true }).click();
  await expect(report.getByText('根据反馈调整。')).toBeVisible({ timeout: TASK_RUN_TIMEOUT_MS });
  const merge = report.getByRole('button', { name: '合并到 main', exact: true });
  await merge.click();
  await expect(report.getByText('候选提交已改变，请重新验证性能改动后再交付。')).toBeVisible();

  await queueTurn(request, project, { agent: 'aw-reviewer' }, [passReview]);
  await report.getByRole('button', { name: '重新验证性能改动' }).click();
  await page
    .getByRole('dialog', { name: '重新验证性能改动' })
    .getByRole('button', { name: '重新验证性能改动' })
    .click();
  await expect(table.locator('tbody tr').first().getByRole('cell').last()).not.toHaveText(previous ?? '', {
    timeout: TASK_RUN_TIMEOUT_MS,
  });
  await merge.click();
  await expect(report.getByTestId('delivery-outcome')).toContainText('已合并到 main', { timeout: TASK_RUN_TIMEOUT_MS });
});
