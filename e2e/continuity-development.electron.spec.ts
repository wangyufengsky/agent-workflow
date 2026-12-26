import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AssistantToolName,
  AssistantTurnStatus,
  assistantHistoryPageSchema,
  attachmentSchema,
  listAssistantAttachmentsOp,
  listDelegationsOp,
  MCP_ASSISTANT_TOOL_PREFIX,
  ThemeId,
  TranscriptEntryKind,
  workbenchTodoSchema,
} from '@aw/shared';
import { expect, type Page, test } from '@playwright/test';
import { desktop, projects } from './collaboration-desktop.ts';
import { collaborationModel, implementation, type respond, setting } from './collaboration-model.ts';
import { holdReply } from './collaboration-samples.ts';
import { git } from './helpers.ts';

const draft = '清算批次 B42，等财务复核再发。';
const first = '请核对这条待办和退款清单。';
const revised = '渠道 A17 已通过验收，只在隔离目录试改。';
const answer = '验收已通过，退款清单中有 3 笔部分退款。';
const second = '把这份变更说明交给可写子会话，使用独立工作区。';
const goal = '试开部分退款开关';
const result = '已在独立工作区开启部分退款。';
const updated = implementation.replace('false', 'true');
const spawn = MCP_ASSISTANT_TOOL_PREFIX + AssistantToolName.SessionSpawn;
const chats = '/assistant/conversations';
type Session = Awaited<ReturnType<typeof desktop>>;

// 只根据真实 OpenCode 收到的本轮资料行动。转交给子会话的附件 ID 也必须来自本轮输入。
function development(ids: { todo: string; first: string; second: string }): typeof respond {
  return ({ messages, tools = [] }) => {
    const last = messages.at(-1);
    const text = JSON.stringify(last?.content ?? '').replaceAll('\\"', '"');
    const attachment = /<attachment attachment_id="([^"]+)"/.exec(text)?.[1];
    if (last?.role === 'user') {
      if (
        text.includes(first) &&
        text.includes(ids.todo) &&
        text.includes(revised) &&
        attachment === ids.first &&
        text.includes('部分退款 3 笔')
      )
        return answer;
      if (
        text.includes(second) &&
        attachment === ids.second &&
        text.includes('A17 试开') &&
        tools.some((tool) => tool.function.name === spawn)
      )
        return {
          name: spawn,
          args: {
            goal,
            role: 'build',
            isolated: true,
            attachmentIds: [attachment],
            expectedOutput: '说明改了哪个开关',
          },
        };
      if (text.includes(goal) && attachment === ids.second && text.includes('A17 试开'))
        return { name: 'read', args: { filePath: setting } };
    }
    if (last?.role === 'tool' && text.includes(implementation))
      return { name: 'edit', args: { filePath: setting, oldString: implementation, newString: updated } };
    if (last?.role === 'tool' && text.includes('Edit applied')) return result;
    return '已收到协作消息。';
  };
}

async function attach(page: Page, name: string, content: string) {
  const uploaded = page.waitForResponse((r) => r.url().endsWith('/attachments') && r.request().method() === 'POST');
  await page.locator('input[type=file]').setInputFiles({ name, mimeType: 'text/plain', buffer: Buffer.from(content) });
  const file = attachmentSchema.parse(await (await uploaded).json());
  expect(file.name).toBe(name);
  await expect(page.getByRole('button', { name: `移除 ${name}`, exact: true })).toBeVisible();
  return { id: file.id, name: file.name };
}

async function sent({ read }: Session, id: string) {
  const history = assistantHistoryPageSchema.parse(await read(`${chats}/${id}/history`));
  return history.entries.filter((entry) => entry.kind === TranscriptEntryKind.UserMessage).map((entry) => entry.data);
}

