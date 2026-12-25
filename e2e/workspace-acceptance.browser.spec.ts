import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ThemeId } from '@aw/shared';
import { expect, type Locator } from '@playwright/test';
import { test } from './assistant-fixtures.ts';
import { API_BASE, AUTH } from './env.ts';
import { box, createProject, patchSettings } from './helpers.ts';

test('阅读、长列表和分屏在常用窗口可操作，最小窗口能引用中文路径并回到输入框', async ({ page, request }, info) => {
  const project = await createProject(request, null);
  const name = '订单与结算';
  const folder = '服务端/订单处理与交易记录/按日期查询和回调通知';
  const filename = '核对退款后再次登记的金额.ts';
  await mkdir(join(project.repoPath, folder), { recursive: true });
  await writeFile(
    join(project.repoPath, folder, filename),
    [
      '// 同一笔退款只登记一次。金额的单位是分。',
      'export function total(entries: Map<string, number>) {',
      '  let amount = 0;',
      '  for (const value of entries.values()) {',
      '    amount += value;',
      '  }',
      '  return amount;',
      '}',
    ].join('\n'),
  );
  const projectId = project.id;
  await expect(await request.patch(API_BASE + '/projects/' + projectId, { headers: AUTH, data: { name } })).toBeOK();
  const settings = await request.get(API_BASE + '/settings', { headers: AUTH });
  await expect(settings).toBeOK();
  const saved = await settings.json();
  const chats: string[] = [];
  const create = async (path: string, data: object) => {
    const result = await request.post(API_BASE + '/assistant/' + path, { headers: AUTH, data: { projectId, ...data } });
    await expect(result).toBeOK();
    const { id }: { id: string } = await result.json();
    chats.push(id);
    return id;
  };
  const button = (label: string) => page.getByRole('button', { name: label, exact: true });
  const input = page.getByLabel('告诉助手，或开始任务', { exact: true });
  const shot = (file: string) =>
    page.screenshot({ path: info.outputPath(file + '.png'), scale: 'css', animations: 'disabled' });
  const inside = async (loc: Locator, width: number) => {
    await expect(loc).toBeInViewport({ ratio: 1 });
    const r = await box(loc);
    expect(r.left).toBeGreaterThanOrEqual(0);
    expect(r.right).toBeLessThanOrEqual(width);
    expect(r.bottom).toBeLessThanOrEqual(700);
    expect(r.width).toBeGreaterThan(16);
  };
  const expectToolbar = async (width: number) => {
    const controls = [
      button('添加资料与上下文'),
      page.getByRole('button', { name: /^对话权限 ·/ }),
      button('发送'),
    ] as const;
    for (const control of controls) await inside(control, width);
    const [add, permission, send] = await Promise.all([box(controls[0]), box(controls[1]), box(controls[2])]);
    // 同一行的控件必须有共同的纵向范围，且不能在水平方向相互遮挡。
    expect(Math.max(add.top, permission.top, send.top)).toBeLessThan(
      Math.min(add.bottom, permission.bottom, send.bottom),
    );
    expect(add.right).toBeLessThanOrEqual(permission.left);
    expect(permission.right).toBeLessThanOrEqual(send.left);
  };
  try {
    for (const title of [
      '首笔入账',
      '新对话', // 未重命名的历史与新建按钮同名。
      '对账结果',
      '月结报表',
      '重复通知',
      '异步导出',
      '批量确认',
      '跨日退款',
      '差额计算',
      '延时查询',
      '回调重放',
      '重复退款',
    ]) {
      await create('conversations', { title });
    }
    const id = await create('development/conversations', { kind: 'direct', agentId: 'plan' });
    const script = await request.post(API_BASE + '/dev/fake-opencode/scripts', {
      headers: AUTH,
      data: {
        match: { directory: project.repoPath },
        steps: [
          {
            type: 'text',
            text: '先核对退款单号，再按唯一单号累加金额。\n\n### 我会检查三种情况\n\n1. 重复收到同一笔退款的回调。\n2. 一笔订单分两次退款。\n3. 第二次回调跨日到达。\n\n验证时会同时比较笔数和总金额，保留原始流水。',
          },
        ],
      },
    });
    await expect(script).toBeOK();
    await page.setViewportSize({ width: 1440, height: 700 });
    await page.goto('/?conversation=' + id);
    await input.fill('退款通知被重复推送时，怎么避免多算金额？');
    await input.press('Enter');
    await expect(page.getByTestId('home-messages')).toContainText('保留原始流水');
    await input.fill('请先检查跨日退款的测试');
    const group = page.getByRole('region', { name, exact: true });
    const footer = page.getByTestId('runtime-chip');
    for (const theme of [ThemeId.Codex, ThemeId.Default]) {
      await patchSettings(request, { 'ui.theme': theme });
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      await expect(input).toHaveValue('请先检查跨日退款的测试');
      await expectToolbar(1440);
      await shot('reading-' + theme);
      await group.getByRole('button', { name: '展开显示 8 条' }).click();
      await group.getByRole('button', { name: '首笔入账', exact: true }).scrollIntoViewIfNeeded();
      await expect(group.getByRole('button', { name: '首笔入账', exact: true })).toBeInViewport();
      await inside(footer, 1440);
      await expect(group.getByRole('button', { name: '新对话', exact: true })).toBeVisible();
      await inside(button('新对话').and(page.getByLabel('新对话', { exact: true })), 1440);
      await shot('history-' + theme);
      await group.getByRole('button', { name: '收起', exact: true }).click();
    }
    await button('新标签页').click();
    const start = page.getByRole('complementary', { name: '新标签页' });
    await start.getByRole('searchbox').fill(filename);
    await start.getByRole('button', { name: folder + '/' + filename, exact: true }).click();
    const file = page.getByLabel('文件预览', { exact: true });
    await expect(file).toHaveValue(/return amount/);
    for (const width of [1440, 1280, 1024]) {
      await page.setViewportSize({ width, height: 700 });
      const cite = page.getByText('引用文件', { exact: true });
      await inside(cite, width);
      await cite.click();
      const ref = button('引用选区');
      for (const control of [file, ref, button('全部标签'), button('全屏')]) await inside(control, width);
      await button('全部标签').click();
      await inside(page.getByRole('menuitem', { name: new RegExp(filename) }), width);
      await page.keyboard.press('Escape');
      if (width > 1024) {
        const divider = await box(page.getByRole('slider', { name: '调整右栏宽度' }));
        await inside(input, width);
        await expectToolbar(width);
        expect((await box(input)).right).toBeLessThanOrEqual(divider.right);
        expect((await box(file)).left).toBeGreaterThanOrEqual(divider.left);
      }
      for (const theme of [ThemeId.Codex, ThemeId.Default]) {
        await patchSettings(request, { 'ui.theme': theme });
        await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
        await shot('split-' + width + '-' + theme);
      }
      if (width > 1024) await cite.click();
    }
    await button('引用选区').click();
    await expect(input).toBeFocused();
    await expect(input).toHaveValue('请先检查跨日退款的测试');
    await inside(input, 1024);
  } finally {
    await patchSettings(request, { 'ui.theme': saved['ui.theme'] });
    for (const id of chats)
      await expect(await request.delete(API_BASE + '/assistant/conversations/' + id, { headers: AUTH })).toBeOK();
  }
});
