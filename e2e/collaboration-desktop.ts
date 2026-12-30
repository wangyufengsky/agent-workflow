import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  collaborationSourceOp,
  getDeckOp,
  getKnowledgeOp,
  listCollaborationsOp,
  listPersonalBrowserOp,
} from '@aw/shared';
import { type APIRequestContext, _electron as electron, expect } from '@playwright/test';
import { implementation, inspect, policy, policyText, reply, setting } from './collaboration-model.ts';
import { amended, expectDraft, file, initial, summary, updated } from './collaboration-samples.ts';
import { createRepo, git } from './helpers.ts';

export function projects() {
  const repo = createRepo();
  const other = createRepo();
  const privateNote = '用户原有的手写说明';
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ scripts: { test: 'node test.cjs' } }));
  writeFileSync(join(repo, file), initial);
  writeFileSync(join(repo, setting), implementation);
  writeFileSync(join(repo, policy), policyText);
  writeFileSync(join(repo, 'test.cjs'), `require('node:assert/strict').equal(require('./${file}'),true);`);
  writeFileSync(join(repo, 'notes.txt'), privateNote);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'fixture');
  writeFileSync(join(other, 'notes.txt'), privateNote);
  const dirty = git(other, 'status', '--porcelain');
  return {
    repo,
    other,
    verify() {
      for (const dir of [repo, other]) expect(readFileSync(join(dir, 'notes.txt'), 'utf8')).toBe(privateNote);
      expect(git(other, 'status', '--porcelain')).toBe(dirty);
      expect(git(repo, 'show', `main:${file}`)).toBe(updated);
      expect(git(repo, 'diff', '--name-only', 'HEAD^', 'HEAD')).toBe(file);
      expect(git(repo, 'status', '--porcelain')).toBe('');
      return git(repo, 'rev-parse', 'HEAD');
    },
  };
}

