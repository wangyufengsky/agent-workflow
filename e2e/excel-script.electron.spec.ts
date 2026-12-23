import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ExcelVisibility, PermissionMode } from '@aw/shared';
import { _electron as electron, expect, test } from '@playwright/test';
import { newWorkbook } from '../packages/server/test/helpers/excel.ts';
import {
  compareRequest,
  javaExcelSkill,
  messageWorkbook,
  syntheticMarker,
} from '../packages/server/test/helpers/excel-skill.ts';
import { TEST_MODEL } from '../packages/server/test/helpers/model.ts';
import { addFromMenu, createRepo } from './helpers.ts';

const shots = 'screenshots/electron/excel-script';
const waitForModel = 5 * 60_000;

test('桌面真实模型选择 Skill，经 Python 和 Java CLI 批量转换，回填后预览、下载并保存模板', async ({ request }) => {
  test.setTimeout(12 * 60_000);
  const dir = mkdtempSync(join(tmpdir(), 'aw-excel-e2e-'));
  const app = await electron.launch({
    args: ['apps/desktop', `--user-data-dir=${join(dir, 'profile')}`],
  });
  const page = await app.firstWindow();
  try {
    await expect(page.getByRole('heading', { name: '欢迎使用 Agent Workflow' })).toBeVisible({ timeout: 60_000 });
    const token = await page.evaluate(() => window.aw?.apiToken);
    const headers = { Authorization: `Bearer ${token}` };
    const origin = new URL(page.url()).origin;
    const api = `${origin}/api/v1`;
    await expect(
      await request.patch(`${api}/settings`, { headers, data: { 'ai.defaultModel': TEST_MODEL, 'ui.theme': 'codex' } }),
    ).toBeOK();
    expect((await request.post(`${api}/projects`, { headers, data: { repoPath: createRepo() } })).status()).toBe(201);
    const prepared = await request.post(`${api}/skills`, { headers, data: await javaExcelSkill() });
    expect(prepared.status()).toBe(201);
    const conversation = await request.post(`${api}/assistant/conversations`, {
      headers,
      data: { title: 'Excel 批量核对', permissionMode: PermissionMode.Ask },
    });
    expect(conversation.status()).toBe(201);
    const { id }: { id: string } = await conversation.json();
    await page.goto(`${origin}/?conversation=${id}`);
    await expect(page.getByRole('link', { name: 'OpenCode 运行中', exact: true })).toBeVisible({ timeout: 60_000 });
    const input = page.getByLabel('告诉助手，或开始任务', { exact: true });
    await input.fill('/message-normalizer');
    await page.getByRole('option', { name: /message-normalizer/ }).click();
    const { book, expected, records } = messageWorkbook(19);
    const chooser = page.waitForEvent('filechooser');
    await addFromMenu(page, '上传文件…');
    await (await chooser).setFiles({
      name: '报文.xlsx',
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      buffer: Buffer.from(await book.xlsx.writeBuffer()),
    });
    const visibility = page.getByRole('combobox', { name: /发送给模型的 Excel 内容/ });
    await visibility.selectOption(ExcelVisibility.Structure);
    await expect(visibility).toHaveValue(ExcelVisibility.Structure);
    await input.fill(compareRequest);
    await expect(page.getByRole('button', { name: '发送', exact: true })).toBeEnabled({ timeout: 30_000 });
    await page.screenshot({ path: join(shots, '01-request.png'), scale: 'css' });
    await page.getByRole('button', { name: '发送', exact: true }).click();
    const allow = page.getByRole('button', { name: '允许一次', exact: true });
    const permission = page.locator('section[data-tone="wait"]').filter({ has: allow });
    await expect(permission).toBeVisible({ timeout: waitForModel });
    for (const text of [
      'message-normalizer',
      'normalize',
      '可能读取文件或访问网络',
      '处理范围',
      'scripts/convert.py',
      'lib/convert.jar',
      `${records} 条`,
      '报文.xlsx',
    ])
      await expect(permission).toContainText(text);
    await expect(permission).toContainText(/(A\+C|C\+A) → E/);
    await expect(permission).toContainText(/(B\+D|D\+B) → F/);
    await expect(permission).not.toContainText(syntheticMarker);
    await permission.screenshot({ path: join(shots, '01-approval.png'), scale: 'css' });
    await allow.click();
    const details = page.getByTestId('excel-run-details');
    await expect(details).toContainText('写入 38 个单元格', { timeout: waitForModel });
    await expect(details).toContainText('2 处异常');
    await expect(details).toContainText('message-normalizer v1');
    await expect
      .poll(
        async () => {
          const current = await request.get(`${api}/assistant/conversations/${id}`, { headers });
          return (await current.json()).busy;
        },
        { timeout: waitForModel },
      )
      .toBe(false);
    const card = page.getByRole('region', { name: '助手生成的文件' });
    await expect(card).toHaveCount(1);
    await card.getByRole('button', { name: '预览', exact: true }).click();
    const preview = page.getByRole('dialog', { name: '核对结果.xlsx' });
    await expect(preview).toContainText('转换失败');
    await expect(preview).toContainText('缺失');
    await page.screenshot({ path: join(shots, '02-output.png'), scale: 'css' });
    await page.keyboard.press('Escape');
    const url = `${api}/assistant/conversations/${id}/files/raw?path=${encodeURIComponent('@local-excel/核对结果.xlsx')}`;
    const file = await request.get(url, { headers });
    expect(file.status()).toBe(200);
    const out = newWorkbook();
    await out.xlsx.load(Uint8Array.from(await file.body()).buffer);
    for (const [row, answer] of expected) {
      expect(['E', 'F'].map((col) => out.getWorksheet('报文')?.getCell(col + row).value)).toEqual(answer);
    }
    await details.getByText('查看运行记录和脚本').click();
    await expect(details).toContainText('已回读核验');
    await expect(details).toContainText('E9 · 转换失败（来源 A9）');
    await expect(details).toContainText('F11 · 缺失（来源 D11）');
    await details.getByText('本次脚本').click();
    await expect(details.locator('pre').last()).toContainText('main');
    await details.getByText('本次脚本').click();
    await details.scrollIntoViewIfNeeded();
    await details.screenshot({ path: join(shots, '03-run-details.png'), scale: 'css' });
    await page.screenshot({ path: join(shots, '03-receipt.png'), scale: 'css' });
    await details.getByRole('button', { name: '保存为 Skill' }).click();
    const editor = page.getByRole('dialog', { name: '把 Excel 脚本保存为 Skill' });
    await editor.getByRole('button', { name: 'excel-template.json', exact: true }).click();
    const recipe = await editor.getByLabel('excel-template.json', { exact: true }).inputValue();
    for (const field of ['actionVersions', 'message-normalizer', 'headerHash', 'main']) expect(recipe).toContain(field);
    for (const raw of ['attachment_id', '@local-excel', '报文.xlsx', syntheticMarker])
      expect(recipe).not.toContain(raw);
    const saved = page.waitForResponse((r) => r.url() === `${api}/skills` && r.request().method() === 'POST');
    await editor.getByRole('button', { name: '保存 Skill', exact: true }).click();
    expect((await saved).status()).toBe(201);
    await expect(editor).toHaveCount(0);
  } catch (error) {
    await page.screenshot({ path: join(shots, 'failed.png'), scale: 'css' });
    throw error;
  } finally {
    await app.close();
  }
});
