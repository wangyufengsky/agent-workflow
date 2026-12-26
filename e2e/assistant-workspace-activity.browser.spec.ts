import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  createAssistantTerminalOp,
  delegateConversationOp,
  listAssistantTerminalsOp,
  listConversationsOp,
  ThemeId,
} from '@aw/shared';
import { type APIRequestContext, expect, type Page } from '@playwright/test';
import { test } from './assistant-fixtures.ts';
import { holdReply } from './collaboration-samples.ts';
import { buildWorkspace } from './development-samples.ts';
import { API_BASE, AUTH } from './env.ts';
import { createProject, git, MIN_WINDOW, patchSettings } from './helpers.ts';

test('从项目定位目录占用、取消等待并从项目下释放空闲独立工作区', async ({ page, request }) => {
  await patchSettings(request, { 'ui.theme': 'codex' });
  const project = await createProject(request, null);
  const owned: string[] = [];
  async function open(kind: 'direct' | 'isolated') {
    const response = await request.post(`${API_BASE}/assistant/development/conversations`, {
      headers: AUTH,
      data: { projectId: project.id, kind, agentId: 'build' },
    });
    expect(response.status()).toBe(201);
    const c: { id: string; workspace: { directory: string } } = await response.json();
    owned.push(c.id);
    return c;
  }
  async function send(id: string, text: string) {
    const response = await request.post(`${API_BASE}/assistant/conversations/${id}/messages`, {
      headers: AUTH,
      data: { text, context: { page: 'home', params: {} } },
    });
    expect(response.ok()).toBe(true);
  }
  try {
    const first = await open('direct');
    const second = await open('direct');
    const isolated = await open('isolated');
    await writeFile(join(project.repoPath, 'note.txt'), '本地编辑');
    const enqueue = await request.post(`${API_BASE}/dev/fake-opencode/scripts`, {
      headers: AUTH,
      data: {
        match: { agent: 'aw-development-build', directory: project.repoPath },
        steps: [{ type: 'text', text: '已收到' }, { type: 'hang' }],
      },
    });
    expect(enqueue.ok()).toBe(true);
    await send(first.id, '正在生成代码');
    await send(second.id, '排队补充测试');
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/');
    const overview = async () => {
      await page.getByRole('button', { name: '项目信息与操作 · ' + project.name, exact: true }).click();
      await page.getByRole('button', { name: project.name + ' · 会话与工作区', exact: true }).click();
    };
    await overview();
    const dialog = page.getByRole('dialog');
    const writer = dialog.getByRole('region', { name: '正在生成代码' });
    const queued = dialog.getByRole('region', { name: '排队补充测试' });
    await expect(writer).toContainText('写入占用');
    await expect(writer).toContainText('1 个变更');
    await expect(writer).toContainText(project.repoPath);
    await expect(queued).toContainText('等待写入');
    await expect(queued.getByRole('button', { name: '新建独立工作区' })).toBeVisible();
    await page.screenshot({ path: test.info().outputPath('workspace-activity-light.png'), animations: 'disabled' });
    await queued.getByRole('button', { name: '取消等待' }).click();
    await expect(queued).toContainText('空闲');
    await expect(writer).toContainText('写入占用');
    await writer.getByRole('button', { name: '停止运行' }).click();
    await expect(writer).toContainText('空闲');
    await writer.getByRole('link', { name: '正在生成代码' }).click();
    await expect(page).toHaveURL(new RegExp(first.id));
    await overview();
    await expect(dialog).toContainText(isolated.workspace.directory);
    await dialog.getByRole('button', { name: '检查与释放' }).click();
    await dialog.getByRole('button', { name: '释放工作区' }).click();
    await dialog.getByRole('button', { name: '确认释放' }).click();
    await expect(dialog).not.toContainText(isolated.workspace.directory);
    expect(existsSync(isolated.workspace.directory)).toBe(false);
    expect(existsSync(join(project.repoPath, 'note.txt'))).toBe(true);
  } finally {
    for (const id of owned) await request.delete(`${API_BASE}/assistant/conversations/${id}`, { headers: AUTH });
  }
});

const chats = `${API_BASE}/assistant/conversations`;
const overview = async (page: Page, name: string) => {
  await page.getByRole('button', { name: `项目信息与操作 · ${name}`, exact: true }).click();
  await page.getByRole('button', { name: `${name} · 会话与工作区`, exact: true }).click();
  return page.getByRole('dialog');
};

