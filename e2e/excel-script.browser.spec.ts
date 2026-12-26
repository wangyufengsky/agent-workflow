import { EXCEL_TOOL, ExcelVisibility, OFFICE_WORKER_TIMEOUT_MS } from '@aw/shared';
import { expect, type Page } from '@playwright/test';
import { newWorkbook } from '../packages/server/test/helpers/excel.ts';
import { test } from './assistant-fixtures.ts';
import { holdReply } from './collaboration-samples.ts';
import { API_BASE, AUTH } from './env.ts';
import { addFromMenu, createProject, deferredAppTool, patchSettings, queueAssistantTurn } from './helpers.ts';

test.beforeAll(async ({ request }) => {
  await createProject(request, null);
});

async function wideSheet(page: Page, name: string, code: string) {
  const book = newWorkbook();
  const sheet = book.addWorksheet('明细');
  const values = { AC1: '来源', BD1: '目标', EF1: '结果', AC2: '000', BD2: code, EF3: '保留', AC4: '009', BD4: '009' };
  for (const [address, value] of Object.entries(values)) sheet.getCell(address).value = value;
  sheet.getRow(4).hidden = true;
  const upload = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith('/attachments'));
  const chooser = page.waitForEvent('filechooser');
  await addFromMenu(page, '上传文件…');
  await (await chooser).setFiles({
    name,
    mimeType: 'application/octet-stream',
    buffer: Buffer.from(await book.xlsx.writeBuffer()),
  });
  const { id }: { id: string } = await (await upload).json();
  return id;
}

// 对话文件分两次读取工作簿信息和选中工作表。逐次等待对应内容，再核对结果单元格。
async function wideSheetPreview(page: Page, name: string) {
  const dialog = page.getByRole('dialog', { name });
  const worker = { timeout: OFFICE_WORKER_TIMEOUT_MS };
  await expect(dialog.getByRole('tab', { name: '明细', selected: true })).toBeVisible(worker);
  const rows = dialog.getByRole('tabpanel', { name: '明细' });
  await expect(rows).toContainText('AC1 = 来源', worker);
  await expect(rows).toContainText('BD1 = 目标');
  await expect(rows).toContainText('EF1 = 结果');
  return dialog;
}

test('宽表按 AC 和 BD 比较写 EF，首轮隐私选择生效，下载并用保存的 Skill 处理另一份表', async ({
  page,
  request,
}, info) => {
  info.setTimeout(info.timeout + 6 * OFFICE_WORKER_TIMEOUT_MS);
  await patchSettings(request, { 'ui.theme': 'codex' });
  await page.goto('/');
  const input = page.getByLabel('告诉助手，或开始任务', { exact: true });
  const send = page.getByRole('button', { name: '发送', exact: true });
  const visibility = page.getByRole('combobox', { name: /发送给模型的 Excel 内容/ });
  const attachment_id = await wideSheet(page, '宽表.xlsx', '009');
  await input.fill('核对 AC 和 BD 两列，在 EF 填结论');
  const pending = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  await page.route(
    '**/excel-visibility',
    async (route) => {
      started.resolve();
      await pending.promise;
      await route.continue();
    },
    { times: 1 },
  );
  await visibility.selectOption(ExcelVisibility.Structure);
  await started.promise;
  try {
    await expect(send).toBeDisabled();
  } finally {
    pending.resolve();
  }
  await expect(visibility).toHaveValue(ExcelVisibility.Structure);
  const plan = {
    inputs: { data: { attachment_id, sheet: '明细', columns: ['AC', 'BD'] } },
    output: { mode: 'copy', base: 'data', writeColumns: ['EF'], file: '核对.xlsx' },
    params: { ok: '匹配' },
    script:
      'function main(ctx){for(const {row,cells} of ctx.rows("data"))ctx.set("data",row,"EF",cells.AC===cells.BD?ctx.params.ok:"差异")}',
    checks: { requiredPerRow: ['EF'] },
  };
  await queueAssistantTurn(request, [
    deferredAppTool(EXCEL_TOOL, { ...plan, mode: 'run' }),
    { type: 'text', text: '已生成核对副本。' },
  ]);
  await send.click();
  const details = page.getByTestId('excel-run-details');
  await expect(details).toContainText('写入 2 个单元格', { timeout: 2 * OFFICE_WORKER_TIMEOUT_MS });
  const card = page.getByRole('region', { name: '助手生成的文件' });
  await card.getByRole('button', { name: '预览', exact: true }).click();
  const preview = await wideSheetPreview(page, '核对.xlsx');
  for (const cell of ['EF2 = 差异', 'EF3 = 保留', 'EF4 = 匹配']) await expect(preview).toContainText(cell);
  await preview.getByRole('button', { name: '关闭' }).click();
  const download = page.waitForEvent('download');
  await card.getByRole('button', { name: '下载', exact: true }).click();
  const savedFile = await download;
  expect(savedFile.suggestedFilename()).toBe('核对.xlsx');
  const copy = newWorkbook();
  await copy.xlsx.readFile(await savedFile.path());
  expect(copy.worksheets[0]?.getCell('EF2').value).toBe('差异');
  expect(copy.worksheets[0]?.getRow(4).hidden).toBe(true);
  await details.getByText('查看运行记录和脚本').click();
  await expect(details).toContainText('AC, BD');
  await expect(details).toContainText('原始行未随工具结果发送给模型');
  await details.getByRole('button', { name: '保存为 Skill' }).click();
  const editor = page.getByRole('dialog', { name: '把 Excel 脚本保存为 Skill' });
  await editor.getByRole('button', { name: 'excel-template.json', exact: true }).click();
  const recipe = await editor.getByLabel('excel-template.json', { exact: true }).inputValue();
  expect(recipe).toContain('parameterTypes');
  for (const privateValue of [attachment_id, '匹配', '核对.xlsx']) expect(recipe).not.toContain(privateValue);
  const saved = page.waitForResponse((r) => r.url().endsWith('/skills') && r.request().method() === 'POST');
  await editor.getByRole('button', { name: '保存 Skill', exact: true }).click();
  const { id, name }: { id: string; name: string } = await (await saved).json();
  try {
    await expect(editor).toHaveCount(0);
    await patchSettings(request, { 'ui.theme': 'dracula' });
    await page.goto('/');
    await input.fill(`/${name}`);
    await page.getByRole('option', { name: new RegExp(name) }).click();
    const second = await wideSheet(page, '另一个文件.xlsx', '000');
    await visibility.selectOption(ExcelVisibility.Headers);
    await expect(visibility).toHaveValue(ExcelVisibility.Headers);
    const template = {
      skill: name,
      file: '复用.xlsx',
      bindings: { data: { attachment_id: second } },
      params: { ok: '相同' },
    };
    await queueAssistantTurn(request, [
      deferredAppTool(EXCEL_TOOL, { mode: 'run', template }),
      { type: 'text', text: '已按相同规则处理。' },
    ]);
    await input.fill('复用模板，相同的写“相同”');
    await send.click();
    const latest = card.filter({ hasText: '复用.xlsx' });
    await expect(latest).toContainText('写入 2 个单元格', { timeout: 2 * OFFICE_WORKER_TIMEOUT_MS });
    await latest.getByRole('button', { name: '预览', exact: true }).click();
    const secondPreview = await wideSheetPreview(page, '复用.xlsx');
    await expect(secondPreview).toContainText('EF2 = 相同');
    await expect(secondPreview).toContainText('EF4 = 相同');
    await page.screenshot({ path: info.outputPath('wide-sheet.png') });
  } finally {
    expect((await request.delete(`${API_BASE}/skills/${id}`, { headers: AUTH })).status()).toBe(204);
    await patchSettings(request, { 'ui.theme': 'codex' });
  }
});

