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
    await expect(page.getByTestId('ssh-current')).toBeVisible();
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
    const output = panel.getByTestId('ssh-command-output');
    await expect(output.first()).toContainText('已开始检查');
    await expect(output.first()).not.toContainText('校验完成');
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
    await expect(output.last()).toHaveText('下一轮结果');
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
    await expect(output.last()).toHaveText('等待切页');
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
    await button('添加资料与上下文').click();
    await page.getByRole('menuitem', { name: '选择服务器' }).click();
    await button('从对话移除').click();
    await expect(page.getByTestId('ssh-current')).toHaveCount(0);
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
    await expect(page.getByTestId('ssh-current')).toBeVisible();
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
    await expect(chip).toHaveCount(0);
    await expect(input.locator('xpath=ancestor::form').getByTestId('ssh-targets')).toHaveCount(0);
    await expect(page.getByTestId('ssh-current')).toBeVisible();
    await expect(page.getByTestId('ssh-panel')).toHaveCount(0);
    await page.goto(`/servers?serverId=${serverId}`);
    await page.getByRole('button', { name: '加入对话', exact: true }).click();
    await page.getByRole('dialog').getByRole('combobox').selectOption(id);
    await page.getByRole('dialog').getByRole('button', { name: '加入对话', exact: true }).click();
    await expect(page.getByTestId('ssh-current')).toBeVisible();
    expect(new URL(page.url()).searchParams.get('conversation')).toBe(id);
    const selected = await request.get(`${API_BASE}/ssh/conversations/${id}`, { headers: AUTH });
    expect((await selected.json()).items).toMatchObject([{ id: serverId, conversations: 2 }]);
  } finally {
    await dispose();
  }
});

test('主会话从已保存的配置发起连接，安全表单核实身份后自动续跑，换话题或刷新无需再选', async ({
  page,
  request,
  ownConversation,
}, info) => {
  const { id, remote, post, send, dispose } = await sshWorkbench(request, ownConversation);
  const { id: serverId } = await (
    await post('/ssh/servers', { config: { ...remote.config, name: '开发机', environment: 'DEV' } })
  ).json();
  try {
    await page.setViewportSize({ width: 1440, height: 870 });
    await page.goto(`/?conversation=${id}`);
    await queueAssistantTurn(request, [
      deferredAppTool('ssh_list_servers', {}),
      deferredAppTool('ssh_use_server', { serverId }),
      { type: 'text', text: '请在应用中连接开发机。' },
    ]);
    await send('登录开发机，看下磁盘空间。');
    const approval = page.getByTestId('confirmation-card').last();
    await expect(approval).toContainText('开发机');
    const panel = page.getByTestId('ssh-panel');
    await expect(panel).toHaveCount(0);
    await approval.getByRole('button', { name: '连接并继续' }).click();
    const login = page.getByRole('dialog', { name: '连接「开发机」' });
    await login.getByLabel('密码', { exact: true }).fill(remote.password);
    await login.getByRole('button', { name: '连接并继续' }).click();
    const trust = page.getByRole('dialog', { name: '首次连接此服务器' });
    await expect(trust).toContainText('自动校验');
    await expect(trust.locator('code')).toBeHidden();
    await page.screenshot({ path: info.outputPath('trust.png'), animations: 'disabled' });
    await queueAssistantTurn(request, [
      deferredAppTool('ssh_exec', { serverId, command: 'df -h /' }),
      { type: 'text', text: '已核对磁盘空间。' },
    ]);
    await trust.getByRole('button', { name: '信任并连接' }).click();
    await expect(panel).toContainText('Filesystem');
    await expect(panel).toContainText('退出码 0');
    await expect(page.getByTestId('home-messages')).not.toContainText(remote.password);
    await page.getByRole('button', { name: '收起工作台', exact: true }).first().click();
    await expect(page.getByTestId('ssh-current')).toHaveAccessibleName(/开发机/);
    await queueAssistantTurn(request, [{ type: 'text', text: '今天下午两点在开发环境联调。' }]);
    await send('帮我写一句联调通知。');
    await expect(page.getByTestId('home-messages')).toContainText('下午两点');
    await expect(panel).toHaveCount(0);
    await page.reload();
    await expect(page.getByTestId('ssh-current')).toHaveAccessibleName(/开发机/);
    await expect(page.getByTestId('ssh-targets')).toHaveCount(0);
    await queueAssistantTurn(request, [
      deferredAppTool('ssh_exec', { serverId, command: 'free -h' }),
      deferredAppTool('ssh_exec', { serverId, command: 'ps -o pid,user,comm | head -5' }),
      { type: 'text', text: '已核对开发机的内存和进程。' },
    ]);
    await send('再看看服务器，内存还够吗？');
    await expect(panel).toContainText('Mem:');
    await expect(panel).toContainText('PID');
    await expect(page.getByTestId('home-messages')).toContainText('内存和进程');
    const output = panel.getByTestId('ssh-command-output');
    await expect(output).toHaveCount(3);
    await expect(panel.locator('pre code span').first()).toBeVisible();
    await expect(panel.getByText('已完成', { exact: true })).toBeVisible();
    await page.screenshot({ path: info.outputPath('return-to-server.png'), animations: 'disabled' });
    await patchSettings(request, { 'ui.theme': ThemeId.Default });
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'default');
    await page.screenshot({ path: info.outputPath('return-to-server-dark.png'), animations: 'disabled' });
    await panel.getByRole('button', { name: '折叠这条输出' }).first().click();
    await expect(output.first()).toBeHidden();
    await expect(output.last()).toBeVisible();
    await panel.getByRole('button', { name: '折叠输出', exact: true }).click();
    await expect(output.last()).toBeHidden();
    await queueAssistantTurn(request, [
      deferredAppTool('ssh_exec', { serverId, command: 'echo 继续检查' }),
      { type: 'text', text: '检查完成' },
    ]);
    await send('再检查一次');
    await expect(output.last()).toHaveText('继续检查');
    await expect(output.last()).toBeVisible();
    await expect(output.first()).toBeHidden();
    await panel.getByRole('button', { name: '展开这条输出' }).first().click();
    await expect(output.first()).toBeVisible();
    await expect(output.nth(1)).toBeHidden();
    await panel.getByRole('button', { name: '折叠输出', exact: true }).click();
    await panel.getByRole('button', { name: '展开输出', exact: true }).click();
    await expect(output.nth(1)).toBeVisible();
  } finally {
    await patchSettings(request, { 'ui.theme': ThemeId.Codex });
    await request.delete(API_BASE + '/ssh/servers/' + serverId, { headers: AUTH });
    await dispose();
  }
});

