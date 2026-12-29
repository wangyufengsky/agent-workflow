import { PermissionMode, sshSelectionSchema, ThemeId } from '@aw/shared';
import { type APIRequestContext, expect } from '@playwright/test';
import { imageAvailable } from '../packages/server/test/helpers/db-containers.ts';
import { SSH_IMAGE } from '../packages/server/test/helpers/ssh.ts';
import { test } from './assistant-fixtures.ts';
import { API_BASE, AUTH } from './env.ts';
import { deferredAppTool, patchSettings, queueAssistantTurn } from './helpers.ts';
import { sshWorkbench } from './ssh-workbench.ts';

test.beforeEach(async () => {
  test.skip(!(await imageAvailable(SSH_IMAGE)), '需要隔离的 Linux OpenSSH 镜像');
});

async function active(request: APIRequestContext, id: string) {
  const result = await request.get(`${API_BASE}/ssh/conversations/${id}`, { headers: AUTH });
  const t = sshSelectionSchema.parse(await result.json()).terminals[0];
  if (!t) throw new Error('Missing shared terminal');
  return t;
}

test('共享终端只读时保留草稿焦点，真实接管交回不重挂 xterm，切回后只显示真实回显一次', async ({
  page,
  request,
  ownConversation,
}, info) => {
  const { remote, id, serverId, select, send, dispose } = await sshWorkbench(request, ownConversation);
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await select();
    await page.goto(`/?conversation=${id}`);
    const input = page.getByLabel('告诉助手，或开始任务', { exact: true });
    const panel = page.getByTestId('ssh-panel');
    const screen = panel.locator('.xterm-rows');
    const button = (name: string) => panel.getByRole('button', { name, exact: true });
    const run = async (name: string, params: Record<string, unknown>, text: string) => {
      await queueAssistantTurn(request, [
        deferredAppTool(name, { serverId, ...params }),
        { type: 'text', text: `已处理${text}` },
      ]);
      await send(text);
      await expect(page.getByTestId('home-messages')).toContainText(`已处理${text}`);
    };
    const draft = '下一步继续核对发布记录';
    await input.fill(draft);
    await run('ssh_terminal_open', {}, '打开共享终端');
    await expect(screen).toBeVisible();
    const { id: terminalId } = await active(request, id);
    const original = await screen.elementHandle();
    await expect(button('命令')).toBeDisabled();
    await expect(button('粘贴')).toBeDisabled();
    await expect(panel).toContainText('AI 输入 · 只读观察');
    await expect(input).toBeFocused();
    await run(
      'ssh_terminal_write',
      { terminalId, data: 'echo $$ >/tmp/before\rpwd\rprintf "已检查 %s 个服务\\n" 5\r' },
      '检查服务',
    );
    await expect(screen).toContainText('已检查 5 个服务');
    await expect(input).toHaveValue(draft);
    await expect(input).toBeFocused();
    await expect.poll(async () => (await screen.textContent())?.split('/tmp/before').length).toBe(2);
    await page.screenshot({ path: info.outputPath('shared-codex.png'), animations: 'disabled' });
    await button('我来接管').click();
    await expect(panel).toContainText('你在输入 · 共享输出对 AI 可见');
    await expect(panel.locator('.xterm-helper-textarea')).toBeFocused();
    await page.keyboard.type('cd /tmp; pwd; echo $$ > user; echo $((16*17))');
    await page.keyboard.press('Enter');
    await expect(screen).toContainText('272');
    await patchSettings(request, { 'ui.theme': ThemeId.Default });
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'default');
    await page.screenshot({ path: info.outputPath('shared-default.png'), animations: 'disabled' });
    await button('交回 AI').click();
    await expect(button('中断')).toBeDisabled();
    await expect(button('我来接管')).toBeVisible();
    expect(await original?.evaluate((el) => el.isConnected)).toBe(true);
    await button('终端').click();
    await expect(screen).toHaveCount(0);
    await button('共享终端').click();
    await expect(screen).toContainText('272');
    await expect.poll(async () => (await screen.textContent())?.split('/tmp/before').length).toBe(2);
    await run('ssh_terminal_write', { terminalId, data: 'echo $$ > after; pwd > here; echo $((25*9))\r' }, '继续核对');
    await expect(screen).toContainText('225');
    const pid = await remote.exec('cat', '/tmp/before');
    expect(await remote.exec('cat', '/tmp/user', '/tmp/after')).toBe(pid + pid);
    expect(await remote.exec('cat', '/tmp/here')).toBe('/tmp\n');
    await expect(input).toHaveValue(draft);
    await button('关闭终端').click();
    await page.getByRole('button', { name: '确认关闭' }).click();
    await expect(panel).toContainText('当前没有可用的共享终端');
  } finally {
    await dispose();
    await patchSettings(request, { 'ui.theme': ThemeId.Codex });
  }
});

test('提交前展示完整输入和终端，审批时接管再交回不重发旧按键', async ({ page, request, ownConversation }) => {
  const { remote, id, serverId, select, send, dispose } = await sshWorkbench(
    request,
    ownConversation,
    PermissionMode.Ask,
  );
  try {
    await select();
    await page.goto(`/?conversation=${id}`);
    const card = page.getByTestId('confirmation-card').last();
    const panel = page.getByTestId('ssh-panel');
    const confirm = () => card.getByRole('button', { name: '确认', exact: true }).click();
    const ask = async (name: string, params: Record<string, unknown>, text: string) => {
      await queueAssistantTurn(request, [
        deferredAppTool(name, { serverId, ...params }),
        { type: 'text', text: '请确认本次操作' },
      ]);
      await send(text);
      await expect(card.getByRole('button', { name: '确认', exact: true })).toBeVisible();
    };
    await expect(page.getByRole('button', { name: '从对话移除' })).toBeVisible();
    await ask('ssh_terminal_open', {}, '开启终端');
    await expect(panel).toHaveCount(0);
    await confirm();
    await expect(panel.locator('.xterm-rows')).toBeVisible();
    const { id: terminalId } = await active(request, id);
    const data = 'echo old >/tmp/old\r';
    await ask('ssh_terminal_write', { terminalId, data }, '发送一次');
    await expect(card).toContainText(terminalId);
    await expect(card).toContainText(JSON.stringify(data));
    await panel.getByRole('button', { name: '我来接管' }).click();
    await expect(card).toContainText('写入权已变化');
    await panel.getByRole('button', { name: '交回 AI' }).click();
    await expect(panel.getByRole('button', { name: '我来接管' })).toBeVisible();
    await confirm();
    await expect(card).not.toContainText('将原样发送');
    expect(await remote.exec('find', '/tmp', '-name', 'old')).toBe('');
    await ask('ssh_terminal_write', { terminalId, data: 'echo $((17*19))\r' }, '重新核对');
    await confirm();
    await expect(panel.locator('.xterm-rows')).toContainText('323');
    await expect(card).toContainText('输入已发送');
  } finally {
    await dispose();
  }
});