async function delegate(request: APIRequestContext, own: (id: string) => void, id: string, goal: string) {
  const response = await request.post(`${chats}/${id}/delegations`, {
    headers: AUTH,
    data: {
      requestId: randomUUID(),
      goal,
      expected: '检查无误后说明改动',
      agentId: 'build',
      isolated: true,
      allowWrite: true,
    },
  });
  await expect(response).toBeOK();
  const job = delegateConversationOp.output.parse(await response.json());
  own(job.childId);
  await expect
    .poll(async () => {
      const c = await request.get(`${chats}/${job.childId}`, { headers: AUTH });
      return (await c.json()).busy;
    })
    .toBe(false);
  return job;
}

for (const entry of ['工作区对话框', '工作区活动']) {
  test(`10 · ${entry}直达隔离子工作区变更和已有终端，旧委派地址仍显示过程`, async ({
    page,
    request,
    ownConversation,
  }, info) => {
    const project = await createProject(request, null);
    const parent = await buildWorkspace(request, ownConversation, project.id, 'direct');
    const child = await delegate(request, ownConversation, parent.id, '核对退款合计');
    const marker = 'ONLY_CHILD_K09';
    const file = 'refund-validation.txt';
    await writeFile(join(child.directory, file), `${marker}\n`);
    expect(git(project.repoPath, 'status', '--porcelain')).toBe('');
    expect(git(child.directory, 'status', '--porcelain')).toBe(`?? ${file}`);
    const terminals = `${chats}/${child.childId}/terminals`;
    const created = await request.post(terminals, { headers: AUTH, data: {} });
    await expect(created).toBeOK();
    const terminal = createAssistantTerminalOp.output.parse(await created.json());
    expect(terminal).toMatchObject({
      cwd: child.directory,
      conversationId: child.childId,
      workspaceId: child.workspaceId,
      running: true,
    });
    const dialog = entry === '工作区对话框';
    const theme = dialog ? ThemeId.Codex : ThemeId.Dracula;
    const path = `/?conversation=${parent.id}`;
    const owner = (url: URL) =>
      url.searchParams.get('conversation') === child.childId && url.searchParams.get('original') === 'true';
    const menu = async () => {
      await page.setViewportSize({ width: 1440, height: 900 });
      if (dialog) {
        await page.getByRole('button', { name: /^当前工作环境/ }).click();
        await page.getByRole('button', { name: '调整工作区' }).click();
        return page.getByRole('dialog').locator('section').filter({ hasText: child.directory });
      }
      return (await overview(page, project.name)).getByRole('region').filter({ hasText: child.directory });
    };
    try {
      await patchSettings(request, { 'ui.theme': theme });
      const requests: URL[] = [];
      page.on('request', (r) => {
        if (r.url().includes('/workspace/diff')) requests.push(new URL(r.url()));
      });
      await page.goto(path);
      const workspace = await menu();
      const changes = workspace.getByRole('link', { name: dialog ? '查看变更' : '1 个变更' });
      await expect(changes).toBeVisible();
      await changes.focus();
      await expect(changes).toBeFocused();
      await expect(page.getByRole('dialog')).toHaveCSS('opacity', '1');
      await page.screenshot({ path: info.outputPath(`owners-${theme}.png`), animations: 'disabled' });
      await page.keyboard.press('Enter');
      await expect(page).toHaveURL(owner);
      await page.setViewportSize(MIN_WINDOW);
      const panel = page.getByRole('complementary', { name: '更改', exact: true });
      await expect(panel).toContainText(file);
      await expect(panel).toContainText('独立工作区');
      await expect(panel).toContainText(marker);
      expect(
        requests.some(
          (url) =>
            url.pathname.endsWith(`/assistant/conversations/${child.childId}/workspace/diff`) &&
            url.searchParams.get('workspaceId') === child.workspaceId &&
            url.searchParams.get('path') === file,
        ),
      ).toBe(true);
      await page.screenshot({ path: info.outputPath(`child-diff-${theme}.png`), animations: 'disabled' });
      await panel.getByRole('button', { name: '本轮可归因的修改' }).click();
      await expect(panel).not.toContainText(marker);
      await expect(panel).toContainText('独立工作区');
      await page.goBack();
      await expect(page).toHaveURL((url) => url.searchParams.get('conversation') === parent.id);
      await (await menu()).getByRole('link', { name: dialog ? '查看变更' : '1 个变更' }).click();
      await expect(page).toHaveURL(owner);
      await expect(panel).toContainText(marker);
      await page.goBack();
      await (await menu()).getByRole('link', { name: '1 个终端' }).press('Enter');
      await expect(page).toHaveURL(owner);
      const shell = page.getByRole('region', { name: '终端', exact: true });
      await expect(shell.getByText(child.directory, { exact: true })).toBeVisible();
      await expect(shell.locator('.xterm-screen')).toBeVisible();
      await page.setViewportSize(MIN_WINDOW);
      await page.screenshot({ path: info.outputPath(`child-terminal-${theme}.png`), animations: 'disabled' });
      const list = await request.get(terminals, { headers: AUTH });
      expect(listAssistantTerminalsOp.output.parse(await list.json()).items).toEqual([terminal]);
      await page.goto(`/?conversation=${child.childId}`);
      await expect(page).toHaveURL(
        (url) =>
          url.searchParams.get('conversation') === parent.id && url.searchParams.get('delegation') === child.childId,
      );
      const process = page.getByRole('complementary', { name: '子智能体' });
      await process.getByRole('link', { name: '查看子对话与工具记录' }).click();
      await expect(page).toHaveURL(owner);
      expect(await readFile(join(child.directory, file), 'utf8')).toBe(`${marker}\n`);
      expect(existsSync(join(project.repoPath, file))).toBe(false);
    } finally {
      await request.delete(`${terminals}/${terminal.id}`, { headers: AUTH });
    }
  });
}

