import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listSshServersOp, ThemeId } from '@aw/shared';
import { expect, test } from '@playwright/test';
import { startSsh } from '../packages/server/test/helpers/ssh.ts';
import { desktop } from './collaboration-desktop.ts';
import { collaborationModel } from './collaboration-model.ts';
import { createRepo } from './helpers.ts';

test('在真实桌面核实主机并操作独立 SSH 终端，退出释放连接，只恢复保存的配置', async ({ request }, info) => {
  test.setTimeout(150000);
  const root = await mkdtemp(join(tmpdir(), 'aw-ssh-'));
  const profile = join(root, 'profile');
  const model = collaborationModel({ projectId: '', workflowId: '' }, () => {
    throw new Error('Personal terminals do not call a model');
  });
  await new Promise<void>((resolve) => model.server.listen(0, '127.0.0.1', resolve));
  const address = model.server.address();
  if (!address || typeof address === 'string') throw new Error('Missing test address');
  const launch = () => desktop(root, profile, `http://127.0.0.1:${address.port}`, request);
  let session: Awaited<ReturnType<typeof desktop>> | undefined;
  const target = await startSsh();
  const { config } = target;
  try {
    session = await launch();
    const { page, origin, patch, read, post } = session;
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    const label = (name: string) => page.getByLabel(name, { exact: true });
    await expect(page.getByTestId('check-可用的模型')).toContainText('已就绪', { timeout: 60000 });
    const { id: projectId } = await (await post('/projects', { repoPath: createRepo() })).json();
    await patch(`/projects/${projectId}`, { name: '结算服务' });
    await patch('/settings', { 'ui.theme': ThemeId.Codex, 'ai.defaultModel': 'local/chat' });
    await page.goto(`${origin}/`);
    await page.getByRole('link', { name: '服务器', exact: true }).click();
    await button('添加服务器').click();
    const form = page.getByRole('dialog', { name: '添加服务器' });
    for (const [key, value] of Object.entries({
      名称: config.name,
      环境: config.environment,
      主机地址: config.host,
      端口: String(config.port),
      账号: config.username,
      密码: target.password,
      初始目录: config.initialDirectory,
    })) {
      await form.getByLabel(key, { exact: true }).fill(value);
    }
    await form.getByLabel('结算服务').check();
    await button('测试连接').click();
    const verification = page.getByRole('dialog', { name: '首次连接此服务器' });
    await expect(verification).toContainText(`${config.host}:${config.port}`);
    const fingerprint = verification.getByText((await target.fingerprint()) ?? 'missing', { exact: false });
    await expect(fingerprint).toBeHidden();
    await verification.getByText('查看服务器指纹').click();
    await expect(fingerprint).toBeVisible();
    await button('信任并测试').click();
    await expect(form).toContainText('Shell 可用 · SFTP 可用');
    const list = async () => listSshServersOp.output.parse(await read('/ssh/servers')).items;
    expect(await list()).toHaveLength(0);
    await button('仅自己连接').click();
    await button('文件').click();
    const files = page.getByTestId('ssh-files');
    const local = join(root, '版本.txt');
    await writeFile(local, 'SIT-2026.12\n');
    const choose = page.waitForEvent('filechooser');
    await button('上传文件').click();
    await (await choose).setFiles(local);
    await expect(page.getByTestId('ssh-transfer')).toContainText('已完成');
    expect(await target.exec('cat', join(config.initialDirectory, '版本.txt'))).toBe('SIT-2026.12\n');
    await button('文件').click();
    await files.getByRole('button', { name: /版本\.txt/ }).click();
    await expect(files.getByTestId('ssh-preview')).toContainText('SIT-2026.12');
    const downloads = join(root, 'downloads');
    await mkdir(downloads);
    // 仅代选系统目录，字节走实际 Electron、AW 和 OpenSSH 通道。
    await session.app.evaluate(({ dialog }, folder) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
    }, downloads);
    await button('下载到本机').click();
    await expect(page.getByTestId('ssh-transfer')).toHaveCount(2);
    await expect(page.getByTestId('ssh-transfer').first()).toContainText('已完成');
    expect(await readFile(join(downloads, '版本.txt'), 'utf8')).toBe('SIT-2026.12\n');
    await button('终端').click();
    await button('打开终端').click();
    const screen = page.locator('.xterm-rows');
    const type = async (command: string) => {
      await expect(page.locator('.xterm-helper-textarea')).toBeFocused();
      await page.keyboard.type(command);
      await page.keyboard.press('Enter');
    };
    await type('pwd > /tmp/first && uname -s');
    await expect(screen).toContainText('Linux');
    expect((await target.exec('cat', '/tmp/first')).trim()).toBe(config.initialDirectory);
    expect(await list()).toMatchObject([
      { projectIds: [projectId], hasCredential: false, conversations: 0, transfers: 0 },
    ]);
    await button('重命名终端').click();
    await label('终端名称').fill('发布检查');
    await button('保存').click();
    await button('新建终端').click();
    await expect(button('Shell 1')).toHaveAttribute('aria-pressed', 'true');
    await button('命令').click();
    await label('输入或粘贴命令').fill('pwd && uname -s && whoami && stty size');
    await button('本人运行').click();
    await expect(screen).toContainText('Linux');
    await button('查找').click();
    await label('查找').fill('Linux');
    await expect(button('添加选区')).toBeEnabled();
    await label('查找').press('Escape');
    for (const theme of [ThemeId.Codex, ThemeId.Default]) {
      await patch('/settings', { 'ui.theme': theme });
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      await page.screenshot({ path: info.outputPath(`personal-${theme}.png`), scale: 'css', animations: 'disabled' });
    }
    await button('发布检查').click();
    await expect(screen).toContainText('/tmp/first');
    await button('关闭终端').click();
    await button('确认关闭').click();
    await expect(button('发布检查')).toHaveCount(0);
    await expect(screen).toContainText('Linux');
    await page.locator('.xterm-helper-textarea').focus();
    await type('pwd > /tmp/second && echo $((6 * 7))');
    await expect(screen).toContainText('42');
    expect((await target.exec('cat', '/tmp/second')).trim()).toBe(config.initialDirectory);
    await session.app.close();
    session = undefined;
    session = await launch();
    await session.page.goto(`${session.origin}/servers`);
    await expect(session.page.getByText(config.name, { exact: true }).first()).toBeVisible();
    const after = listSshServersOp.output.parse(await session.read('/ssh/servers')).items;
    expect(after).toMatchObject([
      { hasCredential: false, connectionId: null, hostKey: { fingerprint: await target.fingerprint() } },
    ]);
    await session.page.getByRole('button', { name: '仅自己连接' }).click();
    const reconnect = session.page.getByRole('dialog');
    await expect(reconnect.getByLabel('密码', { exact: true })).toHaveValue('');
    await reconnect.getByLabel('密码', { exact: true }).fill(target.password);
    await reconnect.getByRole('button', { name: '仅自己连接' }).click();
    await expect(session.page.getByRole('button', { name: '打开终端' })).toBeVisible();
  } finally {
    await session?.app.close();
    model.server.close();
    await target.stop();
  }
});
