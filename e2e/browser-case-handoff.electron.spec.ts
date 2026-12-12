import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { AttemptStatus, ServerEventType, serverEventSchema, TaskStatus } from '@aw/shared';
import { _electron as electron, expect, test } from '@playwright/test';
import { createRepo } from './helpers.ts';

test('原生测试页签完成登录后继续，结束时清理测试分区的 Cookie', async ({ request }, info) => {
  const target = createServer((req, res) => {
    if (req.url === '/session' && req.method === 'POST') {
      res.writeHead(303, { location: '/', 'set-cookie': 'caseLogin=ok; Path=/; HttpOnly' }).end();
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(
      req.headers.cookie?.includes('caseLogin=ok') === true
        ? '<h1 id="status">已登录</h1>'
        : '<form method="post" action="/session"><input type="password" name="pw"><button>登录</button></form>',
    );
  });
  await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
  try {
    const address = target.address();
    if (address === null || typeof address === 'string') throw new Error('Expected a local HTTP port');
    const url = `http://127.0.0.1:${address.port}/`;
    const app = await electron.launch({ args: ['e2e/fixtures/user-preview/main.cjs'] });
    try {
      const base = await app.evaluate(() => globalThis.previewHarness.ready);
      const token = await app.evaluate(() => globalThis.previewHarness.token);
      const headers = { Authorization: `Bearer ${token}` };
      const api = `${base}/api/v1`;
      const page = await app.firstWindow();
      const project = await request.post(`${api}/projects`, { headers, data: { repoPath: createRepo() } });
      expect(project.status()).toBe(201);
      const { id: projectId } = await project.json();
      const created = await request.post(`${api}/projects/${projectId}/browser-cases`, {
        headers,
        data: {
          definition: {
            name: '登录后的页面',
            scope: { target: url, writes: [] },
            steps: [
              {
                title: '检查登录结果',
                action: { kind: 'check' },
                expect: { kind: 'text', selector: '#status', value: '已登录' },
              },
            ],
          },
        },
      });
      expect(created.status()).toBe(201);
      const { caseId, revision } = await created.json();
      const run = await request.post(`${api}/projects/${projectId}/browser-cases/${caseId}/run`, {
        headers,
        data: { revision, approved: true },
      });
      expect(run.status()).toBe(201);
      const { id } = await run.json();
      const cdp = await page.context().newCDPSession(page);
      await cdp.send('Network.enable');
      await page.goto(`${base}/tasks/${id}`);
      await expect(page.getByRole('tab', { name: '测试浏览器' })).toHaveAttribute('aria-selected', 'true');
      await expect(page.getByText('等待登录 · 打开测试页面')).toBeVisible();
      const { browserCaseHandoff } = await (await request.get(`${api}/tasks/${id}`, { headers })).json();
      const attemptId = String(browserCaseHandoff.tabId).split(':')[0];
      const partition = `aw-attempt-${attemptId}`;
      await expect(page.getByTestId('browser-test-surface')).toBeVisible();
      const count = () =>
        app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.contentView.children.length);
      await expect.poll(count).toBe(2);
      await page.getByRole('button', { name: '接管测试页签' }).click();
      await expect(page.getByTestId('case-handoff-surface')).toBeVisible();
      await expect.poll(count).toBe(1);
      await page.getByRole('tab', { name: '流程画布', exact: true }).click();
      await expect.poll(count).toBe(0);
      await page.getByRole('button', { name: '打开测试页签' }).click();
      await expect(page.getByTestId('case-handoff-surface')).toBeVisible();
      await expect.poll(count).toBe(1);
      await app.evaluate(async ({ BrowserWindow }) => {
        const view = BrowserWindow.getAllWindows()[0]?.contentView.children[0];
        if (view === undefined || !('webContents' in view)) throw new Error('No native test view');
        const contents = view.webContents;
        await contents.debugger.sendCommand('Runtime.evaluate', {
          expression: `document.querySelector('input[type=password]').value = 'test-fixture'; document.forms[0].requestSubmit()`,
        });
      });
      const cookieNames = () =>
        app.evaluate(
          ({ session }, { partition, url }) =>
            session
              .fromPartition(partition)
              .cookies.get({ url })
              .then((cookies) => cookies.map((cookie) => cookie.name)),
          { partition, url },
        );
      await expect.poll(cookieNames).toContain('caseLogin');
      // 原生视图退场时步骤仍可能在执行。监听该窗口收到的同一尝试与任务事件，再检查结果卡的呈现。
      const finished = Promise.withResolvers<TaskStatus>();
      const start = Date.now();
      const timing: Record<string, number> = {};
      const mark = (key: string) => {
        timing[key] = Date.now() - start;
      };
      cdp.on('Network.eventSourceMessageReceived', ({ eventName: type, data }) => {
        if (type !== ServerEventType.AttemptUpdated && type !== ServerEventType.TaskUpdated) return;
        const event = serverEventSchema.parse({ type, data: JSON.parse(data) });
        if (event.type === ServerEventType.AttemptUpdated && event.data.attempt.id === attemptId) {
          const { status, endedAt } = event.data.attempt;
          if (status === AttemptStatus.Succeeded && endedAt !== null) {
            timing.attemptEnded = endedAt - start;
            mark('attemptReceived');
          }
        }
        if (
          event.type === ServerEventType.TaskUpdated &&
          event.data.id === id &&
          event.data.status !== TaskStatus.Running
        ) {
          mark('taskReceived');
          finished.resolve(event.data.status);
        }
      });
      const [resumed] = await Promise.all([
        page.waitForResponse((r) => r.url() === `${api}/tasks/${id}/browser-case/handoff/resume`),
        page.getByRole('button', { name: '验证完成，继续测试' }).click(),
      ]);
      expect(resumed.status()).toBe(204);
      mark('resumed');
      await expect.poll(count).toBe(0);
      mark('detached');
      await page.getByRole('tab', { name: '流程画布', exact: true }).click();
      expect(await finished.promise).toBe(TaskStatus.Review);
      expect(timing).toMatchObject({ attemptEnded: expect.any(Number), attemptReceived: expect.any(Number) });
      const result = page.getByTestId('result-card');
      await expect(result.getByText('步骤 1 · 检查登录结果 · 通过')).toBeVisible();
      mark('visible');
      await expect.poll(cookieNames).toEqual([]);
      mark('cookiesEmpty');
      const task = await (await request.get(`${api}/tasks/${id}`, { headers })).json();
      expect(task.result.browserCaseReport).toMatchObject({
        attemptId,
        outcome: 'passed',
        steps: [
          { step: 0, outcome: 'passed' },
          { step: 1, actual: '已登录', outcome: 'passed' },
        ],
      });
      writeFileSync(info.outputPath('handoff.json'), JSON.stringify({ attemptId, start, timing }, null, 2));
      await result.screenshot({ path: info.outputPath('handoff-result.png') });
    } finally {
      await app.close();
    }
  } finally {
    target.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      target.close((error) => (error === undefined ? resolve() : reject(error))),
    );
  }
});

