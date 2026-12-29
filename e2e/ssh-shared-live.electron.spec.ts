import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { sshDesktop } from './ssh-live.ts';

test.skip(!process.env.AW_OC_TEST_MODEL, '需显式选择已核实的免费模型 AW_OC_TEST_MODEL');

test('真实免费模型打开共享终端，接管切目录，交回后读取随机回显并在同一进程继续', async ({ request }, info) => {
  test.setTimeout(8 * 60_000);
  const { page, remote, input, dispose, id, read } = await sshDesktop(request);
  try {
    const marker = randomUUID().slice(0, 12);
    await remote.exec('sh', '-c', `echo 'CHECK-${marker}' >/tmp/receipt`);
    const panel = page.getByTestId('ssh-panel');
    const screen = panel.locator('.xterm-rows');
    const button = (name: string) => panel.getByRole('button', { name, exact: true });
    const messages = page.getByTestId('home-messages');
    const send = async (text: string) => {
      await input.fill(text);
      await input.press('ControlOrMeta+Enter');
    };
    await send(
      '在本对话选择的远程发布验证服务器使用共享交互终端。通过 app_tools 发现 ssh 组后用 app_call 调 ssh_terminal_open。用 ssh_terminal_write 发送下面一整行并在 data 末尾加一个真正的换行，调用 ssh_terminal_read 核实输出。仅用这个终端，不用本地工具或 ssh_exec。保持终端打开，看到 READY-42 后只回复「可以接管」。\necho $$ > /tmp/start; echo READY-$((6*7))',
    );
    await expect(screen).toContainText('READY-42', { timeout: 210_000 });
    await expect(messages.getByText(/^可以接管[。！!]?$/).last()).toBeVisible({ timeout: 120_000 });
    const selection = async () => (await read(`/ssh/conversations/${id}`)).terminals[0];
    const original = await selection();
    await button('我来接管').click();
    await expect(panel).toContainText('你在输入 · 共享输出对 AI 可见');
    await expect(panel.locator('.xterm-helper-textarea')).toBeFocused();
    await page.keyboard.type('cd /tmp; echo $$ > owner; cat receipt');
    await page.keyboard.press('Enter');
    await expect(screen).toContainText(`CHECK-${marker}`);
    await page.screenshot({ path: info.outputPath('ssh-live-control.png') });
    await button('交回 AI').click();
    await expect(button('我来接管')).toBeVisible();
    await send(
      '已交回 AI。请在同一个共享终端用 ssh_terminal_read 读取我接管时输出的 CHECK- 编号，不要再去读取文件。然后用 ssh_terminal_write 原样执行下一行并在末尾加换行，再用 ssh_terminal_read 核实打印的当前目录。不要切换目录，不要另开终端，不要关闭。只回复完整 CHECK- 编号。\npwd > location; echo $$ > returned; pwd',
    );
    await expect(messages.getByText(`CHECK-${marker}`, { exact: true }).last()).toBeVisible({ timeout: 210_000 });
    await expect(screen).toContainText('returned');
    const pid = await remote.exec('cat', '/tmp/start');
    expect(pid.trim()).toMatch(/^\d+$/);
    expect(await remote.exec('cat', '/tmp/owner', '/tmp/returned')).toBe(pid + pid);
    expect(await remote.exec('cat', '/tmp/location')).toBe('/tmp\n');
    expect(await selection()).toMatchObject({ id: original.id, writer: 'assistant', revision: 2, running: true });
    await page.screenshot({ path: info.outputPath('ssh-live-returned.png') });
  } finally {
    await dispose();
  }
});
