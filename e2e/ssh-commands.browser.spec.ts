import { PermissionMode, ThemeId } from '@aw/shared';
import { expect } from '@playwright/test';
import { imageAvailable } from '../packages/server/test/helpers/db-containers.ts';
import { SSH_IMAGE } from '../packages/server/test/helpers/ssh.ts';
import { test } from './assistant-fixtures.ts';
import { API_BASE, AUTH } from './env.ts';
import { deferredAppTool, patchSettings, queueAssistantTurn } from './helpers.ts';
import { sshWorkbench } from './ssh-workbench.ts';

test.beforeEach(async () => {
  test.skip(!(await imageAvailable(SSH_IMAGE)), '需要隔离的 Linux OpenSSH 镜像');
});

test('真实 SSH 先显示首段输出，不影响草稿焦点，同轮收起不抢回，重新查看和下一轮可见', async ({
  page,
  request,
  ownConversation,
}, info) => {
  const { remote, serverId, id, dispose, send, chat, select } = await sshWorkbench(request, ownConversation);
  try {
    await page.setViewportSize({ width: 1420, height: 850 });
    await patchSettings(request, { 'ui.theme': ThemeId.Codex });
    await page.goto(`/?conversation=${id}`);
    const panel = page.getByTestId('ssh-panel');
    const input = page.getByLabel('告诉助手，或开始任务', { exact: true });
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    await button('添加资料与上下文').click();
    await page.getByRole('menuitem', { name: '选择服务器' }).click();
    await button('选入当前对话').click();
    await expect(button('从对话移除')).toBeVisible();
    await expect(panel).toHaveCount(0);
    const run = (command: string) => deferredAppTool('ssh_exec', { serverId, command });
    await queueAssistantTurn(request, [
      deferredAppTool('ssh_list_servers', {}),
      run('pwd\necho 已开始检查\nwhile [ ! -f /tmp/release ]; do sleep 0.1; done\necho 校验完成'),
      run('echo 版本已核对'),
      { type: 'text', text: '检查通过' },
    ]);
    const draft = '下一步请把报告发给我';
    await input.fill(draft);
    await send('核对发布目录和版本');
    await expect(
      panel
        .getByText(/已开始检查/)
        .filter({ hasNotText: /echo/ })
        .last(),
    ).toBeVisible();
    await expect(panel).toContainText('aw@127.0.0.1');
    await expect(panel).toContainText(remote.config.initialDirectory);
    await expect(panel).toContainText('echo 校验完成');
    await expect(panel).toContainText('执行中');
    await expect(input).toHaveValue(draft);
    await expect(input).toBeFocused();
    await page.screenshot({ path: info.outputPath('commands-codex.png'), animations: 'disabled' });
    await button('收起工作台').first().click();
    await expect(panel).toHaveCount(0);
    await remote.exec('touch', '/tmp/release');
    await expect(page.getByTestId('home-messages')).toContainText('检查通过');
    await expect(panel).toHaveCount(0);
    await expect(page.getByTestId('ssh-step')).toContainText('2 步');
    await page.getByTestId('ssh-step').last().getByRole('button', { name: '查看现场' }).click();
    await expect(panel).toContainText('退出码 0');
    await expect(panel).toContainText('版本已核对');
    await expect(panel).toContainText('校验完成');
    await button('收起工作台').first().click();
    await queueAssistantTurn(request, [run('echo 下一轮结果'), { type: 'text', text: '核对完毕' }]);
    await send('再核对一次');
    await expect(panel).toContainText('下一轮结果');
    await expect(panel.getByText('下一轮结果', { exact: true })).toBeVisible();
    await patchSettings(request, { 'ui.theme': ThemeId.Default });
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'default');
    await page.screenshot({ path: info.outputPath('commands-default.png'), animations: 'disabled' });
    await button('收起工作台').first().click();
    await queueAssistantTurn(request, [
      run('echo 等待切页; while [ ! -f /tmp/continue ]; do sleep 0.1; done'),
      run('echo 后续命令'),
      { type: 'text', text: '后续完成' },
    ]);
    await send('切换工作台后继续');
    await expect(panel.getByText('等待切页', { exact: true })).toBeVisible();
    await button('浏览文件').click();
    const files = page.getByRole('complementary', { name: '文件', exact: true });
    await expect(files).toBeVisible();
    await remote.exec('touch', '/tmp/continue');
    await expect(page.getByTestId('home-messages')).toContainText('后续完成');
    await expect(files).toBeVisible();
    const other = await chat();
    await select(other);
    await button('收起工作台').first().click();
    await queueAssistantTurn(request, [run('echo 后台 >> /tmp/other'), { type: 'text', text: '已检查' }]);
    await send('后台运行', other);
    await expect
      .poll(async () => {
        const r = await request.get(`${API_BASE}/ssh/conversations/${other}`, { headers: AUTH });
        return (await r.json()).activities[0]?.exitCode;
      })
      .toBe(0);
    await expect(panel).toHaveCount(0);
    expect(await remote.exec('cat', '/tmp/other')).toBe('后台\n');
    await expect(input).toHaveValue(draft);
    await button('从对话移除').click();
    await expect(button('从对话移除')).toHaveCount(0);
  } finally {
    await dispose();
    await patchSettings(request, { 'ui.theme': ThemeId.Codex });
  }
});
test('审批阶段切换工作台不消耗首次跟随，重连旧卡失效，取消不执行，窄屏可返回对话', async ({
  page,
  request,
  ownConversation,
}) => {
  const { remote, serverId, id, base, dispose, reconnect, post } = await sshWorkbench(
    request,
    ownConversation,
    PermissionMode.Ask,
  );
  try {
    await page.setViewportSize({ width: 1024, height: 700 });
    await page.goto(`/?conversation=${id}`);
    const panel = page.getByTestId('ssh-panel');
    const input = page.getByLabel('告诉助手，或开始任务', { exact: true });
    await input.fill('@发布验证');
    await page.getByRole('option', { name: /发布验证/ }).click();
    await expect(page.getByRole('button', { name: '从对话移除' })).toBeVisible();
    const card = page.getByTestId('confirmation-card').last();
    const ask = async (name: string) => {
      await queueAssistantTurn(request, [
        deferredAppTool('ssh_exec', { serverId, command: `echo ${name} >> /tmp/result; echo 远程回执` }),
        { type: 'text', text: '请确认本次操作' },
      ]);
      await input.fill(name);
      await input.press('ControlOrMeta+Enter');
      await expect(card).toContainText(`echo ${name}`);
      await expect(card).toContainText('aw@127.0.0.1');
      await expect(card).toContainText(remote.config.initialDirectory);
      await expect(panel).toHaveCount(0);
    };
    const confirm = () => card.getByRole('button', { name: '确认', exact: true }).click();
    await ask('拒绝');
    await card.getByRole('button', { name: '取消', exact: true }).click();
    await expect(panel).toHaveCount(0);
    await ask('等待重连');
    await post(base + '/disconnect');
    await reconnect();
    await expect(card).toContainText('原连接已失效');
    await confirm();
    await expect(card).toContainText('失效');
    await expect(panel).toHaveCount(0);
    await ask('明确同意');
    await page.getByRole('button', { name: '打开工作台', exact: true }).first().click();
    await page.getByRole('complementary').getByRole('button', { name: '收起工作台', exact: true }).click();
    await confirm();
    await expect(panel).toContainText('退出码 0');
    expect(await remote.exec('cat', '/tmp/result')).toBe('明确同意\n');
    await panel.getByRole('button', { name: '返回对话' }).click();
    await expect(panel).toHaveCount(0);
    await page.setViewportSize({ width: 1280, height: 820 });
    await ask('切换文件页');
    await page.getByRole('button', { name: '浏览文件', exact: true }).click();
    await expect(page.getByRole('complementary', { name: '文件', exact: true })).toBeVisible();
    await confirm();
    await expect(panel).toContainText('echo 切换文件页');
    await expect(panel.getByText(/退出码 0/)).toHaveCount(2);
  } finally {
    await dispose();
  }
});
test('首次发言前从输入框选入，草稿移交给新对话，服务器页可为另一个对话添加同一目标', async ({
  page,
  request,
  ownConversation,
}) => {
  const { id, serverId, dispose } = await sshWorkbench(request, ownConversation);
  try {
    await page.goto('/?assistant=true');
    const input = page.getByLabel('告诉助手，或开始任务', { exact: true });
    await input.fill('@SIT');
    await page.getByRole('option', { name: /发布验证/ }).click();
    const chip = page.getByRole('button', { name: '从对话移除' });
    await expect(chip).toBeVisible();
    await queueAssistantTurn(request, [deferredAppTool('ssh_list_servers', {}), { type: 'text', text: '已查目标' }]);
    await input.fill('列出服务器');
    await input.press('ControlOrMeta+Enter');
    await expect(page.getByTestId('home-messages')).toContainText('已查目标');
    await expect(chip).toBeVisible();
    await expect(page.getByTestId('ssh-panel')).toHaveCount(0);
    await page.goto(`/servers?serverId=${serverId}`);
    await page.getByRole('button', { name: '加入对话', exact: true }).click();
    await page.getByRole('dialog').getByRole('combobox').selectOption(id);
    await page.getByRole('dialog').getByRole('button', { name: '加入对话', exact: true }).click();
    await expect(chip).toBeVisible();
    expect(new URL(page.url()).searchParams.get('conversation')).toBe(id);
    const selected = await request.get(`${API_BASE}/ssh/conversations/${id}`, { headers: AUTH });
    expect((await selected.json()).items).toMatchObject([{ id: serverId, conversations: 2 }]);
  } finally {
    await dispose();
  }
});