test('10 · 多个持有者都能在工作区选择各自变更，嵌套委派只回直属上级', async ({ page, request, ownConversation }) => {
  const project = await createProject(request, null);
  const top = await buildWorkspace(request, ownConversation, project.id, 'direct');
  const parent = await delegate(request, ownConversation, top.id, '检查清算流程');
  const leaf = await delegate(request, ownConversation, parent.childId, '核对清算规则');
  if (!leaf.workspaceId) throw new Error('Missing delegated workspace');
  const other = await buildWorkspace(request, ownConversation, project.id, 'isolated', leaf.workspaceId);
  await expect(
    await request.patch(`${chats}/${other.id}`, {
      headers: AUTH,
      data: { archived: true, title: '已归档的另一持有者' },
    }),
  ).toBeOK();
  const all = await request.get(chats, { headers: AUTH });
  await expect(all).toBeOK();
  const owners = listConversationsOp.output
    .parse(await all.json())
    .items.filter((c) => c.workspace?.id === leaf.workspaceId);
  expect(owners).toHaveLength(2);
  expect(owners).toContainEqual(expect.objectContaining({ id: other.id, archived: true }));
  expect(owners).toContainEqual(expect.objectContaining({ id: leaf.childId, delegationParentId: parent.childId }));
  await writeFile(join(leaf.directory, 'shared-ledger.md'), '同一工作区的清算规则');
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/?conversation=${leaf.childId}`);
  await expect(page).toHaveURL(
    (url) =>
      url.searchParams.get('conversation') === parent.childId && url.searchParams.get('delegation') === leaf.childId,
  );
  await expect(page.getByRole('complementary', { name: '子智能体' })).toContainText('核对清算规则');
  await page.getByRole('button', { name: `在 ${project.name} 新建开发对话` }).click();
  const workspace = page.getByRole('dialog').locator('section').filter({ hasText: leaf.directory });
  const changes = workspace.getByRole('link', { name: /查看变更/ });
  await expect(changes).toHaveCount(2);
  const original = changes.and(workspace.locator(`a[href*="${leaf.childId}"]`));
  await expect(original).toHaveAttribute('href', `/?conversation=${leaf.childId}&original=true`);
  await expect(changes.and(workspace.locator(`a[href*="${other.id}"]`))).toHaveAttribute(
    'href',
    `/?conversation=${other.id}`,
  );
  await original.click();
  await expect(page.getByRole('complementary', { name: '更改', exact: true })).toContainText('同一工作区的清算规则');
});

async function startTerminal(request: APIRequestContext, endpoint: string) {
  const response = await request.post(endpoint, { headers: AUTH, data: {} });
  await expect(response).toBeOK();
  return createAssistantTerminalOp.output.parse(await response.json());
}

test('10 · 两个终端可选原进程，退出后目录直达唯一运行项，历史终端仍可回看', async ({
  page,
  request,
  ownConversation,
}) => {
  const project = await createProject(request, null);
  const c = await buildWorkspace(request, ownConversation, project.id, 'isolated');
  const endpoint = `${chats}/${c.id}/terminals`;
  const first = await startTerminal(request, endpoint);
  const second = await startTerminal(request, endpoint);
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/?conversation=${c.id}`);
    await (await overview(page, project.name)).getByRole('link', { name: '2 个终端' }).click();
    const shell = page.getByRole('region', { name: '终端', exact: true });
    await expect(shell.getByRole('button', { name: first.title })).toBeVisible();
    await expect(shell.locator('.xterm-screen')).toHaveCount(0);
    await shell.getByRole('button', { name: second.title }).press('Enter');
    await expect(page.getByRole('tab', { selected: true, name: second.title })).toBeVisible();
    await expect(shell.getByText(second.cwd, { exact: true })).toBeVisible();
    const list = await request.get(endpoint, { headers: AUTH });
    expect(listAssistantTerminalsOp.output.parse(await list.json()).items).toEqual([first, second]);
    await expect(shell.locator('.xterm-screen')).toBeVisible();
    await shell.getByRole('button', { name: '退出', exact: true }).click();
    await expect(shell.getByText('已结束 · 退出码 0')).toBeVisible();
    const latest = await request.get(endpoint, { headers: AUTH });
    expect(listAssistantTerminalsOp.output.parse(await latest.json()).items).toEqual([
      first,
      { ...second, running: false, exitCode: 0 },
    ]);
    await (await overview(page, project.name)).getByRole('link', { name: '1 个终端' }).press('Enter');
    await expect(page.getByRole('tab', { selected: true, name: first.title })).toBeVisible();
    await expect(shell.getByText('运行中', { exact: true })).toBeVisible();
    await page.getByRole('tab', { name: second.title }).click();
    await expect(shell.getByText('已结束 · 退出码 0')).toBeVisible();
    await shell.getByRole('button', { name: '收起终端' }).click();
    await page.keyboard.press('ControlOrMeta+k');
    const command = page.getByRole('dialog', { name: '命令面板' }).getByRole('combobox');
    await command.fill('终端');
    await command.press('Enter');
    await expect(shell.getByText('已结束 · 退出码 0')).toBeVisible();
  } finally {
    for (const t of [first, second]) await request.delete(`${endpoint}/${t.id}`, { headers: AUTH });
  }
});