export async function desktop(
  root: string,
  profile: string,
  site: string,
  request: APIRequestContext,
  live: boolean | { model: string; home?: string } = false,
) {
  const config = join(root, 'opencode.json');
  writeFileSync(
    config,
    JSON.stringify(
      typeof live === 'object'
        ? {
            model: live.model,
            small_model: live.model,
            enabled_providers: ['opencode'],
            provider: { opencode: { whitelist: [live.model.split('/')[1]] } },
          }
        : {
            model: 'local/chat',
            small_model: 'local/chat',
            provider: {
              local: {
                npm: '@ai-sdk/openai-compatible',
                name: 'Local',
                options: { apiKey: 'unused', baseURL: `${site}/v1` },
                models: { chat: { name: '本地演练', tool_call: true } },
              },
            },
          },
    ),
  );
  const executablePath = process.env.AW_E2E_EXECUTABLE;
  const app = await electron.launch({
    ...(executablePath ? { executablePath } : {}),
    args: [...(executablePath ? [] : ['apps/desktop']), `--user-data-dir=${profile}`],
    env: {
      ...process.env,
      OPENCODE_CONFIG: config,
      ...(typeof live === 'object' && live.home ? { HOME: live.home, USERPROFILE: live.home } : {}),
      // 实模沿用 J10 的本机 OpenCode 登录。受控旅程连同模型目录和数据库都隔离。
      ...(live ? {} : { OPENCODE_DB: join(root, 'oc.db'), XDG_DATA_HOME: join(root, 'xdg') }),
    },
  });
  try {
    const page = await app.firstWindow();
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(1440, 900));
    await page.waitForURL(/^http:/);
    const token = await page.evaluate(() => window.aw?.apiToken);
    const origin = new URL(page.url()).origin;
    const api = `${origin}/api/v1`;
    const headers = { Authorization: `Bearer ${token}` };
    const fetchFile = async (path: string) => {
      const response = await request.get(api + path, { headers });
      await expect(response).toBeOK();
      return response;
    };
    const read = async (path: string) => (await fetchFile(path)).json();
    const post = async (path: string, data: Record<string, unknown>) => {
      const response = await request.post(api + path, { headers, data });
      await expect(response).toBeOK();
      return response;
    };
    const create = async (path: string, data: Record<string, unknown>): Promise<string> => {
      const response = await post(path, data);
      return (await response.json()).id;
    };
    const patch = async (path: string, data: Record<string, unknown>) => {
      await expect(await request.patch(api + path, { headers, data })).toBeOK();
    };
    async function prepare(repo: string, other: string) {
      await expect(page.getByTestId('check-可用的模型')).toContainText('已就绪', { timeout: 60000 });
      const projectId = await create('/projects', { repoPath: repo });
      const second = await create('/projects', { repoPath: other });
      await patch(`/projects/${projectId}`, { name: '退款服务', checkCommand: 'node test.cjs' });
      await patch(`/projects/${second}`, { name: '清算服务' });
      await patch('/settings', {
        'browser.sites': [{ pattern: '127.0.0.1', access: 'interact' }],
        'ai.askOnUncertainty': true,
      });
      const { items }: { items: { key: string; id: string }[] } = await read('/workflows');
      const flow = items.find((w) => w.key === 'bugfix');
      if (!flow) throw new Error('Missing bugfix workflow');
      // 编号由服务端分配。独立任务不能混入“退款改造”的五项工作。
      for (let n = 1; n < 17; n++)
        await post('/tasks', {
          projectId: second,
          workflowId: flow.id,
          requirement: `清算历史样本 ${n}`,
          start: false,
        });
      const b = await create('/assistant/conversations', { projectId: second, title: '清算讨论' });
      const a = await create('/assistant/development/conversations', { projectId, kind: 'direct', agentId: 'build' });
      await patch(`/assistant/conversations/${a}`, { title: '退款改造' });
      return { a, b, projectId, workflowId: flow.id };
    }
    const items = async (id: string) =>
      listCollaborationsOp.output.parse(await read(`/assistant/collaborations?id=${id}`)).items;
    const source = async (kind: string, id: string) =>
      collaborationSourceOp.output.parse(await read(`/assistant/collaborations/source?kind=${kind}&id=${id}`)).source;
    const material = async (knowledgeId: string, deckId: string) => {
      const { turns } = getKnowledgeOp.output.parse(await read(`/knowledge/conversations/${knowledgeId}`));
      const { slides } = getDeckOp.output.parse(await read(`/decks/${deckId}`));
      expect(turns).toHaveLength(2);
      expect(turns.map((turn) => turn.citations.length)).toEqual([2, 1]);
      expect(slides[1]).toMatchObject({ seq: 2, notes: '先确认范围', content: { title: amended, bullets: [summary] } });
      return { turnIds: turns.map((t) => t.id), page: slides[1]?.seq, slideId: slides[1]?.id };
    };
    const duplicate = async (id: string) => {
      const response = await request.post(`${api}/assistant/confirmations/${id}/confirm`, { headers, data: {} });
      expect(response.status()).toBe(409);
      return response.status();
    };
    const remove = async (id: string) => {
      const removed = await request.delete(`${api}/assistant/conversations/${id}`, { headers });
      expect(removed.status()).toBe(204);
      expect((await request.get(`${api}/assistant/conversations/${id}`, { headers })).status()).toBe(404);
    };
    return { app, page, origin, prepare, items, source, material, duplicate, remove, read, fetchFile, post, patch };
  } catch (error) {
    await app.close();
    throw error;
  }
}