test('59 · 会话与开发，转交后连续发送，在子目录核对改动并回到原项目草稿', async ({ request }, info) => {
  test.setTimeout(180000);
  const root = mkdtempSync(join(tmpdir(), 'aw-continuity-development-'));
  const fixture = projects();
  const ids = { todo: '', first: '', second: '' };
  const model = collaborationModel({ projectId: '', workflowId: '' }, development(ids));
  await new Promise<void>((resolve) => model.server.listen(0, '127.0.0.1', resolve));
  const address = model.server.address();
  if (!address || typeof address === 'string') throw new Error('Expected TCP address');
  let session: Session | undefined;
  try {
    const current = await desktop(root, join(root, 'profile'), `http://127.0.0.1:${address.port}`, request);
    session = current;
    const { page, patch, post, read, origin } = current;
    page.setDefaultTimeout(30000);
    const { a, b, projectId } = await current.prepare(fixture.repo, fixture.other);
    await patch('/settings', { 'ai.defaultModel': 'local/chat', 'ui.theme': ThemeId.Codex });
    const todo = workbenchTodoSchema.parse(
      await (
        await post('/workbench/todos/upsert', {
          projectId,
          title: '核对部分退款',
          note: '等待验收',
          linkedConversationId: a,
        })
      ).json(),
    );
    ids.todo = todo.id;
    const shot = (name: string) =>
      page.screenshot({ path: info.outputPath(`${name}.png`), animations: 'disabled', scale: 'css' });
    const rail = page.getByRole('complementary', { name: '项目与会话' });
    const home = page.getByLabel('告诉助手，或开始任务', { exact: true });
    const input = page.getByLabel('发给助手的消息', { exact: true });
    const messages = page.getByTestId('assistant-messages');
    await page.goto(`${origin}/?conversation=${b}`);
    await home.fill(draft);
    const saved = await attach(page, '清算复核.txt', 'B42 暂不发送');
    await page.getByRole('link', { name: /^今日工作台/ }).click();
    await page.getByRole('button', { name: '待办操作' }).press('Enter');
    await page.getByRole('menuitem', { name: '交给主 Agent' }).click();
    await expect(page.getByTestId('assistant-recipient')).toContainText('退款改造');
    await expect(page.getByRole('button', { name: /移除引用.*核对部分退款/ })).toBeVisible();
    await input.fill(first);
    const one = await attach(page, '退款清单.txt', '部分退款 3 笔');
    ids.first = one.id;
    await shot('handoff-a');
    await post('/workbench/todos/upsert', { id: todo.id, note: revised });

    // 回复先到，第一条 HTTP 回执晚于第二次编辑。两次真实收件由服务端历史分别核对。
    const held = await holdReply(page, `${origin}/api/v1${chats}/${a}/messages`);
    let two: typeof one;
    try {
      await input.press('Enter');
      await held.received;
      await expect(messages).toContainText(answer, { timeout: 30000 });
      await input.fill(second);
      two = await attach(page, '变更说明.txt', 'A17 试开，请勿合回主目录。');
      ids.second = two.id;
    } finally {
      held.release();
    }
    await expect(page.getByRole('button', { name: '移除 退款清单.txt' })).toHaveCount(0);
    await expect(input).toHaveValue(second);
    await expect(page.getByRole('button', { name: '移除 变更说明.txt' })).toBeVisible();
    await expect(page.getByRole('button', { name: '发送', exact: true })).toBeEnabled();
    await input.press('Enter');
    const approval = messages.getByTestId('confirmation-card');
    await expect(approval).toContainText(goal, { timeout: 30000 });
    await expect(approval).toContainText('在独立工作区写入');
    const received = await sent(current, a);
    expect(received).toEqual([
      { text: first, workRefs: [{ kind: 'todo', id: todo.id }], attachments: [one] },
      { text: second, attachments: [two] },
    ]);
    await shot('messages-a');
    await approval.getByRole('button', { name: '确认', exact: true }).click();
    await expect(messages.getByRole('button', { name: goal, exact: true })).toBeVisible({ timeout: 30000 });
    await input.press('Escape');
    await rail.getByText('退款改造', { exact: true }).click();
    const stream = page.getByTestId('home-messages');
    await stream.getByRole('button', { name: goal, exact: true }).click();
    const permission = stream.getByLabel('助手请求权限');
    await expect(permission).toContainText(setting, { timeout: 30000 });
    await permission.getByRole('button', { name: '允许一次', exact: true }).click();
    await expect(stream).toContainText(result, { timeout: 30000 });
    const jobs = async () => listDelegationsOp.output.parse(await read(`${chats}/${a}/delegations`)).items;
    await expect.poll(async () => (await jobs())[0]?.outcome).toBe(AssistantTurnStatus.Completed);
    const delegated = await jobs();
    expect(delegated).toHaveLength(1);
    const [child] = delegated;
    if (!child?.workspaceId) throw new Error('Missing delegated workspace');
    expect(child).toMatchObject({ goal, isolated: true, targetProjectId: projectId });
    // session_spawn 通过会话消息交接，在子会话的附件清单中核对实际归属。
    const files = listAssistantAttachmentsOp.output.parse(await read(`${chats}/${child.childId}/attachments`)).items;
    expect(files.map(({ id, name }) => ({ id, name }))).toEqual([two]);
    const file = git(child.directory, 'diff', '--name-only', 'HEAD');
    expect(file).toBe(setting);
    const before = readFileSync(join(fixture.repo, setting), 'utf8');
    const after = readFileSync(join(child.directory, setting), 'utf8').trim();
    expect(before).toBe(implementation);
    expect(after).toBe(updated);
    expect(git(fixture.repo, 'status', '--porcelain')).toBe('');

    await page.getByRole('link', { name: '返回主会话' }).click();
    await patch('/settings', { 'ui.theme': ThemeId.Dracula });
    await expect(page.locator('html')).toHaveAttribute('data-theme', ThemeId.Dracula);
    await page.getByRole('button', { name: '项目信息与操作 · 退款服务' }).click();
    await page.getByRole('button', { name: '退款服务 · 会话与工作区' }).click();
    const workspace = page.getByRole('dialog').getByRole('region').filter({ hasText: child.directory });
    await workspace.getByRole('link', { name: '1 个变更' }).press('Enter');
    await expect(page).toHaveURL(
      (url) => url.searchParams.get('conversation') === child.childId && url.searchParams.get('original') === 'true',
    );
    const panel = page.getByRole('complementary', { name: '更改', exact: true });
    await expect(panel).toContainText(setting);
    await expect(panel).toContainText('独立工作区');
    await expect(panel).toContainText(implementation);
    await expect(panel).toContainText(updated);
    await shot('isolated-diff');
    await rail.getByText('清算讨论', { exact: true }).click();
    await expect(page).toHaveURL((url) => url.searchParams.get('conversation') === b);
    await expect(home).toHaveValue(draft);
    await expect(page.getByRole('button', { name: '移除 清算复核.txt' })).toBeVisible();
    expect(await sent(current, b)).toEqual([]);
    await shot('restored-b');
    const preview = page.waitForResponse((r) => r.url().endsWith(`/attachments/${saved.id}/content`));
    await page.getByRole('button', { name: '查看 清算复核.txt' }).click();
    expect((await preview).ok()).toBe(true);
    await expect(page.getByRole('dialog', { name: saved.name })).toContainText('B42 暂不发送');
    await shot('draft-attachment-b');
    writeFileSync(
      info.outputPath('journey.json'),
      JSON.stringify(
        {
          recipient: a,
          received,
          child: child.childId,
          childFiles: files.map((file) => file.id),
          workspace: child.workspaceId,
          file,
          before,
          after,
          draftConversation: b,
          draftFile: saved,
          tools: model.calls,
        },
        null,
        2,
      ),
    );
  } finally {
    await session?.app.close();
    model.server.close();
  }
});
