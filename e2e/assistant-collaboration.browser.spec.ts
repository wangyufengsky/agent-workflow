import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect } from '@playwright/test';
import { diagnosticServer } from '../packages/server/test/helpers/language-server.ts';
import { test } from './assistant-fixtures.ts';
import { API_BASE, AUTH } from './env.ts';
import { createProject, openWorkspaceTab } from './helpers.ts';

test('从委派卡查看结果、打开子对话并返回父对话汇总，语言诊断定位目标行列并在修复后清除', async ({ page, request }) => {
  const project = await createProject(request, null);
  const directory = project.repoPath;
  const file = join(directory, 'source.ts');
  await writeFile(file, 'first\nsecond\n   broken\n');
  await writeFile(join(directory, 'lang.mjs'), diagnosticServer);
  await writeFile(
    join(directory, 'opencode.json'),
    JSON.stringify({
      lsp: { fixture: { command: [process.execPath, join(directory, 'lang.mjs'), 'pull'], extensions: ['.ts'] } },
    }),
  );
  expect(
    (
      await request.put(API_BASE + '/assistant/development/trust', {
        headers: AUTH,
        data: { projectId: project.id, trusted: true },
      })
    ).ok(),
  ).toBeTruthy();
  const created = await request.post(API_BASE + '/assistant/development/conversations', {
    headers: AUTH,
    data: { projectId: project.id, kind: 'direct', agentId: 'build' },
  });
  expect(created.ok()).toBeTruthy();
  const { id }: { id: string } = await created.json();
  async function queue(agent: string, text: string) {
    const response = await request.post(API_BASE + '/dev/fake-opencode/scripts', {
      headers: AUTH,
      data: { match: { agent, directory }, steps: [{ type: 'text', text }] },
    });
    expect(response.ok()).toBeTruthy();
  }
  await queue('aw-development-readonly', '已找到 source.ts 第 3 行。');
  await page.goto('/?conversation=' + id);
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  await page.getByRole('region', { name: '对话工具' }).getByRole('button', { name: /^协作/ }).click();
  await button('委派给 Agent').click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('工作目标').fill('查找异常内容');
  await dialog.getByLabel('预期输出').fill('提供文件和行号');
  await button('开始委派').click();
  await expect(dialog).toContainText('已找到 source.ts 第 3 行。');
  await button('查看子对话与工具记录').click();
  await expect(page.getByTestId('home-messages')).toContainText('已找到 source.ts 第 3 行。');
  await page.getByRole('link', { name: '返回主会话' }).click();
  await queue('aw-development-build', '汇总完成，见第 3 行。');
  await button('委派 1').click();
  await button('汇总结果').click();
  await expect(page.getByTestId('home-messages')).toContainText('汇总完成，见第 3 行。');
  await openWorkspaceTab(page, '工具');
  const paths = page.getByLabel('工作区相对路径，每行一个');
  await paths.fill('source.ts');
  await button('检查诊断').click();
  await expect(page.getByText('fixture: expected a value')).toBeVisible();
  await page.getByLabel('按严重程度筛选').selectOption('warning');
  await expect(page.getByText('当前筛选没有匹配项。')).toBeVisible();
  await page.getByLabel('按严重程度筛选').selectOption('error');
  await button('错误 · 第 3 行，第 4 列').click();
  const preview = page.getByLabel('文件预览', { exact: true });
  await expect(preview).toHaveValue(/broken/);
  await expect(preview).toHaveJSProperty('selectionStart', 'first\nsecond\n   '.length);
  await writeFile(file, 'first\nsecond\n   fixed\n');
  await openWorkspaceTab(page, '工具');
  await button('检查诊断').click();
  await expect(page.getByText('服务已报告无诊断')).toBeVisible();
  await expect(page.getByText('fixture: expected a value')).toHaveCount(0);
});
