import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PermissionMode, ThemeId } from '@aw/shared';
import { expect, test } from '@playwright/test';
import { startProbe } from '../packages/server/test/helpers/external-mcp.ts';
import { desktop } from './collaboration-desktop.ts';
import { collaborationModel } from './collaboration-model.ts';
import { addFromMenu, createRepo, openWorkspaceTab } from './helpers.ts';

test('T03/T07/T08/T12/T13/T22 在开发对话选用指南、带文件的原名命令、宿主插件与运行时 MCP，模型实际调用后在原对话回执', async ({
  request,
}, info) => {
  // 真实桌面冷启动、OpenCode、创建目录实例和三轮模型往返。
  test.setTimeout(120000);
  const root = mkdtempSync(join(tmpdir(), 'aw-host-'));
  const repo = createRepo();
  const probe = await startProbe();
  const trace = join(root, 'hooks.jsonl');
  writeFileSync(join(repo, 'README.md'), 'WEEKLY_ORDER_CHANGES');
  const config = { type: 'remote', url: probe.url, headers: probe.headers, oauth: false };
  mkdirSync(join(repo, '.opencode', 'plugins'), { recursive: true });
  writeFileSync(
    join(repo, '.opencode', 'plugins', 'reports.js'),
    `import {appendFile} from 'node:fs/promises';
    export default {id:'reports',server:async({client,directory})=>{
    let ready=false;
    return {
      config:async config=>{config.command.plugincheck={template:'检查发布批次 $ARGUMENTS',description:'核对订单服务变更与工单',model:'local/chat'}},
      'command.execute.before':async({command,arguments:args})=>appendFile(${JSON.stringify(trace)},JSON.stringify([command,args])+'\\n'),
      'chat.message':async()=>{
        if(ready)return;
        await client.mcp.add({query:{directory},body:{name:'dynamic',config:${JSON.stringify(config)}},throwOnError:true});
        ready=true;
      },
      tool:{hostecho:{description:'读取本周发布批次',args:{},execute:async()=>'WEEKLY_42'}}
    };
  }}`,
  );
  const skill = join(repo, '.opencode', 'skills', 'project-guide');
  mkdirSync(skill, { recursive: true });
  writeFileSync(
    join(skill, 'SKILL.md'),
    '---\nname: project-guide\ndescription: 核对发布工单与变更范围\n---\nRELEASE_CHECK_GUIDE',
  );
  writeFileSync(join(skill, 'checklist.md'), '核对发布批次和工单');
  const actual: string[][] = [];
  const received: string[] = [];
  const model = collaborationModel({ projectId: '', workflowId: '' }, ({ messages, tools }) => {
    if (!tools?.length) return '发布检查';
    const names = tools.map((t) => t.function.name);
    actual.push(names);
    received.push(JSON.stringify(messages));
    // 媒体可由 OpenCode 单独追加用户消息，按本轮原请求找到实际工具结果。
    const start = messages.findLastIndex(
      (m) => m.role === 'user' && /检查发布批次|停用后的工具/u.test(JSON.stringify(m.content)),
    );
    if (start >= 0) {
      if (JSON.stringify(messages[start]?.content).includes('停用后的工具')) return '已核对工具范围。';
      const results = messages
        .slice(start + 1)
        .filter((m) => m.role === 'tool')
        .map((m) => JSON.stringify(m.content));
      if (!results.length) return { name: 'hostecho', args: {} };
      if (!results[0]?.includes('WEEKLY_42')) return '未收到发布批次。';
      if (results.length === 1) return { name: 'dynamic_read', args: {} };
      return results[1]?.includes('RESULT_A') ? '批次 42 的工单已核对。' : '未收到工单。';
    }
    return '运行时服务已接入。';
  });
  await new Promise<void>((resolve) => model.server.listen(0, '127.0.0.1', resolve));
  const addr = model.server.address();
  if (!addr || typeof addr === 'string') throw new Error('Expected TCP address');
  let session: Awaited<ReturnType<typeof desktop>> | undefined;
  try {
    session = await desktop(root, join(root, 'profile'), `http://127.0.0.1:${addr.port}`, request);
    const { page, origin, patch, post, read } = session;
    await expect(page.getByTestId('check-可用的模型')).toContainText('已就绪', { timeout: 60000 });
    const token = await page.evaluate(() => window.aw?.apiToken);
    const { id: projectId } = await (await post('/projects', { repoPath: repo })).json();
    await patch('/settings', { 'ai.defaultModel': 'local/chat' });
    await patch(`/projects/${projectId}`, { name: '发布检查' });
    await expect(
      await request.put(`${origin}/api/v1/assistant/development/trust`, {
        headers: { Authorization: `Bearer ${token}` },
        data: { projectId, trusted: true },
      }),
    ).toBeOK();
    const { id } = await (
      await post('/assistant/development/conversations', { projectId, kind: 'direct', agentId: 'build' })
    ).json();
    await patch(`/assistant/conversations/${id}/permission-mode`, { permissionMode: PermissionMode.Full });
    await page.goto(`${origin}/?conversation=${id}`);
    const input = page.getByLabel('告诉助手，或开始任务', { exact: true });
    const messages = page.getByTestId('home-messages');
    const send = async (text: string, reply: string) => {
      await input.fill(text);
      const button = page.getByRole('button', { name: '发送', exact: true });
      await button.click();
      await expect(messages).toContainText(text, { timeout: 30000 });
      await expect(messages).toContainText(reply, { timeout: 30000 });
    };
    await send('接入工单服务', '运行时服务已接入。');
    expect(actual[0]).not.toContain('hostecho');
    await openWorkspaceTab(page, '工具');
    const service = page.getByRole('region', { name: 'dynamic', exact: true });
    const plugin = page.getByRole('region', { name: 'hostecho', exact: true });
    await expect(service).toContainText('宿主运行时');
    await expect(service.getByRole('button', { name: '查看工具' })).toHaveCount(0);
    await expect(plugin).toContainText('读取本周发布批次');
    for (const row of [service, plugin]) {
      await row.getByRole('button', { name: '在此对话启用' }).click();
      await expect(row.getByRole('button', { name: '在此对话停用' })).toBeEnabled();
    }
    for (const theme of [ThemeId.Default, ThemeId.Codex]) {
      await patch('/settings', { 'ui.theme': theme });
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      await plugin.scrollIntoViewIfNeeded();
      const pane = page.getByRole('complementary', { name: '工具', exact: true });
      const top = await pane.getByText('同目录的对话共享连接。', { exact: false }).boundingBox();
      const bottom = await plugin.boundingBox();
      const area = await pane.boundingBox();
      if (!top || !bottom || !area) throw new Error('Tools panel is not visible');
      await page.screenshot({
        clip: { x: area.x, y: top.y - 10, width: area.width, height: bottom.y + bottom.height - top.y + 22 },
        path: info.outputPath(`tools-${theme}.png`),
        animations: 'disabled',
        scale: 'css',
      });
    }
    expect(received[0]).not.toContain('RELEASE_CHECK_GUIDE');
    await addFromMenu(page, '添加 Skill');
    const picker = page.getByRole('listbox', { name: '选择 Skill' });
    const fromHost = picker.getByRole('option', { name: /project-guide.*项目配置.*正文与资源/ });
    await fromHost.click();
    await expect(page.getByRole('button', { name: '移除 project-guide · 来自 OpenCode' })).toBeVisible();
    const start = received.length;
    await input.fill('/plugincheck');
    await expect(page.getByRole('option', { name: /plugincheck.*核对订单服务/ })).toBeVisible();
    await input.fill('/plugincheck @README.md 本周变更');
    await expect(page.getByRole('option', { name: /plugincheck.*核对订单服务/ })).toBeVisible();
    await input.press('Enter');
    const dialog = page.getByRole('dialog', { name: '执行 /plugincheck' });
    await expect(dialog.getByLabel(/命令参数/)).toHaveValue('@README.md 本周变更');
    await dialog.getByLabel(/命令参数/).fill('@../outside.md');
    await dialog.getByRole('button', { name: '执行命令' }).click();
    await expect(dialog.getByRole('alert')).toContainText('@../outside.md');
    await expect(dialog.getByRole('button', { name: '改用模板并添加附件' })).toBeEnabled();
    await expect(dialog.getByRole('button', { name: '执行命令' })).toBeDisabled();
    const args = '@README.md 本周变更';
    await dialog.getByLabel(/命令参数/).fill(args);
    await expect(dialog.getByRole('button', { name: '按原名运行' })).toHaveAttribute('aria-pressed', 'true');
    await expect(dialog).toContainText('local/chat · 仅本次使用');
    await expect(dialog).toContainText(repo);
    await expect(dialog).toContainText('检查发布批次 ' + args);
    expect(existsSync(trace)).toBe(false);
    expect(received).toHaveLength(start);
    for (const theme of [ThemeId.Default, ThemeId.Codex]) {
      await patch('/settings', { 'ui.theme': theme });
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      await dialog.screenshot({
        path: info.outputPath('commands-' + theme + '.png'),
        animations: 'disabled',
        scale: 'css',
        mask: [dialog.getByText(repo, { exact: true })],
        maskColor: '#75808b',
      });
    }
    await dialog.getByRole('button', { name: '执行命令' }).click();
    await expect(messages).toContainText('/plugincheck ' + args, { timeout: 30000 });
    await expect(messages).toContainText('批次 42 的工单已核对。', { timeout: 30000 });
    expect(readFileSync(trace, 'utf8').trim()).toBe(JSON.stringify(['plugincheck', args]));
    expect(received[start]?.split('WEEKLY_ORDER_CHANGES')).toHaveLength(2);
    expect(received[start]?.split('检查发布批次 ' + args)).toHaveLength(2);
    expect(received.at(-1)).toContain('RESULT_A');
    expect(received.at(-1)).toContain('WEEKLY_42');
    expect(received[start]?.split('RELEASE_CHECK_GUIDE')).toHaveLength(2);
    await expect(messages).toContainText('project-guide · 来自 OpenCode');
    expect((await read('/skills')).items).toEqual([]);
    expect(actual.at(-1)).toEqual(expect.arrayContaining(['hostecho', 'dynamic_read']));
    expect(probe.mcp.calls.map((c) => c.name)).toEqual(['read']);
    for (const row of [plugin, service]) {
      await row.getByRole('button', { name: '在此对话停用' }).click();
      await expect(row.getByRole('button', { name: '在此对话启用' })).toBeEnabled();
    }
    await send('核对停用后的工具', '已核对工具范围。');
    expect(actual.at(-1)).not.toContain('dynamic_read');
    expect(actual.at(-1)).not.toContain('hostecho');
    expect(probe.errors).toEqual([]);
    await addFromMenu(page, '添加 Skill');
    await fromHost.locator('..').getByRole('button', { name: '保存到我的 Skill' }).click();
    const editor = page.getByRole('dialog', { name: '保存到我的 Skill' });
    await expect(editor).toContainText('checklist.md');
    await editor.getByRole('button', { name: '保存 Skill', exact: true }).click();
    await expect(editor).toBeHidden();
    await expect(input).toBeFocused();
    expect((await read('/skills')).items).toMatchObject([{ name: 'project-guide', version: 1 }]);
    for (const theme of [ThemeId.Default, ThemeId.Codex]) {
      await patch('/settings', { 'ui.theme': theme });
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      await input.fill('/project-guide');
      const menu = page.getByRole('listbox');
      const mine = menu.getByRole('option', { name: /project-guide.*我的版本 v1/ });
      await expect(mine).toBeVisible();
      const projectGuide = menu.getByRole('option', { name: /project-guide.*项目配置/ });
      await expect(projectGuide).toBeVisible();
      await input.press('ArrowDown');
      await expect(projectGuide).toHaveAttribute('aria-selected', 'true');
      await menu
        .locator('..')
        .screenshot({ path: info.outputPath('skills-' + theme + '.png'), animations: 'disabled', scale: 'css' });
      await input.press('Escape');
      await input.fill('');
    }
    await addFromMenu(page, '添加 Skill');
    await picker.getByRole('option', { name: /project-guide.*我的版本 v1/ }).click();
    await addFromMenu(page, '添加 Skill');
    await fromHost.click();
    await expect(page.getByRole('button', { name: /移除 project-guide/ })).toHaveCount(1);
    await expect(page.getByRole('button', { name: '移除 project-guide · 来自 OpenCode' })).toBeVisible();
  } finally {
    await session?.app.close();
    await probe.close();
    model.server.close();
  }
});
