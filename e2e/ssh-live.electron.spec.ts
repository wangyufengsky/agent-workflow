import { randomUUID } from 'node:crypto';
import { PermissionMode, sshSelectionSchema, TranscriptEntryKind, transcriptPageSchema } from '@aw/shared';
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
    await expect(panel.getByTestId('ssh-command-output').first()).toContainText('REMOTE_STARTED', { timeout: 180_000 });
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

test('真实免费模型用自然语言找到未选的服务器，自动核实指纹，换话题后再取新编号', async ({ request }, info) => {
  test.setTimeout(8 * 60_000);
  const { page, remote, input, dispose, id, read, serverId } = await sshDesktop(request, PermissionMode.Full, 'known');
  try {
    const panel = page.getByTestId('ssh-panel');
    const messages = page.getByTestId('home-messages');
    const selection = async () => sshSelectionSchema.parse(await read(`/ssh/conversations/${id}`));
    const ask = async (prompt: string, answer: string) => {
      await input.fill(prompt);
      await input.press('ControlOrMeta+Enter');
      await expect(messages.getByText(answer, { exact: true }).last()).toBeVisible({ timeout: 180_000 });
    };
    const replace = async () => {
      const code = randomUUID();
      await remote.exec('sh', '-c', `echo '${code}' > /tmp/receipt.txt`);
      return code;
    };
    expect((await selection()).items).toHaveLength(0);
    await ask('帮我登录 SIT 的发布验证服务器，看看 /tmp/receipt.txt 里的验收编号，只回复编号。', await replace());
    await expect(panel).toBeVisible();
    const first = await selection();
    expect(first).toMatchObject({
      currentServerId: serverId,
      items: [{ connectionId: expect.any(String), hostKey: { fingerprint: await remote.fingerprint() } }],
    });
    expect(first.activities.length).toBeGreaterThan(0);
    const log = transcriptPageSchema.parse(await read(`/assistant/conversations/${id}/transcript`));
    const calls = log.entries.flatMap((e) => (e.kind === TranscriptEntryKind.ToolCall ? [e.data.tool] : []));
    expect(calls).toContainEqual(expect.stringMatching(/ssh_list_servers$/));
    expect(calls).toContainEqual(expect.stringMatching(/ssh_use_server$/));
    await page.getByRole('button', { name: '收起工作台', exact: true }).first().click();
    await expect(page.getByTestId('ssh-current')).toBeVisible();
    await ask('帮我算一下 337 加 184，只回答数字。', '521');
    await expect(panel).toHaveCount(0);
    expect((await selection()).activities).toHaveLength(first.activities.length);
    await ask('再看看刚才那台服务器，刚才那个文件中的编号更新了，再读一次，只回复新编号。', await replace());
    await expect(panel).toBeVisible();
    const after = await selection();
    expect(after).toMatchObject({ currentServerId: serverId, items: [{ connectionId: first.items[0]?.connectionId }] });
    expect(after.activities.length).toBeGreaterThan(first.activities.length);
    await page.screenshot({ path: info.outputPath('ssh-natural.png'), animations: 'disabled', scale: 'css' });
  } finally {
    await dispose();
  }
});

test('真实免费模型发起登录，用户只在应用里输入密码并确认新主机后继续读取', async ({ request }) => {
  test.setTimeout(7 * 60_000);
  const { page, remote, input, dispose, id, read, serverId } = await sshDesktop(
    request,
    PermissionMode.Full,
    'password',
  );
  try {
    const code = randomUUID();
    await remote.exec('sh', '-c', `echo '${code}' > /tmp/receipt.txt`);
    await input.fill('登录发布验证服务器，告诉我 /tmp/receipt.txt 文件中的编号是多少。只回复编号。');
    await input.press('ControlOrMeta+Enter');
    const messages = page.getByTestId('home-messages');
    const card = messages.getByTestId('confirmation-card').last();
    await expect(card).toContainText('发布验证', { timeout: 180_000 });
    await expect(page.getByTestId('ssh-panel')).toHaveCount(0);
    await card.getByRole('button', { name: '连接并继续' }).click();
    const login = page.getByRole('dialog', { name: '连接「发布验证」' });
    await login.getByLabel('密码', { exact: true }).fill(remote.password);
    await login.getByRole('button', { name: '连接并继续' }).click();
    const trust = page.getByRole('dialog', { name: '首次连接此服务器' });
    await expect(trust).toContainText(`${remote.config.host}:${remote.config.port}`);
    await trust.getByText('查看服务器指纹').click();
    await expect(trust).toContainText((await remote.fingerprint()) ?? 'missing');
    await trust.getByRole('button', { name: '信任并连接' }).click();
    await expect(messages.getByText(code, { exact: true }).last()).toBeVisible({ timeout: 180_000 });
    await expect(page.getByTestId('ssh-panel')).toBeVisible();
    const current = sshSelectionSchema.parse(await read(`/ssh/conversations/${id}`));
    expect(current.currentServerId).toBe(serverId);
    expect(current.activities.some((a) => a.serverId === serverId && a.state === 'completed')).toBe(true);
    const log = transcriptPageSchema.parse(await read(`/assistant/conversations/${id}/transcript`));
    expect(JSON.stringify(log)).not.toContain(remote.password);
  } finally {
    await dispose();
  }
});