type Session = Awaited<ReturnType<typeof desktop>>;
export async function handoff({ page, app, read, post }: Session, site: string, a: string, deck: string) {
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  await page
    .getByRole('navigation', { name: 'Agent Workflow' })
    .getByRole('button', { name: '浏览器', exact: true })
    .click();
  const address = page.getByRole('textbox', { name: '地址栏' });
  await address.fill(site);
  await address.press('Enter');
  await expect(button('核对退款')).toBeVisible();
  const id = await app.evaluate(
    ({ webContents }, site) => webContents.getAllWebContents().find((t) => t.getURL() === `${site}/`)?.id,
    site,
  );
  if (!id) throw new Error('Missing personal browser page');
  const run = (script: string) =>
    app.evaluate(({ webContents }, { id, script }) => webContents.fromId(id)?.executeJavaScript(script, true), {
      id,
      script,
    });
  const tabsBefore = listPersonalBrowserOp.output.parse(await read('/browser/personal')).tabs;
  const personalTabId = tabsBefore.find((t) => t.url === `${site}/`)?.tabId;
  if (!personalTabId) throw new Error('Missing personal tab id');
  await post(`/browser/personal/tabs/${personalTabId}/access`, {
    change: { action: 'control', conversationId: a, documentId: '1' },
  });
  await expect(button('我来接管')).toBeVisible();
  const grant = async (mode: string) => {
    const { tabs, access } = listPersonalBrowserOp.output.parse(await read('/browser/personal'));
    expect(access).toMatchObject({ conversationId: a, mode, origin: site });
    const tab = tabs.find((t) => t.tabId === access?.tabId);
    expect(tab?.url).toBe(`${site}/`);
    return { id: access?.id, tabId: access?.tabId };
  };
  const original = await grant('control');
  const marker = await run('window.marker');
  expect(marker).toEqual(expect.any(String));
  await button('我来接管').click();
  await expect(button('交回助手')).toBeVisible();
  expect(await grant('manual')).toEqual(original);
  await run('document.querySelector("input").value="浙江"');
  await button('交回助手').click();
  await expect(button('我来接管')).toBeVisible();
  const tab = page.getByRole('tab', { name: deck, exact: true });
  await tab.click();
  const input = page.getByLabel('告诉助手，或开始任务', { exact: true });
  await input.fill(inspect);
  await input.press('ControlOrMeta+Enter');
  await expect(page.getByTestId('home-messages')).toContainText(reply, { timeout: 30000 });
  expect(await run('document.querySelector("input").value')).toBe('上海');
  expect(await run('window.marker')).toBe(marker);
  await expect(tab).toHaveAttribute('aria-selected', 'true');
  expect(await grant('control')).toEqual(original);
  return { webContentsId: id, ...original };
}

export async function restoreSettings(
  { page }: Session,
  title: string,
  ownerDraft: string,
  evidence: Record<string, unknown>,
) {
  const input = page.getByLabel('告诉助手，或开始任务', { exact: true });
  const messages = page.getByTestId('home-messages');
  const first = messages.getByTestId('assistant-user-message').first();
  await input.fill(ownerDraft);
  await first.scrollIntoViewIfNeeded();
  await expect(first).toBeInViewport();
  await expect(messages.getByRole('button', { name: /^回到最新/ })).toBeVisible();
  const offset = () =>
    first.evaluate((e) => {
      const feed = e.closest('[data-testid="home-messages"]');
      if (!feed) throw new Error('Missing message container');
      const top = e.getBoundingClientRect().top;
      const container = feed.getBoundingClientRect().top;
      const body = feed.firstElementChild;
      return {
        message: e.closest<HTMLElement>('[data-message-key]')?.dataset.messageKey,
        top,
        container,
        offset: top - container,
        scroll: body?.scrollTop,
        height: body?.scrollHeight,
        visible: body?.clientHeight,
      };
    });
  const before = await offset();
  evidence.reading = { before };
  await page.getByRole('link', { name: '设置', exact: true }).click();
  await expect(page.getByRole('main').getByRole('heading', { name: '设置', exact: true })).toBeVisible();
  await page.getByRole('navigation').getByRole('button', { name: '后退' }).click();
  await expect(input).toHaveValue(ownerDraft);
  await expect(page.getByRole('tab', { name: title, exact: true })).toHaveAttribute('aria-selected', 'true');
  await expectDraft(page.getByRole('complementary', { name: 'PPT' }));
  await expect
    .poll(async () => {
      const after = await offset();
      evidence.reading = { before, after };
      return Math.abs(after.offset - before.offset);
    })
    .toBeLessThan(2);
  expect((await offset()).message).toBe(before.message);
}
