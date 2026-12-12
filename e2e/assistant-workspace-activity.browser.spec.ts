import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect } from '@playwright/test';
import { test } from './assistant-fixtures.ts';
import { API_BASE, AUTH } from './env.ts';
import { createProject, patchSettings } from './helpers.ts';

test('从项目定位目录占用、取消等待并从项目下释放空闲独立工作区', async ({ page, request }) => {
  await patchSettings(request, { 'ui.theme': 'codex' });
  const project = await createProject(request, null);
  const owned: string[] = [];
  async function open(kind: 'direct' | 'isolated') {
    const response = await request.post(`${API_BASE}/assistant/development/conversations`, {
      headers: AUTH,
      data: { projectId: project.id, kind, agentId: 'build' },
    });
    expect(response.status()).toBe(201);
    const c: { id: string; workspace: { directory: string } } = await response.json();
    owned.push(c.id);
    return c;
  }
  async function send(id: string, text: string) {
    const response = await request.post(`${API_BASE}/assistant/conversations/${id}/messages`, {
      headers: AUTH,
      data: { text, context: { page: 'home', params: {} } },
    });
    expect(response.ok()).toBe(true);
  }
  try {
    const first = await open('direct');
    const second = await open('direct');
    const isolated = await open('isolated');
    await writeFile(join(project.repoPath, 'note.txt'), '本地编辑');
    const enqueue = await request.post(`${API_BASE}/dev/fake-opencode/scripts`, {
      headers: AUTH,
      data: {
        match: { agent: 'aw-development-build', directory: project.repoPath },
        steps: [{ type: 'text', text: '已收到' }, { type: 'hang' }],
      },
    });
    expect(enqueue.ok()).toBe(true);
    await send(first.id, '正在生成代码');
    await send(second.id, '排队补充测试');
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/');
    const overview = async () => {
      await page.getByRole('button', { name: '项目信息与操作 · ' + project.name, exact: true }).click();
      await page.getByRole('button', { name: project.name + ' · 会话与工作区', exact: true }).click();
    };
    await overview();
    const dialog = page.getByRole('dialog');
    const writer = dialog.getByRole('region', { name: '正在生成代码' });
    const queued = dialog.getByRole('region', { name: '排队补充测试' });
    await expect(writer).toContainText('写入占用');
    await expect(writer).toContainText('1 个变更');
    await expect(writer).toContainText(project.repoPath);
    await expect(queued).toContainText('等待写入');
    await expect(queued.getByRole('button', { name: '新建独立工作区' })).toBeVisible();
    await page.screenshot({ path: test.info().outputPath('workspace-activity-light.png'), animations: 'disabled' });
    await queued.getByRole('button', { name: '取消等待' }).click();
    await expect(queued).toContainText('空闲');
    await expect(writer).toContainText('写入占用');
    await writer.getByRole('button', { name: '停止运行' }).click();
    await expect(writer).toContainText('空闲');
    await writer.getByRole('link', { name: '正在生成代码' }).click();
    await expect(page).toHaveURL(new RegExp(first.id));
    await overview();
    await expect(dialog).toContainText(isolated.workspace.directory);
    await dialog.getByRole('button', { name: '检查与释放' }).click();
    await dialog.getByRole('button', { name: '释放工作区' }).click();
    await dialog.getByRole('button', { name: '确认释放' }).click();
    await expect(dialog).not.toContainText(isolated.workspace.directory);
    expect(existsSync(isolated.workspace.directory)).toBe(false);
    expect(existsSync(join(project.repoPath, 'note.txt'))).toBe(true);
  } finally {
    for (const id of owned) await request.delete(`${API_BASE}/assistant/conversations/${id}`, { headers: AUTH });
  }
});
