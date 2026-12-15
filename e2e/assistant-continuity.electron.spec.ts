import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron, expect, test } from '@playwright/test';
import { longDrawer } from './assistant-window-sample.ts';
import { answer, file, initial, inquiry } from './collaboration-samples.ts';
import { appTool, createRepo, openWorkspaceTab } from './helpers.ts';

// 原生窗口的页面缩放会同时改变布局视口与像素比，单纯设置 CSS zoom 不能覆盖这条路径。
test('桌面原生缩放后，长历史滚动不影响联系助手和定时任务的键盘操作', async ({ request }) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'aw-continuity-ui-'));
  const app = await electron.launch({
    args: ['e2e/fixtures/user-preview/main.cjs'],
    env: { ...process.env, AW_PERSONAL_TEST_DIR: dataDir },
  });
  try {
    const base = await app.evaluate(async () => globalThis.previewHarness.ready);
    const token = await app.evaluate(() => globalThis.previewHarness.token);
    async function post(path: string, data: object) {
      const response = await request.post(base + '/api/v1' + path, {
        headers: { Authorization: 'Bearer ' + token },
        data,
      });
      await expect(response).toBeOK();
      return response;
    }
    const repoPath = createRepo();
    writeFileSync(join(repoPath, file), initial);
    const project = await (await post('/projects', { repoPath })).json();
    const { id } = await (await post('/assistant/conversations', { title: '订单检查', projectId: project.id })).json();
    await post('/dev/fake-opencode/scripts', {
      match: { agent: 'aw-assistant' },
      steps: [
        { type: 'text', text: '逐项核对订单。\n\n'.repeat(72) },
        appTool('show_chart', {
          type: 'pie',
          title: '处理状态',
          categories: ['已完成', '待复核'],
          series: [{ name: '数量', values: [5, 2] }],
        }),
        { type: 'text', text: '仍有两笔待复核。' },
      ],
    });
    const page = await app.firstWindow();
    await page.goto(base + '/?conversation=' + id);
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    const input = page.getByRole('textbox', { name: '告诉助手，或开始任务' });
    const history = page.getByTestId('home-messages');
    await input.fill('请汇总处理状态。');
    await input.press('ControlOrMeta+Enter');
    await expect(history).toContainText('仍有两笔待复核。');
    await page.reload();
    await expect(history.getByRole('table', { name: '图表数据' })).toContainText('待复核2');
    const tail = history.getByText('仍有两笔待复核。');
    await expect(tail).toBeInViewport();
    const sample = () =>
      tail.evaluate((el) => {
        const targets = [];
        for (let node = el.parentElement; node; node = node.parentElement) {
          if (node.scrollHeight - node.clientHeight > 48)
            targets.push({
              height: node.clientHeight,
              content: node.scrollHeight,
              top: node.scrollTop,
              remaining: node.scrollHeight - node.clientHeight - node.scrollTop,
            });
        }
        return {
          width: innerWidth,
          height: innerHeight,
          ratio: devicePixelRatio,
          bottom: el.getBoundingClientRect().bottom,
          targets,
        };
      });
    const before = await sample();
    const scale = before.ratio;
    await app.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows()[0];
      if (!win) throw new Error('Missing window');
      win.setContentSize(1280, 875);
      win.webContents.setZoomFactor(1.25);
    });
    await expect.poll(() => page.evaluate(() => devicePixelRatio)).toBeCloseTo(scale * 1.25, 1);
    const main = page.getByRole('main');
    const geometry = await main.evaluate((el) => {
      el.scrollTop = el.scrollHeight;
      return { shift: el.scrollTop, width: innerWidth, height: innerHeight, ratio: devicePixelRatio };
    });
    expect(geometry.shift).toBeLessThanOrEqual(1);
    await expect(input).toBeInViewport();
    const report = process.env.AW_ASSISTANT_HISTORY_SCREENSHOTS;
    const capture = async (name: string) => {
      if (!report) return;
      // 在原生窗口取完整视口，避免浏览器截图按缩放前像素比例裁掉右边和底部。
      const image = await app.evaluate(async ({ BrowserWindow }) => {
        const win = BrowserWindow.getAllWindows()[0];
        if (!win) throw new Error('Missing window');
        return (await win.webContents.capturePage()).toPNG({ scaleFactor: 1 }).toString('base64');
      });
      writeFileSync(join(report, name + '.png'), Buffer.from(image, 'base64'));
    };
    try {
      await expect(tail).toBeInViewport();
      await expect
        .poll(async () => Math.abs((await sample()).targets[0]?.remaining ?? Infinity))
        .toBeLessThanOrEqual(1);
      await expect(page.getByRole('button', { name: /回到最新/ })).toHaveCount(0);
    } finally {
      if (report) {
        const after = await sample();
        writeFileSync(
          join(report, 'electron-window.json'),
          JSON.stringify({ before, after, shift: geometry.shift }, null, 2),
        );
        await capture('electron-history');
      }
    }
    // 主动上翻后改变原生缩放比例，仍应留在旧段落，直到用户主动回到底部。
    const older = history.getByText('逐项核对订单。', { exact: true }).first();
    await older.scrollIntoViewIfNeeded();
    const latest = history.getByRole('button', { name: /回到最新/ });
    await expect(latest).toBeVisible();
    for (const factor of [1, 1.25]) {
      await app.evaluate(({ BrowserWindow }, zoom) => {
        const win = BrowserWindow.getAllWindows()[0];
        if (!win) throw new Error('Missing window');
        win.webContents.setZoomFactor(zoom);
      }, factor);
      await expect.poll(() => page.evaluate(() => devicePixelRatio)).toBeCloseTo(scale * factor, 1);
      await expect(older).toBeInViewport();
      await expect(tail).not.toBeInViewport();
      await expect(latest).toBeVisible();
    }
    const stats = await longDrawer(page, () => capture('electron-window-detail'));
    if (report) writeFileSync(join(report, 'electron-detail.json'), JSON.stringify(stats));
    await expect(older).toBeInViewport();
    await expect(tail).not.toBeInViewport();
    await latest.click();
    await expect(tail).toBeInViewport();
    await input.fill('保留这份草稿');
    const plus = button('添加资料与上下文');
    await plus.press('Enter');
    await page.getByRole('menuitem', { name: '发起协作' }).press('Enter');
    await page.getByRole('dialog').getByRole('button', { name: '联系助手' }).press('Enter');
    const contact = page.getByRole('dialog', { name: '联系助手' });
    await expect(contact.getByRole('button', { name: '发起请求' })).toBeInViewport({ ratio: 1 });
    await capture('electron-contact');
    await page.keyboard.press('Escape');
    await expect(plus).toBeFocused();
    await openWorkspaceTab(page, '定时任务');
    const create = button('新建定时任务');
    await create.press('Enter');
    const rule = page.getByRole('dialog', { name: '新建定时任务' });
    await rule.getByLabel('任务名称').fill('每日核对');
    await rule.getByLabel('执行内容').fill('检查测试服务状态');
    await rule.getByRole('combobox', { name: '重复方式' }).selectOption('daily');
    await rule.getByLabel('运行时间').fill('16:00');
    await expect(rule).toContainText('草稿首次执行');
    await rule.locator('summary').filter({ hasText: '结束条件与通知' }).press('Enter');
    await expect(rule.getByRole('button', { name: '创建', exact: true })).toBeInViewport({ ratio: 1 });
    await rule.getByLabel('结束时间', { exact: true }).fill('2020-01-01T11:00');
    await expect(rule.getByRole('button', { name: '创建', exact: true })).toBeDisabled();
    await expect(rule).toContainText('晚于首次执行');
    await capture('electron-edit');
    await page.keyboard.press('Escape');
    await expect(create).toBeFocused();
    const follow = button('跟进一次任务');
    await follow.press('Enter');
    const followDialog = page.getByRole('dialog', { name: '跟进一次任务' });
    await followDialog.getByLabel('执行内容').fill('检查合成构建并保存结果');
    await followDialog.getByLabel('对象编号').fill('build-23');
    await followDialog.getByLabel('只读检查地址').fill('https://build.example.invalid/23');
    await expect(followDialog.getByRole('button', { name: '授权并开始检查' })).toBeEnabled();
    await capture('electron-follow');
    await page.keyboard.press('Escape');
    await expect(follow).toBeFocused();
    await create.focus();
    await expect(input).toHaveValue('保留这份草稿');
    await input.evaluate((el) => (el as HTMLElement).focus());
    await expect(create).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(input).toBeFocused();
    await expect(input).toHaveValue('保留这份草稿');

    // 原生缩放不变，在原主会话内发起知识问答，验证分屏和两个各自保留的草稿。
    await app.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows()[0];
      if (!win) throw new Error('Missing window');
      win.setContentSize(1600, 1000);
    });
    await plus.press('Enter');
    await page.getByRole('menuitem', { name: '发起协作' }).press('Enter');
    await page
      .getByRole('dialog', { name: '发起协作' })
      .getByRole('button', { name: '知识问答', exact: true })
      .press('Enter');
    const question = page.getByRole('dialog', { name: '知识问答' });
    await question.getByLabel('向项目提问').fill(inquiry);
    await post('/dev/fake-opencode/scripts', {
      match: { agent: 'aw-researcher', directory: repoPath },
      steps: [{ type: 'callTool', name: 'submit_answer', args: answer(false) }],
    });
    await post('/dev/fake-opencode/scripts', {
      match: { agent: 'aw-assistant' },
      steps: [{ type: 'text', text: '已核对开关。' }],
    });
    await question.getByRole('button', { name: '发送', exact: true }).press('Enter');
    await expect(history).toContainText('已核对开关。');
    const second = page.getByRole('complementary', { name: '知识问答' }).getByLabel('向项目提问');
    await second.fill('保留单独的追问');
    await input.fill('保留分屏前的追问');
    const split = await longDrawer(page, () => capture('electron-split-detail'));
    await expect(second).toHaveValue('保留单独的追问');
    await expect(input).toHaveValue('保留分屏前的追问');
    await expect(second).toBeInViewport({ ratio: 1 });
    await expect(input).toBeInViewport({ ratio: 1 });
    await expect(history.getByRole('table', { name: '图表数据' })).toContainText('待复核2');
    const primary = await input.boundingBox();
    const secondary = await second.boundingBox();
    if (!primary || !secondary) throw new Error('Missing split inputs');
    expect(primary.x + primary.width).toBeLessThanOrEqual(secondary.x);
    const view = await sample();
    expect(view.ratio).toBeCloseTo(scale * 1.25, 1);
    if (report)
      writeFileSync(
        join(report, 'electron-split.json'),
        JSON.stringify({ ...split, primary, secondary, view }, null, 2),
      );
    await capture('electron-split');
  } finally {
    await app.close();
  }
});