for (const pending of [false, true]) {
  const label = pending ? '目录列表未返回时改开新标签' : '从新标签进入';
  test(`10 · ${label}保留终端选择，目录直达同一进程，关闭视图后仍可自行选择`, async ({
    page,
    request,
    ownConversation,
  }, info) => {
    const project = await createProject(request, null);
    const c = await buildWorkspace(request, ownConversation, project.id, 'direct');
    const endpoint = `${chats}/${c.id}/terminals`;
    const terminal = await startTerminal(request, endpoint);
    const theme = pending ? ThemeId.Dracula : ThemeId.Codex;
    const directory = async (count = 1) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await (await overview(page, project.name)).getByRole('link', { name: `${count} 个终端` }).press('Enter');
    };
    const shell = page.getByRole('region', { name: '终端', exact: true });
    const choose = shell.getByRole('button', { name: terminal.title, exact: true });
    const active = page.getByRole('tab', { name: terminal.title, exact: true, selected: true });
    const expectChoices = async () => {
      await expect(choose).toBeVisible();
      await expect(shell.getByRole('button', { name: '新建终端' })).toBeVisible();
      await expect(shell.locator('.xterm-screen')).toHaveCount(0);
    };
    const open = async () => {
      await page.getByRole('button', { name: '新标签页', exact: true }).click();
      await page
        .getByRole('complementary', { name: '新标签页' })
        .getByRole('button', { name: '终端', exact: true })
        .click();
    };
    try {
      await patchSettings(request, { 'ui.theme': theme });
      await page.goto(`/?conversation=${c.id}`);
      const held = pending ? await holdReply(page, endpoint) : undefined;
      try {
        if (held) {
          await directory();
          await held.received;
        }
        await open();
      } finally {
        held?.release();
      }
      await expectChoices();
      await page.setViewportSize(MIN_WINDOW);
      await shell.getByRole('button', { name: '新建终端' }).press('Shift+Tab');
      await expect(choose).toBeFocused();
      await page.screenshot({ path: info.outputPath(`terminal-choices-${theme}.png`), animations: 'disabled' });
      if (!pending) {
        // 选择器仍开着，另一个窗口在同一会话启动了第二个进程。
        const other = await startTerminal(request, endpoint);
        try {
          await directory(2);
          await expect(shell.getByRole('button', { name: other.title, exact: true })).toBeVisible();
          await expect(choose).toBeVisible();
          await expect(shell.locator('.xterm-screen')).toHaveCount(0);
        } finally {
          await request.delete(`${endpoint}/${other.id}`, { headers: AUTH });
        }
      }
      await directory();
      await expect(active).toBeVisible();
      await expect(shell.locator('.xterm-screen')).toBeVisible();
      await page.getByRole('button', { name: `关闭标签 ${terminal.title}` }).click();
      await open();
      await expectChoices();
      await choose.press('Enter');
      await expect(active).toBeVisible();
      await expect(shell.locator('.xterm-screen')).toBeVisible();
      const list = await request.get(endpoint, { headers: AUTH });
      expect(listAssistantTerminalsOp.output.parse(await list.json()).items).toEqual([terminal]);
    } finally {
      await request.delete(`${endpoint}/${terminal.id}`, { headers: AUTH });
    }
  });
}
