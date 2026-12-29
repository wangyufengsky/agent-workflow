import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { sshDesktop } from './ssh-live.ts';

test.skip(!process.env.AW_OC_TEST_MODEL, '需显式选择已核实的免费模型 AW_OC_TEST_MODEL');

test('真实免费模型经按需入口在所选 Linux 发命令，首段可见后才放行远程随机回执', async ({ request }, info) => {
  test.setTimeout(6 * 60_000);
  const { page, remote, input, dispose, id, read } = await sshDesktop(request);
  try {
    const token = randomUUID();
    await remote.exec('sh', '-c', `echo '验收编号 ${token}' > /tmp/receipt`);
    const command = 'pwd; echo REMOTE_STARTED; while [ ! -e /tmp/go ]; do sleep 0.1; done; cat /tmp/receipt';
    await input.fill(
      `在本对话选中的远程服务器发布验证上核对编号。先通过 app_tools 查找远程工具，再通过 app_call 执行下面这一条完整命令，执行一次，使用默认工作目录。等它完成后只回复服务器输出中的验收编号。不要在本机运行命令。\n${command}`,
    );
    await input.press('ControlOrMeta+Enter');
    const panel = page.getByTestId('ssh-panel');
    await expect(
      panel
        .getByText(/REMOTE_STARTED/)
        .filter({ hasNotText: /echo/ })
        .last(),
    ).toBeVisible({ timeout: 180_000 });
    await expect(panel).toContainText(command);
    await expect(panel).toContainText(remote.config.initialDirectory);
    await expect(panel).toContainText('执行中');
    await page.screenshot({ path: info.outputPath('ssh-live-running.png') });
    await remote.exec('touch', '/tmp/go');
    await expect(panel).toContainText(token);
    await expect(panel).toContainText('退出码 0');
    await expect(page.getByTestId('home-messages').getByText(token, { exact: false }).last()).toBeVisible({
      timeout: 120_000,
    });
    const { activities } = await read(`/ssh/conversations/${id}`);
    expect(activities).toMatchObject([{ state: 'completed', exitCode: 0 }]);
    await page.screenshot({ path: info.outputPath('ssh-live-complete.png') });
  } finally {
    await dispose();
  }
});
