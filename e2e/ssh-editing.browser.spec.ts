import { PermissionMode, THEME_IDS, ThemeId } from '@aw/shared';
import { expect } from '@playwright/test';
import { imageAvailable } from '../packages/server/test/helpers/db-containers.ts';
import { SSH_IMAGE } from '../packages/server/test/helpers/ssh.ts';
import { test } from './assistant-fixtures.ts';
import { deferredAppTool, patchSettings, queueAssistantTurn } from './helpers.ts';
import { sshWorkbench } from './ssh-workbench.ts';

test.beforeEach(async () => {
  test.skip(!(await imageAvailable(SSH_IMAGE)), '需要隔离的 Linux OpenSSH 镜像');
});
const path = '/home/aw/service.conf';
async function store({ remote }: Awaited<ReturnType<typeof sshWorkbench>>, value: string) {
  await remote.exec('sh', '-ec', 'printf "%s" "$1" > "$2"; chown aw "$2"', 'write', value, path);
}
test('同名目标分开编辑、对比真实版本，冲突保留草稿和引用，只写选中的环境', async ({
  page,
  request,
  ownConversation,
}, info) => {
  test.setTimeout(90000);
  const sit = await sshWorkbench(request, ownConversation);
  const uat = await sshWorkbench(request, ownConversation, PermissionMode.Full, true, 'UAT');
  try {
    const first = 'service=trade-api\nlevel=debug\nworkers=4\n';
    const second = 'service=trade-api\nlevel=quiet\nworkers=8\n';
    const mine = second.replace('quiet', 'trace');
    const theirs = second.replace('quiet', 'error');
    await Promise.all([store(sit, first), store(uat, second)]);
    await sit.select();
    await uat.select(sit.id);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/?conversation=' + sit.id);
    const panel = page.getByTestId('ssh-panel');
    const editor = page.getByTestId('ssh-editor');
    const text = editor.getByLabel('编辑远程文件');
    const input = page.getByLabel('告诉助手，或开始任务', { exact: true });
    const form = input.locator('xpath=ancestor::form');
    const picker = async () => {
      await page.getByRole('button', { name: '添加资料与上下文' }).click();
      await page.getByRole('menuitem', { name: '选择服务器' }).click();
    };
    const target = (env: string) =>
      page.getByTestId('ssh-targets').getByRole('button', { name: new RegExp(env + ' · 发布验证') });
    const button = (name: string) => panel.getByRole('button', { name, exact: true });
    const diff = editor.getByTestId('ssh-diff');
    async function open(env: string, expected: string) {
      await picker();
      await target(env).click();
      await button('文件').click();
      const address = panel.getByLabel('远程路径');
      await expect(address).toHaveValue(sit.remote.config.initialDirectory);
      await address.fill(path);
      await button('打开文件').click();
      await button('编辑远程文件').click();
      await expect(text).toHaveValue(expected);
    }
    await expect(page.getByTestId('ssh-current')).toHaveAccessibleName(/UAT/);
    await input.fill('核对两个环境，只在 UAT 调整日志级别');
    await open('SIT', first);
    await text.fill(first + 'local=unsaved\n');
    await open('UAT', second);
    await text.fill(mine);
    await button('对比同路径').click();
    await expect(diff).toContainText('debug');
    await expect(diff).toContainText('quiet');
    await expect(diff).not.toContainText('trace');
    await expect(diff).toContainText('UAT');
    await expect(diff).toContainText('SIT');
    await expect(button('保存到远端')).toBeDisabled();
    for (const theme of THEME_IDS) {
      await patchSettings(request, { 'ui.theme': theme });
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      await expect(diff).toBeVisible();
      expect(await editor.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
      if (theme === ThemeId.Default || theme === ThemeId.Codex)
        await page.screenshot({ path: info.outputPath(`editing-${theme}.png`), animations: 'disabled' });
    }
    await button('编辑').click();
    await picker();
    await target('SIT').click();
    await expect(text).toHaveValue(first + 'local=unsaved\n');
    await button('关闭文件').click();
    await page.getByRole('button', { name: '继续编辑' }).click();
    await picker();
    await target('UAT').click();
    await expect(text).toHaveValue(mine);
    await button('查看差异').click();
    await expect(diff).toContainText('quiet');
    await expect(diff).toContainText('trace');
    await store(uat, theirs);
    await button('保存到远端').click();
    await expect(editor).toContainText('远端文件已变化');
    await expect(diff).toContainText('error');
    await expect(diff).not.toContainText('quiet');
    await expect(diff).toContainText('trace');
    expect(await uat.remote.exec('cat', path)).toBe(theirs);
    await button('编辑').click();
    await expect(text).toHaveValue(mine);
    await editor.getByText('引用文件', { exact: true }).click();
    await editor.getByLabel('起始行').fill('2');
    await editor.getByLabel('结束行').fill('2');
    await button('引用选区').click();
    await expect(input).toBeFocused();
    await expect(input).toHaveValue('核对两个环境，只在 UAT 调整日志级别');
    await expect(form).toContainText('UAT · service.conf · 远程引用.txt');
    await button('保存到远端').click();
    await expect(editor).toContainText('已保存并核对远端内容');
    expect(await uat.remote.exec('cat', path)).toBe(mine);
    expect(await sit.remote.exec('cat', path)).toBe(first);
    await picker();
    await target('SIT').locator('..').getByRole('button', { name: '从对话移除' }).click();
    await expect(target('SIT')).toHaveCount(0);
    await expect(button('对比同路径')).toHaveCount(0);
    await store(uat, second);
    await page.setViewportSize({ width: 1024, height: 700 });
    await button('重新读取').click();
    await expect(text).toHaveValue(second);
    expect(await editor.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  } finally {
    await Promise.all([sit.dispose(), uat.dispose()]);
    await patchSettings(request, { 'ui.theme': ThemeId.Codex });
  }
});

test('助手编辑显示原始差异，批准前无写入，首个实际修改自动跟随，过期版本不覆盖', async ({
  page,
  request,
  ownConversation,
}) => {
  test.setTimeout(75000);
  const target = await sshWorkbench(request, ownConversation, PermissionMode.Ask);
  const { remote, id, serverId, send, connectionId, base, post, select, dispose } = target;
  try {
    await store(target, 'level=debug\n');
    await select();
    await page.goto('/?conversation=' + id);
    await expect(page.getByTestId('ssh-current')).toBeVisible();
    const panel = page.getByTestId('ssh-panel');
    const history = page.getByTestId('home-messages');
    const input = page.getByLabel('告诉助手，或开始任务', { exact: true });
    await queueAssistantTurn(request, [
      deferredAppTool('ssh_read_file', { serverId, path }),
      { type: 'text', text: '已查看原配置' },
    ]);
    await send('读一下服务配置');
    await expect(panel.getByTestId('ssh-preview')).toContainText('level=debug');
    await expect(history).toContainText('已查看原配置');
    const propose = async (oldText: string) => {
      const { version } = await (
        await post(base + '/files', { connectionId, conversationId: id, path, directory: false })
      ).json();
      await page.getByRole('button', { name: '收起工作台', exact: true }).first().click();
      await queueAssistantTurn(request, [
        deferredAppTool('ssh_edit_file', { serverId, path, version, oldText, newText: 'level=info' }),
        { type: 'text', text: '已提交变化' },
      ]);
      await send('将 ' + oldText + ' 改为 info');
      const card = page.getByTestId('confirmation-card').last();
      await expect(card.getByTestId('ssh-diff')).toContainText(oldText);
      await expect(card.getByTestId('ssh-diff')).toContainText('level=info');
      await expect(card).toContainText('SIT');
      await expect(card).toContainText(path);
      await expect(panel).toHaveCount(0);
      return card.getByRole('button', { name: '确认', exact: true });
    };
    const old = await propose('level=debug');
    expect(await remote.exec('cat', path)).toBe('level=debug\n');
    await store(target, 'level=error\n');
    await old.click();
    await expect(panel).toContainText('远端文件已变化');
    await expect(panel.getByTestId('ssh-preview')).toContainText('level=error');
    await expect(panel.getByTestId('ssh-diff')).toContainText('level=error');
    await expect(panel.getByTestId('ssh-diff')).toContainText('level=info');
    await expect(panel.getByTestId('ssh-diff')).not.toContainText('level=debug');
    expect(await remote.exec('cat', path)).toBe('level=error\n');
    await queueAssistantTurn(request, [
      deferredAppTool('ssh_read_file', { serverId, path }),
      { type: 'text', text: '已重新读取' },
    ]);
    await send('重新读取配置');
    await expect(history).toContainText('已重新读取');
    const fresh = await propose('level=error');
    await input.fill('保留我的草稿');
    await fresh.click();
    await expect(panel).toContainText('已修改并核对远端内容');
    await expect(panel.getByTestId('ssh-preview')).toContainText('level=info');
    await expect(input).toHaveValue('保留我的草稿');
    expect(await remote.exec('cat', path)).toBe('level=info\n');
  } finally {
    await dispose();
  }
});