test('普通附件试算显示实际原值和变更，尚未发布文件', async ({ page, request }, info) => {
  info.setTimeout(info.timeout + 3 * OFFICE_WORKER_TIMEOUT_MS);
  await patchSettings(request, { 'ui.theme': 'codex' });
  await page.goto('/');
  const attachment_id = await wideSheet(page, '宽表.xlsx', '009');
  const definition = {
    inputs: { data: { attachment_id, sheet: '明细', columns: ['AC', 'BD'] } },
    output: { mode: 'copy', base: 'data', writeColumns: ['EF'], file: '试算.xlsx' },
    checks: { requiredPerRow: ['EF'], counts: { columns: ['EF'], labels: ['一致', '差异'] } },
    script:
      'function main(ctx){for(const {row,cells} of ctx.rows("data"))ctx.set("data",row,"EF",cells.AC===cells.BD?"一致":"差异")}',
  };
  await queueAssistantTurn(request, [
    deferredAppTool(EXCEL_TOOL, definition),
    { type: 'text', text: '试算完成，请核对。' },
  ]);
  await page.getByLabel('告诉助手，或开始任务', { exact: true }).fill('对比 AC 和 BD，先试算 EF 的结论。');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(page.getByText('试算完成，请核对。')).toBeVisible({ timeout: 3 * OFFICE_WORKER_TIMEOUT_MS });
  const action = page.getByTestId('assistant-action');
  await action.locator('summary').first().click();
  await expect(action.getByText('试算完成，尚未发布')).toBeVisible();
  await expect(action).toContainText('EF 列 · 一致 1 · 差异 1');
  await expect(action.getByRole('row').filter({ hasText: 'EF2' })).toContainText('差异');
  await expect(action.getByRole('row').filter({ hasText: 'EF4' })).toContainText('一致');
  await expect(page.getByRole('region', { name: '助手生成的文件' })).toHaveCount(0);
  await page.screenshot({ path: info.outputPath('trial.png') });
});

test('首条消息等待创建时只锁定已提交表格的可见范围', async ({ page }) => {
  await page.goto('/');
  const input = page.getByLabel('告诉助手，或开始任务', { exact: true });
  const column = (file: string) => page.getByRole('combobox', { name: '发送给模型的 Excel 内容 · ' + file });
  await wideSheet(page, '首份.xlsx', '009');
  await column('首份.xlsx').selectOption(ExcelVisibility.Structure);
  await expect(column('首份.xlsx')).toHaveValue(ExcelVisibility.Structure);
  await input.fill('只核对结构');
  const creating = await holdReply(page, API_BASE + '/assistant/conversations');
  try {
    await input.press('Enter');
    await creating.received;
    await expect(column('首份.xlsx')).toBeDisabled();
    await wideSheet(page, '补充.xlsx', '001');
    await column('补充.xlsx').selectOption(ExcelVisibility.Headers);
    await expect(column('补充.xlsx')).toHaveValue(ExcelVisibility.Headers);
  } finally {
    creating.release();
  }
  await expect(page.getByTestId('home-messages')).toContainText('只核对结构');
  await expect(column('首份.xlsx')).toHaveCount(0);
  await expect(column('补充.xlsx')).toHaveValue(ExcelVisibility.Headers);
  await expect(column('补充.xlsx')).toBeEnabled();
});
