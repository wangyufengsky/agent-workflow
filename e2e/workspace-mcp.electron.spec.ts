import { mkdtempSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ThemeId } from '@aw/shared';
import { _electron as electron, expect, test } from '@playwright/test';
import { createRepo, openWorkspaceTab } from './helpers.ts';

// 先让 OpenCode 正常连接。仅在用户打开清单后制造错误，避免把初始化失败当成读取失败。
const service = `
import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
for await (const line of createInterface({ input: process.stdin })) {
  const { method, id, params } = JSON.parse(line);
  if (id === undefined) continue;
  const result = method === 'initialize'
    ? {protocolVersion:params.protocolVersion, serverInfo:{name:'fixture',version:'1.0.0'}, capabilities:{tools:{}}}
    : {tools:[{name:process.argv[2],inputSchema:{type:'object'}}]};
  const error = method === 'tools/list' && process.argv[3] && existsSync(process.argv[3])
    ? {code:-32603, message:'privateFixture: permission denied'} : undefined;
  console.log(JSON.stringify({jsonrpc:'2.0',id,...(error?{error}:{result})}));
}`;

test('已连接的 MCP 在清单失败时提示重新检查，修正后可授权，不影响另一服务', async ({ request }, info) => {
  const dir = mkdtempSync(join(tmpdir(), 'aw-mcp-'));
  const config = join(dir, 'opencode.json');
  const endpoint = join(dir, 'service.mjs');
  const state = join(dir, 'invalid');
  writeFileSync(endpoint, service);
  writeFileSync(
    config,
    JSON.stringify({
      mcp: {
        git: { type: 'local', command: [process.execPath, endpoint, 'lab_issues'] },
        git_lab: { type: 'local', command: [process.execPath, endpoint, 'issues'] },
        reports: { type: 'local', command: [process.execPath, endpoint, 'read_report', state] },
        calendar: { type: 'local', command: [process.execPath, endpoint, 'today'] },
      },
    }),
  );
  const app = await electron.launch({
    args: ['apps/desktop', `--user-data-dir=${join(dir, 'profile')}`],
    env: { ...process.env, OPENCODE_CONFIG: config, OPENCODE_DB: join(dir, 'opencode.db') },
  });
  try {
    const page = await app.firstWindow();
    await expect(page.getByRole('heading', { name: '欢迎使用 Agent Workflow' })).toBeVisible();
    const token = await page.evaluate(() => window.aw?.apiToken);
    const headers = { Authorization: `Bearer ${token}` };
    const origin = new URL(page.url()).origin;
    const api = `${origin}/api/v1`;
    const project = await request.post(`${api}/projects`, { headers, data: { repoPath: createRepo() } });
    expect(project.status()).toBe(201);
    const { id: projectId } = await project.json();
    const conversation = await request.post(`${api}/assistant/development/conversations`, {
      headers,
      data: { projectId, kind: 'direct', agentId: 'build' },
    });
    expect(conversation.status()).toBe(201);
    const { id } = await conversation.json();
    await page.goto(`${origin}/?conversation=${id}`);
    // 欢迎页出现时 OpenCode 可能仍在启动。读取工具清单前先等到运行实例就绪。
    await expect(page.getByRole('link', { name: 'OpenCode 运行中', exact: true })).toBeVisible();
    await openWorkspaceTab(page, '工具');
    const reports = page.getByRole('region', { name: 'reports', exact: true });
    const calendar = page.getByRole('region', { name: 'calendar', exact: true });
    await expect(reports).toContainText('已连接');
    await calendar.getByRole('button', { name: '在此对话启用' }).click();
    await expect(calendar).toContainText('today · 本对话已授权');
    const git = page.getByRole('region', { name: 'git', exact: true });
    const lab = page.getByRole('region', { name: 'git_lab', exact: true });
    await lab.getByRole('button', { name: '断开' }).click();
    await expect(lab.getByRole('button', { name: '连接', exact: true })).toBeEnabled();
    await git.getByRole('button', { name: '在此对话启用' }).click();
    await expect(git).toContainText('lab_issues · 本对话已授权');
    await lab.getByRole('button', { name: '连接', exact: true }).click();
    await expect(git.getByRole('alert')).toContainText('服务「git」和「git_lab」都提供「git_lab_issues」');
    for (const theme of [ThemeId.Default, ThemeId.Codex]) {
      await expect(await request.patch(`${api}/settings`, { headers, data: { 'ui.theme': theme } })).toBeOK();
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      await git.scrollIntoViewIfNeeded();
      await page.screenshot({ path: info.outputPath(`ownership-${theme}.png`), animations: 'disabled', scale: 'css' });
    }
    await lab.getByRole('button', { name: '断开' }).click();
    await expect(git.getByRole('alert')).toHaveCount(0);
    await expect(git).toContainText('lab_issues · 本对话已授权');
    writeFileSync(state, 'invalid');
    await reports.getByRole('button', { name: '查看工具' }).click();
    await expect(reports.getByRole('alert')).toContainText('工具列表读取失败');
    await expect(reports).not.toContainText('privateFixture');
    await expect(reports).toContainText('已连接 · 本对话未授权');
    await expect(calendar).toContainText('today · 本对话已授权');
    for (const theme of [ThemeId.Codex, ThemeId.Default]) {
      await expect(await request.patch(`${api}/settings`, { headers, data: { 'ui.theme': theme } })).toBeOK();
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      await expect(reports.getByRole('button', { name: '重新检查' })).toBeEnabled();
      await reports.screenshot({ path: info.outputPath(`reports-${theme}.png`), animations: 'disabled' });
    }
    renameSync(state, join(dir, 'fixed'));
    await reports.getByRole('button', { name: '重新检查' }).click();
    await expect(reports).toContainText('read_report · 本对话未授权');
    await expect(reports.getByRole('alert')).toHaveCount(0);
    await reports.getByRole('button', { name: '在此对话启用' }).click();
    await expect(reports).toContainText('read_report · 本对话已授权');
    await expect(calendar).toContainText('today · 本对话已授权');

    // 保持工具页打开。另一入口切换到 Plan 时可以撤销自己的授权，但不能启用服务。
    const switchRole = async (agentId: string) => {
      await expect(
        await request.patch(`${api}/assistant/conversations/${id}`, { headers, data: { agentId } }),
      ).toBeOK();
    };
    await switchRole('plan');
    await expect(reports).toContainText('本对话保留了授权，当前不可用');
    await expect(reports).toContainText('read_report · 当前不可用');
    await expect(reports).not.toContainText('本对话未授权');
    await expect(reports.getByRole('button', { name: '在此对话启用' })).toHaveCount(0);
    const revoke = reports.getByRole('button', { name: '在此对话停用' });
    await expect(revoke).toBeEnabled();
    for (const theme of [ThemeId.Default, ThemeId.Codex]) {
      await expect(await request.patch(`${api}/settings`, { headers, data: { 'ui.theme': theme } })).toBeOK();
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      await reports.scrollIntoViewIfNeeded();
      await page.screenshot({
        path: info.outputPath(`saved-grant-${theme}.png`),
        animations: 'disabled',
        scale: 'css',
      });
    }
    await revoke.click();
    await expect(revoke).toHaveCount(0);
    await switchRole('build');
    await expect(reports.getByRole('button', { name: '在此对话启用' })).toBeEnabled();
    await expect(reports).toContainText('read_report · 本对话未授权');
    await expect(calendar).toContainText('today · 本对话已授权');
  } finally {
    await app.close();
  }
});
