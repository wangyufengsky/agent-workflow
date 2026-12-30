import { randomUUID } from 'node:crypto';
import { PermissionMode, sshSelectionSchema, sshServerSchema } from '@aw/shared';
import { expect, test } from '@playwright/test';
import { startSsh } from '../packages/server/test/helpers/ssh.ts';
import { sshDesktop } from './ssh-live.ts';

test.skip(!process.env.AW_OC_TEST_MODEL, '需显式选择已核实的免费模型 AW_OC_TEST_MODEL');
test('免费模型核对两台同名主机的随机标识，经一次审批编辑 UAT，移除后继续读取 SIT', async ({ request }, info) => {
  test.setTimeout(9 * 60_000);
  const { page, post, input, remote, serverId, id, read, dispose } = await sshDesktop(request, PermissionMode.Ask);
  const second = await startSsh();
  try {
    const path = '/home/aw/service.conf';
    const a = randomUUID().slice(0, 10),
      b = randomUUID().slice(0, 10);
    const first = `marker=${a}\nverbosity=normal\n`;
    const other = `marker=${b}\nverbosity=detailed\n`;
    for (const [s, value] of [
      [remote, first],
      [second, other],
    ] as const)
      await s.exec('sh', '-ec', 'printf "%s" "$1" > "$2"; chown aw "$2"', 'write', value, path);
    const config = { ...second.config, environment: 'UAT', notes: '验收环境，配置在 /home/aw/service.conf' };
    const uat = sshServerSchema.parse(await (await post('/ssh/servers', { config })).json());
    await post(`/ssh/servers/${uat.id}/connect`, {
      secret: second.password,
      trustedHost: { algorithm: 'ssh-ed25519', fingerprint: await second.fingerprint() },
    });
    await input.fill('@UAT');
    await page.getByRole('option', { name: /发布验证/ }).click();
    await expect(page.getByTestId('ssh-current')).toHaveAccessibleName(/UAT/);
    const panel = page.getByTestId('ssh-panel');
    const history = page.getByTestId('home-messages');
    const cards = page.getByTestId('confirmation-card');
    const send = async (message: string) => {
      await input.fill(message);
      await input.press('ControlOrMeta+Enter');
    };
    await send(
      `请核对已选择的两台同名发布验证服务器。通过 app_tools 发现 ssh 工具，用 app_call 调用 ssh_list_servers。严格依次用 ssh_read_file 先读取 SIT 再读 UAT 的 ${path}，比较两个 marker。只在 UAT 用 ssh_edit_file 把 verbosity=detailed 改为 verbosity=normal，保留其他内容。使用 UAT 刚读出的 page.path 和 page.version。只提交一次，等待批准。只用上述 SSH 专用工具。返回成功后只回复一行 SIT和UAT的两个原始marker值，用竖线分隔，不要标签和空格。`,
    );
    await expect(panel.getByTestId('ssh-preview')).toContainText(a, { timeout: 210_000 });
    const card = cards.last();
    await expect(card.getByTestId('ssh-diff')).toContainText('verbosity=detailed', { timeout: 180_000 });
    await expect(card).toContainText('UAT');
    await expect(card).toContainText('verbosity=normal');
    await expect(panel.getByTestId('ssh-preview')).toContainText(a);
    expect(await second.exec('cat', path)).toBe(other);
    await page.screenshot({ path: info.outputPath('ssh-edit-proposal.png') });
    await card.getByRole('button', { name: '确认', exact: true }).click();
    await expect(history.getByText(a + '|' + b, { exact: true }).last()).toBeVisible({ timeout: 150_000 });
    await expect(cards).toHaveCount(1);
    expect(await remote.exec('cat', path)).toBe(first);
    expect(await second.exec('cat', path)).toBe(other.replace('detailed', 'normal'));
    const selected = async () => sshSelectionSchema.parse(await read(`/ssh/conversations/${id}`));
    const { activities } = await selected();
    expect(activities).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ serverId, kind: 'read', state: 'completed' }),
        expect.objectContaining({ serverId: uat.id, kind: 'read', state: 'completed' }),
        expect.objectContaining({ serverId: uat.id, kind: 'edit', state: 'completed' }),
      ]),
    );
    expect(activities.filter((item) => item.kind === 'edit')).toHaveLength(1);
    await expect(panel.getByTestId('ssh-preview')).toContainText(a);
    await card.getByRole('button', { name: '查看现场' }).click();
    await expect(panel.getByTestId('ssh-preview')).toContainText(b);
    await expect(panel.getByTestId('ssh-preview')).toContainText('verbosity=normal');
    await page.screenshot({ path: info.outputPath('ssh-edit-receipt.png') });
    await page.getByRole('button', { name: '添加资料与上下文' }).click();
    await page.getByRole('menuitem', { name: '选择服务器' }).click();
    const targets = page.getByTestId('ssh-targets');
    await expect(targets.getByRole('button', { name: '从对话移除' })).toHaveCount(2);
    await targets
      .getByRole('button', { name: /UAT · 发布验证/ })
      .locator('..')
      .getByRole('button', { name: '从对话移除' })
      .click();
    // 工作台已回到 SIT，顶部无需再重复显示快捷入口。
    const rail = page.getByRole('complementary', { name: '服务器', exact: true });
    await expect(rail.getByText('SIT', { exact: true })).toBeVisible();
    await expect(rail).toContainText(`aw@127.0.0.1:${remote.config.port}`);
    await expect(page.getByTestId('ssh-current')).toHaveCount(0);
    expect(await selected()).toMatchObject({ currentServerId: serverId, items: [{ id: serverId }] });
    const marker = randomUUID();
    await remote.exec('sh', '-ec', 'printf "%s" "$1" > "$2"', 'write', marker, path);
    await send(
      `请在仍然选中的 SIT 上再次用 ssh_read_file 读取 ${path}，文件已变化，只回复最新文件的完整内容，不要解释。`,
    );
    await expect(panel.getByTestId('ssh-preview')).toHaveText(marker, { timeout: 180_000 });
    await expect(history.getByText(marker, { exact: true }).last()).toBeVisible({ timeout: 120_000 });
  } finally {
    await Promise.all([second.stop(), dispose()]);
  }
});