test('生产环境服务器在顶栏胶囊与面板显示警示，但不覆盖完全访问档位', async ({ page, request, ownConversation }) => {
  const { id, remote, post, dispose } = await sshWorkbench(request, ownConversation);
  const { id: prodId } = await (
    await post('/ssh/servers', { config: { ...remote.config, name: '交易主库', environment: 'PROD' } })
  ).json();
  try {
    await request.patch(`${API_BASE}/assistant/conversations/${id}`, {
      headers: AUTH,
      data: { permissionMode: 'full' },
    });
    await page.setViewportSize({ width: 1440, height: 870 });
    await page.goto(`/?conversation=${id}`);
    const input = page.getByLabel('告诉助手，或开始任务', { exact: true });
    await input.fill('@PROD');
    await page.getByRole('option', { name: /交易主库/ }).click();
    const login = page.getByRole('dialog', { name: '连接「交易主库」' });
    await login.getByLabel('密码', { exact: true }).fill(remote.password);
    await login.getByRole('button', { name: '选入当前对话' }).click();
    await page.getByRole('dialog', { name: '首次连接此服务器' }).getByRole('button', { name: '信任并连接' }).click();
    const pill = page.getByTestId('ssh-current');
    await expect(pill).toHaveAttribute('data-prod', 'true');
    await expect(pill).toContainText('PROD · 交易主库');
    await pill.click();
    const panel = page.getByTestId('ssh-panel');
    await expect(panel.getByRole('note')).toContainText('生产环境目标');
    await page.getByRole('button', { name: '收起工作台', exact: true }).first().click();
    await queueAssistantTurn(request, [
      deferredAppTool('ssh_exec', { serverId: prodId, command: 'echo prod-ok' }),
      { type: 'text', text: '已在完全访问下执行。' },
    ]);
    await input.fill('检查主库输出');
    await input.press('Enter');
    await expect(panel).toContainText('prod-ok');
    await expect(page.getByTestId('home-messages')).toContainText('已在完全访问下执行。');
  } finally {
    await request.delete(`${API_BASE}/ssh/servers/${prodId}`, { headers: AUTH });
    await dispose();
  }
});