test('AI 测试的同一原生页签只观看，按需截图，结束后只保留记录', async ({ request }) => {
  let clicks = 0;
  const target = createServer((req, res) => {
    if (req.url?.startsWith('/api/clicked')) {
      clicks += 1;
      res.writeHead(204).end();
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(
      '<style>button{position:absolute;top:70px;left:170px;width:92px;height:36px;background:red}</style><button onclick="fetch(\'/api/clicked?trace=private\')">执行</button><p id="gate">等待操作</p>',
    );
  });
  await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
  try {
    const address = target.address();
    if (address === null || typeof address === 'string') throw new Error('Expected a local HTTP port');
    const url = `http://127.0.0.1:${address.port}/`;
    const app = await electron.launch({ args: ['e2e/fixtures/user-preview/main.cjs'] });
    try {
      const base = await app.evaluate(() => globalThis.previewHarness.ready);
      const token = await app.evaluate(() => globalThis.previewHarness.token);
      const headers = { Authorization: `Bearer ${token}` };
      const api = `${base}/api/v1`;
      const page = await app.firstWindow();
      const project = await request.post(`${api}/projects`, { headers, data: { repoPath: createRepo() } });
      expect(project.status()).toBe(201);
      const { id: projectId } = await project.json();
      const { items: workflows } = await (await request.get(`${api}/workflows`, { headers })).json();
      const workflowId = workflows.find((workflow: { key: string }) => workflow.key === 'browser_test').id;
      const queued = await request.post(`${api}/dev/fake-opencode/scripts`, {
        headers,
        data: {
          match: { title: '· 执行浏览器测试' },
          steps: [
            { type: 'callTool', name: 'browser_open', args: { url } },
            { type: 'callTool', name: 'browser_wait_for', args: { text: '开始追加记录', timeoutMs: 10000 } },
            ...Array.from({ length: 16 }, () => ({
              type: 'callTool',
              name: 'browser_wait_for',
              args: { text: '执行' },
            })),
            { type: 'callTool', name: 'browser_wait_for', args: { text: '继续追加记录', timeoutMs: 10000 } },
            ...Array.from({ length: 16 }, () => ({
              type: 'callTool',
              name: 'browser_wait_for',
              args: { text: '执行' },
            })),
            { type: 'callTool', name: 'browser_wait_for', args: { text: '开放自动操作', timeoutMs: 10000 } },
            { type: 'callTool', name: 'browser_click', args: { ref: 'e1' } },
            { type: 'callTool', name: 'browser_submit_report', args: { summary: '浏览器测试通过' } },
          ],
        },
      });
      expect(queued.ok()).toBe(true);
      const created = await request.post(`${api}/tasks`, {
        headers,
        data: {
          projectId,
          workflowId,
          requirement: '检查实时测试页面',
          browserTest: { target: url, writes: [] },
          start: false,
        },
      });
      expect(created.status()).toBe(201);
      const { id } = await created.json();
      await page.goto(`${base}/tasks/${id}?view=preview`);
      const started = await request.post(`${api}/tasks/${id}/start`, { headers, data: {} });
      expect(started.ok()).toBe(true);
      await expect(page.getByTestId('browser-test-surface')).toBeVisible();
      await expect(page.getByText('正在观看 · 由测试操作')).toBeVisible();
      const watched = await app.evaluate(async ({ BrowserWindow }) => {
        const children = BrowserWindow.getAllWindows()[0]?.contentView.children ?? [];
        const [view, shield] = children;
        if (view === undefined || !('webContents' in view) || shield === undefined || !('webContents' in shield))
          return null;
        const contents = view.webContents;
        const page = await contents.debugger.sendCommand('Runtime.evaluate', {
          expression: `(() => { const r = document.querySelector('button').getBoundingClientRect();
            return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), width: innerWidth, text: document.body.innerText }; })()`,
          returnByValue: true,
        });
        const { x, y, width, text } = page.result.value;
        shield.webContents.focus();
        shield.webContents.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
        shield.webContents.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
        return { width, text, bounds: view.getBounds(), shieldBounds: shield.getBounds() };
      });
      expect(watched).toMatchObject({ width: 1280, text: expect.stringContaining('等待操作') });
      expect(watched?.bounds).toEqual(watched?.shieldBounds);
      const redLeft = () =>
        app.evaluate(async ({ BrowserWindow }) => {
          const view = BrowserWindow.getAllWindows()[0]?.contentView.children[0];
          if (view === undefined || !('webContents' in view)) throw new Error('No native test view');
          const shot = await view.webContents.capturePage();
          const { width } = shot.getSize();
          const pixels = shot.toBitmap();
          let left = width;
          for (let i = 0; i < pixels.length; i += 4) {
            if (pixels[i + 2] > 235 && pixels[i + 1] < 20 && pixels[i] < 20) left = Math.min(left, (i / 4) % width);
          }
          return left === width ? null : left;
        });
      const zoom = page.getByRole('combobox', { name: '画面缩放' });
      const original = await redLeft();
      expect(original).not.toBeNull();
      await zoom.selectOption('fit');
      await expect.poll(redLeft).not.toBe(original);
      await page.getByRole('button', { name: '复位画面' }).click();
      await expect(zoom).toHaveValue('1');
      await expect.poll(redLeft).toBe(original);
      await zoom.selectOption('1.5');
      await expect.poll(redLeft).not.toBe(original);
      const zoomed = await redLeft();
      expect(zoomed).not.toBeNull();
      await app.evaluate(async ({ BrowserWindow }) => {
        const win = BrowserWindow.getAllWindows()[0];
        const shield = win?.contentView.children[1];
        if (shield === undefined || !('webContents' in shield)) throw new Error('No native watch shield');
        win?.focus();
        const contents = shield.webContents;
        contents.focus();
        const send = (type: 'mouseDown' | 'mouseMove' | 'mouseUp', x: number) =>
          new Promise<void>((resolve) => {
            contents.once('before-mouse-event', () => resolve());
            contents.sendInputEvent({
              type,
              x,
              y: 100,
              clickCount: 1,
              ...(type === 'mouseMove' ? { modifiers: ['leftButtonDown'] } : { button: 'left' }),
            });
          });
        await send('mouseDown', 325);
        await send('mouseMove', 250);
        await send('mouseUp', 250);
      });
      await expect.poll(redLeft).toBeLessThan(zoomed ?? 0);
      await expect(page.getByText('1280 × 800', { exact: true })).toBeVisible();

      await page.getByRole('button', { name: '保存截图' }).click();
      await expect(page.getByText('测试截图', { exact: true })).toBeVisible();
      expect(clicks).toBe(0);
      const release = (text: string) =>
        app.evaluate(async ({ BrowserWindow }, value) => {
          const view = BrowserWindow.getAllWindows()[0]?.contentView.children[0];
          if (view === undefined || !('webContents' in view)) throw new Error('No native test view');
          await view.webContents.debugger.sendCommand('Runtime.evaluate', {
            expression: `document.getElementById('gate').textContent = ${JSON.stringify(value)}`,
          });
        }, text);
      const getBounds = () =>
        app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.contentView.children[0]?.getBounds());
      const list = page.getByTestId('browser-test-action-list');
      await release('开始追加记录');
      await expect(list.getByRole('button')).toHaveCount(18);
      await list.evaluate((element) => {
        element.scrollTop = element.scrollHeight;
      });
      await expect(page.getByText('正在查看历史')).toBeVisible();
      await release('继续追加记录');
      await expect(list.getByRole('button')).toHaveCount(35);
      await expect(page.getByText('17 条新记录')).toBeVisible();
      await expect.poll(getBounds).toEqual(watched?.bounds);
      await page.getByRole('button', { name: '回到最新' }).click();
      await expect(page.getByText('跟随最新')).toBeVisible();
      await page.getByRole('button', { name: '有请求 1' }).click();
      await expect(list.getByRole('button')).toHaveCount(1);
      await expect(page.getByText(`GET ${url}`, { exact: false })).toBeVisible();
      await page.getByRole('button', { name: '专注观看' }).click();
      await expect(page.getByRole('complementary', { name: '操作与请求' })).toBeHidden();
      await page.getByRole('button', { name: '操作记录', exact: true }).click();
      await expect.poll(getBounds).toEqual(watched?.bounds);
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(960, 900));
      await expect(page.getByRole('complementary', { name: '操作与请求' })).toBeHidden();
      await page.getByRole('button', { name: '操作记录', exact: true }).click();
      await expect(page.getByTestId('browser-test-surface')).toBeHidden();
      await expect.poll(getBounds).toBeUndefined();
      await page.getByRole('button', { name: '返回浏览器' }).click();
      await expect(page.getByTestId('browser-test-surface')).toBeVisible();
      await expect.poll(getBounds).toBeDefined();
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(1280, 900));
      await expect.poll(getBounds).toEqual(watched?.bounds);
      await expect(zoom).toHaveValue('1.5');
      await release('开放自动操作');
      await expect(page.getByText('测试页签已关闭，可查看下方记录。')).toBeVisible();
      await expect(page.getByText('操作与请求', { exact: true })).toBeVisible();
      expect(clicks).toBe(1);
      const sessions = await (await request.get(`${api}/tasks/${id}/preview/sessions`, { headers })).json();
      expect(sessions.testTab).toBeUndefined();
      expect(sessions.attempts).toMatchObject([{ frames: 0, actions: 37, screenshots: ['1.jpg'] }]);
      await page.getByRole('button', { name: '全部 37' }).click();
      await expect(page.getByText('点击 · 执行', { exact: true })).toBeVisible();
    } finally {
      await app.close();
    }
  } finally {
    target.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      target.close((error) => (error === undefined ? resolve() : reject(error))),
    );
  }
});
