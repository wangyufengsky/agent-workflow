import { truncate, writeFile } from 'node:fs/promises';
import { AssistantPage, PermissionMode, THEME_IDS, ThemeId } from '@aw/shared';
import { expect } from '@playwright/test';
import { imageAvailable } from '../packages/server/test/helpers/db-containers.ts';
import { SSH_IMAGE } from '../packages/server/test/helpers/ssh.ts';
import { test } from './assistant-fixtures.ts';
import { deferredAppTool, patchSettings, queueAssistantTurn } from './helpers.ts';
import { sshWorkbench } from './ssh-workbench.ts';

test.beforeEach(async () => {
  test.skip(!(await imageAvailable(SSH_IMAGE)), '需要隔离的 Linux OpenSSH 镜像');
});
test('首个远程操作读取，查看真实文本与二进制，手动分页引用，下载只展示一张来源卡', async ({
  page,
  request,
  ownConversation,
}) => {
  const { remote, serverId, id, send, select, dispose } = await sshWorkbench(request, ownConversation);
  try {
    await remote.exec(
      'sh',
      '-ec',
      `mkdir /home/aw/test; cd /home/aw/test; echo '检查完成' > 检查.txt; head -c 12200 /dev/zero | tr '\\000' A > app.log; echo '请求结束' >> app.log; printf '\\377' > app.jar; ln -s . current`,
    );
    await select();
    await page.goto(`/?conversation=${id}`);
    const panel = page.getByTestId('ssh-panel');
    const files = page.getByTestId('ssh-files');
    const input = page.getByLabel('告诉助手，或开始任务', { exact: true });
    const button = (name: string) => files.getByRole('button', { name, exact: true });
    await expect(page.getByRole('button', { name: '从对话移除' })).toBeVisible();
    const path = '/home/aw/test/检查.txt';
    const calls: string[] = [];
    page.on('request', (r) => {
      if (r.url().endsWith(`/ssh/servers/${serverId}/files`)) calls.push(r.url());
    });
    await queueAssistantTurn(request, [
      deferredAppTool('ssh_read_file', { serverId, path }),
      { type: 'text', text: '已读取远程结果' },
    ]);
    await input.fill('稍后请发布');
    await send('检查运行结果');
    await expect(files.getByTestId('ssh-preview')).toContainText('检查完成');
    await expect(input).toBeFocused();
    expect(calls).toHaveLength(0);
    await button('上一级').click();
    await files.getByRole('button', { name: /current/ }).click();
    await expect(files.getByLabel('远程路径')).toHaveValue('/home/aw/test/current');
    await files.getByRole('button', { name: /app\.jar/ }).click();
    await expect(files).toContainText('二进制');
    await button('上一级').click();
    await files.getByRole('button', { name: /app\.log/ }).click();
    await button('下一页').click();
    await expect(files.getByTestId('ssh-preview')).toContainText('请求结束');
    await button('上一页').click();
    await expect(button('下一页')).toBeVisible();
    await button('上一级').click();
    await files.getByRole('button', { name: /检查\.txt/ }).click();
    await button('引用到对话').click();
    await expect(input.locator('xpath=ancestor::form')).toContainText('检查.txt · 远程引用.txt');
    await expect(input).toHaveValue('稍后请发布');
    await page.getByRole('button', { name: '收起工作台', exact: true }).first().click();
    await queueAssistantTurn(request, [
      deferredAppTool('ssh_download', { serverId, path }),
      { type: 'text', text: '下载完毕' },
    ]);
    await send('下载原始文件');
    await expect(panel.getByTestId('ssh-transfer')).toContainText('已完成');
    const history = page.getByTestId('home-messages');
    await expect(history).toContainText('下载完毕');
    await expect(history.getByText(`发布验证 · ${path}`, { exact: true })).toHaveCount(1);
    await panel.getByRole('button', { name: '终端', exact: true }).click();
    await expect(panel).toContainText('下载');
    await expect(panel).toContainText('读取文件');
  } finally {
    await dispose();
  }
});
test('已有目标的直接覆盖只有一次确认，拒绝无写入，开始时切到传输并显示字节进度', async ({
  page,
  request,
  ownConversation,
}, info) => {
  test.setTimeout(90000);
  const { remote, serverId, id, post, select, dispose } = await sshWorkbench(
    request,
    ownConversation,
    PermissionMode.Ask,
    'direct',
  );
  try {
    await page.setViewportSize({ width: 1420, height: 850 });
    await patchSettings(request, { 'ui.theme': ThemeId.Codex });
    await select();
    await page.goto(`/?conversation=${id}`);
    await expect(page.getByRole('button', { name: '从对话移除' })).toBeVisible();
    const path = '/tmp/trade-api.jar';
    await remote.exec('sh', '-ec', 'echo 原版本 >/tmp/trade-api.jar; chown aw /tmp/trade-api.jar');
    const local = info.outputPath('trade-api.jar');
    await writeFile(local, '安装包');
    const size = 24 * 1024 ** 2;
    await truncate(local, size);
    const item = await (await post('/attachments/local-file', { path: local })).json();
    const cards = page.getByTestId('confirmation-card');
    const panel = page.getByTestId('ssh-panel');
    async function ask(text: string) {
      await queueAssistantTurn(request, [
        deferredAppTool('ssh_upload', { serverId, path, attachment_id: item.id }),
        { type: 'text', text: '请确认发布' },
      ]);
      await post(`/assistant/conversations/${id}/messages`, {
        text,
        attachmentIds: [item.id],
        context: { page: AssistantPage.Home, params: {} },
      });
      const card = cards.last();
      await expect(card.getByRole('button', { name: '确认', exact: true })).toBeVisible();
      await expect(card).toContainText('同名文件将直接覆盖，中断后可能不完整');
      await expect(card).toContainText('上传执行时的文件');
      await expect(card).toContainText('trade-api.jar → /tmp/trade-api.jar');
      await expect(panel).toHaveCount(0);
      return card;
    }
    const first = await ask('上传安装包');
    await first.getByRole('button', { name: '取消', exact: true }).click();
    await expect(first.getByRole('button', { name: '确认', exact: true })).toHaveCount(0);
    expect(await remote.exec('cat', path)).toBe('原版本\n');
    const next = await ask('确认更新 SIT 上的交易服务');
    await next.getByRole('button', { name: '确认', exact: true }).click();
    const transfer = panel.getByTestId('ssh-transfer');
    await expect(transfer).toContainText('直接覆盖');
    await expect(transfer.getByRole('progressbar')).toHaveAttribute('max', String(size));
    await expect(transfer).toContainText('已完成', { timeout: 45000 });
    await expect(transfer.getByRole('progressbar')).toHaveAttribute('value', String(size));
    await expect(cards).toHaveCount(2);
    expect((await remote.exec('stat', '-c', '%s', path)).trim()).toBe(String(size));
    for (const theme of THEME_IDS) {
      await patchSettings(request, { 'ui.theme': theme });
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      await expect(transfer).toBeVisible();
      expect(await panel.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
      if (theme === ThemeId.Codex || theme === ThemeId.Default)
        await page.screenshot({ path: info.outputPath(`files-${theme}.png`), animations: 'disabled' });
    }
  } finally {
    await dispose();
    await patchSettings(request, { 'ui.theme': ThemeId.Codex });
  }
});
