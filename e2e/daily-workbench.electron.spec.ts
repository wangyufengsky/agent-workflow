import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AssistantToolName, MCP_ASSISTANT_TOOL_PREFIX, MCP_TOOL_PREFIX, McpToolName } from '@aw/shared';
import { _electron as electron, expect, test } from '@playwright/test';
import { openBeside } from './collaboration-samples.ts';
import { createRepo, git, openWorkspaceTab } from './helpers.ts';

const file = '计算 规则.cjs';
const original = 'module.exports = (a, b) => {\n  return a - b;\n};\n';
const manual = original + '// 用户的未提交修改\n';
const plan = '把第二行的减法改为加法。';
const tool = MCP_ASSISTANT_TOOL_PREFIX + McpToolName.UserSkill;
const skill = 'daily-review';
const review = '请生成审查报告';
const delegate = '请把刚才的网页证据交给只读子智能体分析订单接口';
const delegateTool = MCP_ASSISTANT_TOOL_PREFIX + AssistantToolName.SessionSpawn;
const childResult = '只读核对完成，订单接口返回 503。';
const conclusion = '父会话已汇总订单失败请求及对应的总价计算。';
const work = '验证购物车总价修复';
const reviewNotice = '已收到任务验证结果，可以查看改动并决定是否合并。';
const answer = '本轮会话独立运行';
async function modelInput(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
    model: string;
    stream: boolean;
    messages: { role: string; content: unknown }[];
    tools?: { function: { name: string } }[];
  };
}

// 只替代模型和网站。经桌面应用、真实 OpenCode、MCP 和用户审批执行本地包。
function localServices(models: string[]) {
  return createServer(async (req, res) => {
    if (req.url === '/session' && req.method === 'POST') {
      res.writeHead(200, { 'set-cookie': 'checkout=active; HttpOnly; Path=/' });
      res.end('ok');
      return;
    }
    if (req.url === '/session') {
      res.end(req.headers.cookie?.includes('checkout=active') ? '订单服务已登录' : '未登录');
      return;
    }
    if (req.url === '/api/orders') {
      res.writeHead(503, { 'content-type': 'application/json' }).end('{"error":"total"}');
      return;
    }
    if (req.url === '/login') {
      res.writeHead(303, { location: '/', 'set-cookie': 'user=demo; HttpOnly; Path=/' });
      res.end();
      return;
    }
    if (req.url === '/') {
      const title = req.headers.cookie?.includes('user=demo') ? '测试账户' : '游客';
      res.setHeader('content-type', 'text/html; charset=utf-8');
      res.end(
        `<title>${title}</title>${title === '游客' ? '<form action="/login" method="post"><button>登录</button></form>' : '<button id="sum">计算订单</button><button id="verify" onclick="fetch(&quot;/session&quot;,{method:&quot;POST&quot;}).then(()=>fetch(&quot;/session&quot;)).then(r=>r.text()).then(t=>this.textContent=t)">登录订单服务</button><script>fetch("/api/orders")</script>'}`,
      );
      return;
    }
    if (!req.url?.endsWith('/chat/completions')) {
      res.writeHead(404).end();
      return;
    }
    const input = await modelInput(req);
    const base = { id: 'chatcmpl-workbench', created: 0, model: input.model };
    const usage = { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 };
    if (!input.stream) {
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          ...base,
          object: 'chat.completion',
          usage,
          choices: [{ index: 0, message: { role: 'assistant', content: '会话' }, finish_reason: 'stop' }],
        }),
      );
      return;
    }
    const last = input.messages.at(-1);
    const text = JSON.stringify(last?.content);
    const reviewRequest =
      last?.role === 'user' && text.includes(review) && input.tools?.some((t) => t.function.name === tool);
    const reference = last?.role === 'tool' && text.includes('INSTRUCTIONS_OK');
    const result = last?.role === 'tool' && text.includes('OUTPUT_OK');
    const planning = last?.role === 'user' && text.includes('规划修复加法') && text.includes(file);
    const implementing = last?.role === 'user' && text.includes('运行 node test.cjs') && !text.includes(work);
    const read = last?.role === 'tool' && text.includes('return a - b');
    const edited = last?.role === 'tool' && text.includes('Edit applied');
    const tools = input.tools?.map((t) => t.function.name) ?? [];
    const request = JSON.stringify(input.messages);
    // 只转交用户实际发来的网页证据。取自模型可见的附件清单，不能从应用数据库取 ID。
    const evidence = /<attachment attachment_id="([^"]+)" name="网页证据-/.exec(request.replaceAll('\\"', '"'))?.[1];
    const assign = last?.role === 'user' && text.includes(delegate) && tools.includes(delegateTool) && evidence;
    const child =
      text.includes('分析所选订单接口') &&
      text.includes('/api/orders') &&
      text.includes('503') &&
      text.includes('计算订单') &&
      !tools.includes('edit');
    // session_spawn 通过原会话消息回传。核对父会话收到的来源链接和实际调查结果。
    const collected =
      last?.role === 'user' &&
      text.includes('请汇总这些委派') &&
      input.messages.some((message) => {
        const content = JSON.stringify(message.content);
        return (
          message.role === 'user' &&
          content.includes('[Message from session ') &&
          /\/\?conversation=[\da-f-]+&original=true/.test(content) &&
          content.includes(childResult)
        );
      });
    const debug = text.includes('请检查网页证据') && text.includes('/api/orders') && text.includes('计算订单');
    const notified =
      last?.role === 'user' &&
      text.includes(work) &&
      text.includes('eventId') &&
      text.includes('filesChanged') &&
      text.includes('review');
    const resultTool = MCP_TOOL_PREFIX + McpToolName.SubmitResult;
    const reviewTool = MCP_TOOL_PREFIX + McpToolName.SubmitReview;
    const execution = tools.includes(resultTool) && request.includes(work);
    const reviewStep = tools.includes(reviewTool) && text.includes('## Step under review: 修复') && text.includes(work);
    const diagnose =
      execution &&
      text.includes('## Your step: 定位根因') &&
      text.includes('/api/orders') &&
      text.includes('503') &&
      request.includes(skill) &&
      text.includes(file) &&
      text.includes(conclusion);
    const fix = execution && text.includes('## Your step: 修复') && last?.role === 'user';
    const stepArgs = reviewStep
      ? { verdict: 'pass', summary: '已检查修复与测试' }
      : diagnose
        ? { summary: '减号导致计算有误' }
        : execution && edited
          ? { summary: '已在任务目录修改运算符' }
          : implementing || fix
            ? { filePath: file }
            : read
              ? { filePath: file, oldString: 'a - b', newString: 'a + b' }
              : reviewRequest
                ? { action: 'read', name: skill, path: 'references/check.txt' }
                : reference
                  ? { action: 'run', name: skill, path: 'scripts/report.cjs', interpreter: 'node' }
                  : null;
    if (reviewRequest || (last?.role === 'user' && text.includes('第二个对话'))) models.push(input.model);
    const args = assign
      ? { goal: '分析所选订单接口', expectedOutput: '故障原因', role: 'readonly', attachmentIds: [assign] }
      : stepArgs;
    const stepTool = reviewStep
      ? reviewTool
      : diagnose || (execution && edited)
        ? resultTool
        : implementing || fix
          ? 'read'
          : read
            ? 'edit'
            : tool;
    const name = assign ? delegateTool : stepTool;
    const delta = args
      ? {
          role: 'assistant',
          tool_calls: [
            {
              index: 0,
              id: `call_${'action' in args ? args.action : name}`,
              type: 'function',
              function: { name, arguments: JSON.stringify(args) },
            },
          ],
        }
      : {
          role: 'assistant',
          content: notified
            ? reviewNotice
            : collected
              ? conclusion
              : child
                ? childResult
                : debug
                  ? '已收到页面元素与错误请求'
                  : planning
                    ? plan
                    : edited
                      ? '已修改加法'
                      : result
                        ? '报告已保存'
                        : answer,
        };
    res.setHeader('content-type', 'text/event-stream');
    for (const choice of [
      { delta, finish_reason: null },
      { delta: {}, finish_reason: args ? 'tool_calls' : 'stop' },
    ]) {
      res.write(
        `data: ${JSON.stringify({ ...base, object: 'chat.completion.chunk', usage, choices: [{ index: 0, ...choice }] })}\n\n`,
      );
    }
    res.end('data: [DONE]\n\n');
  });
}

test('日常工作台 · 空库浏览登录，选用目录 Skill，审批期间切换模型和会话，隔离开发、撤销恢复、网页取证、只读委派和任务交接', async ({
  request,
}) => {
  test.setTimeout(240_000);
  const root = mkdtempSync(join(tmpdir(), 'aw-daily-'));
  const data = join(root, 'profile');
  const folder = join(root, skill);
  for (const dir of ['references', 'scripts', 'assets']) mkdirSync(join(folder, dir), { recursive: true });
  writeFileSync(
    join(folder, 'SKILL.md'),
    `---\nname: ${skill}\ndescription: 读取检查项并填入报告模板\n---\nRead references/check.txt and run scripts/report.cjs`,
  );
  writeFileSync(join(folder, 'references/check.txt'), 'INSTRUCTIONS_OK');
  writeFileSync(join(folder, 'assets/template.txt'), '审查结果：');
  writeFileSync(
    join(folder, 'scripts/report.cjs'),
    `
 const fs=require('node:fs');
 const text=fs.readFileSync('assets/template.txt','utf8')+fs.readFileSync('references/check.txt','utf8');
 fs.writeFileSync(require('node:path').join(process.env.AW_OUTPUT_DIR,'report.txt'),text);
 console.log('OUTPUT_OK');
 `,
  );
  const repo = createRepo();
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ scripts: { test: 'node test.cjs' } }));
  writeFileSync(join(repo, 'orders.cjs'), "module.exports='/api/orders';");
  writeFileSync(join(repo, file), original);
  writeFileSync(
    join(repo, 'test.cjs'),
    `const sum=require('./${file}');require('node:assert/strict').equal(sum(1,2),3);require('node:fs').writeFileSync('tested.txt',String(sum(1,2)));console.log('PASS: 1 + 2 = 3');`,
  );
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'fixture');
  writeFileSync(join(repo, file), manual);
  const initialStatus = git(repo, 'status', '--porcelain');
  const models: string[] = [];
  const server = localServices(models);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Expected TCP address');
  const origin = `http://127.0.0.1:${addr.port}`;
  const config = join(root, 'opencode.json');
  writeFileSync(
    config,
    JSON.stringify({
      model: 'daily/chat',
      small_model: 'daily/chat',
      provider: {
        daily: {
          npm: '@ai-sdk/openai-compatible',
          name: 'Daily',
          options: { apiKey: 'unused', baseURL: `${origin}/v1` },
          models: { review: { name: '审查', tool_call: true }, chat: { name: '日常', tool_call: true } },
        },
      },
    }),
  );
  const app = await electron.launch({
    args: ['apps/desktop', `--user-data-dir=${data}`],
    env: { ...process.env, OPENCODE_CONFIG: config },
  });
  try {
    const page = await app.firstWindow();
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(1440, 900));
    const link = (name: string) => page.getByRole('link', { name, exact: true });
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    await expect(page.getByTestId('check-可用的模型')).toContainText('已就绪', { timeout: 60000 });
    await link('浏览器').click();
    const url = page.getByRole('textbox', { name: '地址栏' });
    await url.fill(origin);
    await url.press('Enter');
    await expect(button('游客')).toBeVisible();
    await app.evaluate(async ({ webContents }, origin) => {
      const view = webContents.getAllWebContents().find((w) => w.getURL() === `${origin}/`);
      if (!view) throw new Error('No personal tab');
      await view.executeJavaScript("document.querySelector('button').click()", true);
    }, origin);
    await expect(button('测试账户')).toBeVisible();
    await page
      .getByRole('navigation', { name: 'Agent Workflow' })
      .getByRole('button', { name: '更多', exact: true })
      .click();
    await link('我的 Skill').click();
    const choose = page.waitForEvent('filechooser');
    await button('导入文件夹').click();
    await (await choose).setFiles(folder);
    await button('保存 Skill').click();
    await expect(page.getByRole('heading', { name: skill, exact: true })).toBeVisible();
    await link('主页').click();
    const input = page.getByLabel('告诉助手，或开始任务');
    const model = page.getByLabel('对话模型', { exact: true });
    await model.selectOption('daily/review');
    await input.fill('/');
    await page.getByRole('option', { name: /daily-review/ }).click();
    await input.fill(review);
    await input.press('ControlOrMeta+Enter');
    const messages = page.getByTestId('home-messages');
    await expect(messages.getByLabel('助手请求权限')).toContainText('scripts/report.cjs', { timeout: 30000 });
    const files = join(data, 'assistant', 'files');
    const report = () =>
      readdirSync(files)
        .map((id) => join(files, id, 'report.txt'))
        .filter((p) => existsSync(p));
    expect(report()).toHaveLength(0);
    await button('新建独立对话').click();
    await model.selectOption('daily/chat');
    await input.fill('第二个对话');
    await input.press('ControlOrMeta+Enter');
    await expect(messages).toContainText(answer, { timeout: 30000 });
    const rail = page.getByRole('complementary', { name: '项目与会话' });
    const chinese = '第二个对话里保留的订单备注';
    await input.fill(chinese);
    await input.press('Shift+Enter');
    await page.keyboard.insertText('未发送');
    const note = chinese + '\n未发送';
    await expect(input).toHaveValue(note);
    await page.keyboard.press('ControlOrMeta+k');
    const search = page.getByRole('dialog', { name: '命令面板' });
    await search.getByRole('combobox').fill(review);
    await search
      .getByRole('option', { name: new RegExp(review) })
      .first()
      .click();
    await expect(messages.getByLabel('助手请求权限')).toContainText('scripts/report.cjs');
    await expect(input).toHaveValue('');
    await expect(model).toHaveValue('daily/review');
    await messages.getByRole('button', { name: '允许一次', exact: true }).click();
    await expect(messages).toContainText('报告已保存', { timeout: 30000 });
    const card = messages.getByLabel('助手生成的文件');
    await expect(card).toContainText('report.txt');
    const output = join(root, '交付 报告.txt');
    // 在系统边界截获路径，避免测试启动本机的默认编辑器。
    const actions = await app.evaluateHandle(({ dialog, shell }, filePath) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath });
      const paths: string[] = [];
      shell.openPath = async (path) => {
        paths.push(`open:${path}`);
        return '';
      };
      shell.showItemInFolder = (path) => {
        paths.push(`reveal:${path}`);
      };
      return paths;
    }, output);
    await card.getByRole('button', { name: '系统打开' }).click();
    await card.getByRole('button', { name: '在文件夹中显示' }).click();
    await expect(card.getByRole('button', { name: '系统打开' })).toBeEnabled();
    const [originalReport] = report().map((path) => realpathSync(path));
    expect(await actions.jsonValue()).toEqual([`open:${originalReport}`, `reveal:${originalReport}`]);
    await actions.dispose();
    await card.getByRole('button', { name: '下载', exact: true }).click();
    await expect(page.getByText(output, { exact: false })).toBeVisible();
    expect(readFileSync(output, 'utf8')).toBe('审查结果：INSTRUCTIONS_OK');
    expect(models).toEqual(['review', 'chat']);
    expect(report().map((p) => readFileSync(p, 'utf8'))).toEqual(['审查结果：INSTRUCTIONS_OK']);
    await page
      .getByRole('navigation', { name: 'Agent Workflow' })
      .getByRole('button', { name: '浏览器', exact: true })
      .click();
    await expect(
      page.getByRole('region', { name: '对话工具' }).getByRole('button', { name: '收起浏览器' }),
    ).toBeVisible();
    await expect(button('测试账户')).toBeVisible();
    await expect(url).toHaveValue(`${origin}/`);
    await page.getByRole('region', { name: '对话工具' }).getByRole('button', { name: '收起浏览器' }).click();
    await page
      .getByRole('navigation', { name: 'Agent Workflow' })
      .getByRole('button', { name: '更多', exact: true })
      .click();
    await link('项目').click();
    const dialog = page.getByRole('dialog');
    await page.getByLabel('仓库目录').fill(repo);
    await button('添加项目').click();
    await expect(input).toBeVisible();
    await rail.getByRole('button', { name: /在 .+ 新建开发对话/ }).click();
    await expect(dialog).toContainText('有 1 个未提交的路径');
    await dialog.getByRole('button', { name: '新建开发对话' }).click();
    await expect(button('Plan')).toBeVisible();
    const gitPaths = git(repo, 'worktree', 'list', '--porcelain')
      .split('\n')
      .filter((line) => line.startsWith('worktree '))
      .map((line) => line.slice(9));
    expect(gitPaths).toHaveLength(2);
    const cwd = gitPaths.find((p) => p !== repo);
    if (!cwd) throw new Error('Missing development workspace');
    const source = join(cwd, file);
    expect(readFileSync(source, 'utf8')).toBe(original);
    await model.selectOption('daily/chat');
    await openWorkspaceTab(page, '文件');
    const filesPanel = page.getByRole('complementary', { name: '文件', exact: true });
    const fileRow = filesPanel.getByRole('button', { name: file, exact: true });
    await fileRow.dragTo(input);
    await expect(input).toBeFocused();
    await button(`移除引用 ${file}`).click();
    await expect(page.getByRole('group', { name: '工作区引用' })).toHaveCount(0);
    await fileRow.click();
    await filesPanel.getByText('引用文件', { exact: true }).click();
    await filesPanel.getByLabel('起始行').fill('2');
    await filesPanel.getByLabel('结束行').fill('2');
    await filesPanel.getByRole('button', { name: '引用选区' }).click();
    await input.fill('/');
    await page.getByRole('option', { name: /daily-review/ }).click();
    await input.fill('规划修复加法');
    await input.press('ControlOrMeta+Enter');
    await expect(messages).toContainText(plan, { timeout: 30000 });
    expect(readFileSync(source, 'utf8')).toBe(original);
    await messages.getByRole('button', { name: '按计划实施' }).click();
    await expect(dialog).toContainText(cwd);
    await dialog.getByLabel('编辑计划', { exact: true }).fill(plan + ' 运行 node test.cjs。');
    await dialog.getByRole('button', { name: '确认切换到 Build 并实施' }).click();
    await expect(messages).toContainText('已修改加法', { timeout: 30000 });
    await expect(messages.getByRole('button', { name: '允许一次', exact: true })).toHaveCount(0);
    const changesCard = messages.locator('section').filter({ hasText: '本轮修改了 1 个文件' });
    await changesCard.getByText(file, { exact: true }).click();
    await expect(changesCard).toContainText('a + b');
    await changesCard.getByRole('button', { name: '提交代码', exact: true }).click();
    await expect(dialog.getByLabel('验证通过后')).toHaveValue('commit');
    await dialog.getByRole('button', { name: '取消' }).click();
    const fixed = original.replace('a - b', 'a + b');
    expect(readFileSync(source, 'utf8')).toBe(fixed);
    await button('更改').click();
    const changes = page.getByRole('complementary', { name: '更改', exact: true });
    await changes.getByRole('button', { name: '本轮可归因的修改' }).click();
    await expect(changes).toContainText('a + b');
    await openWorkspaceTab(page, '终端');
    const terminal = page.getByRole('region', { name: '终端', exact: true });
    await terminal.getByRole('button', { name: '新建终端' }).click();
    await expect(terminal.getByText(cwd, { exact: true })).toBeVisible();
    await terminal.locator('.xterm-screen').click();
    // 命令只输一半，网页交接和设置往返后应当能在同一个终端补完。
    await page.keyboard.type('node test.');
    await input.fill('回到分支继续检查');
    const toolbar = page.getByRole('region', { name: '对话工具' });
    const current = new URL(page.url()).searchParams.get('conversation');
    expect(current).toBeTruthy();
    const api = new URL('/api/v1', page.url()).href;
    const headers = { Authorization: 'Bearer ' + (await page.evaluate(() => window.aw?.apiToken)) };
    const access = async () => {
      const response = await request.get(api + '/browser/personal', { headers });
      await expect(response).toBeOK();
      return (await response.json()).access;
    };
    await expect(
      await request.patch(api + '/settings', {
        headers,
        data: { 'browser.sites': [{ pattern: '127.0.0.1', access: 'interact' }] },
      }),
    ).toBeOK();
    await toolbar.getByRole('button', { name: '分屏浏览网页' }).click();
    await expect(url).toHaveValue(origin + '/');
    expect(await access()).toBeNull();
    const browserState = await (await request.get(api + '/browser/personal', { headers })).json();
    const personalTab = browserState.tabs.find((tab: { url: string }) => tab.url === origin + '/')?.tabId;
    expect(personalTab).toBeTruthy();
    await expect(
      await request.post(`${api}/browser/personal/tabs/${personalTab}/access`, {
        headers,
        data: { change: { action: 'control', conversationId: current, documentId: '1' } },
      }),
    ).toBeOK();
    await button('我来接管').click();
    await expect(button('交回助手')).toBeVisible();
    const guest = await app.evaluate(({ webContents }, root) => {
      const view = webContents.getAllWebContents().find((w) => w.getURL() === root);
      if (!view) throw new Error('Expected the active order page');
      return view.id;
    }, origin + '/');
    const inGuest = (source: string) =>
      app.evaluate(({ webContents }, { guest, source }) => webContents.fromId(guest)?.executeJavaScript(source, true), {
        guest,
        source,
      });
    await inGuest('document.querySelector("#verify").click()');
    const label = () => inGuest('document.querySelector("#verify").textContent');
    await expect.poll(label).toBe('订单服务已登录');
    await button('交回助手').click();
    await expect(button('我来接管')).toBeVisible();
    const granted = await access();
    expect(granted).toMatchObject({ conversationId: current, mode: 'control' });
    await toolbar.getByRole('button', { name: '收起浏览器' }).click();
    await link('设置').click();
    await page.getByRole('group', { name: '主题' }).getByRole('button', { name: 'Dracula' }).click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dracula');
    await button('返回对话').click();
    await expect(toolbar.getByRole('button', { name: '打开工作台' })).toBeVisible();
    expect(new URL(page.url()).searchParams.get('conversation')).toBe(current);
    await expect(input).toHaveValue('回到分支继续检查');
    await button('打开工作台').click();
    await expect(url).toHaveValue(origin + '/');
    expect(await label()).toBe('订单服务已登录');
    expect(await access()).toMatchObject({ id: granted.id, conversationId: current, mode: 'control' });
    await button('停止控制').click();
    await expect.poll(access).toBeNull();
    await rail.getByText('第二个对话', { exact: true }).click();
    await expect(input).toHaveValue(note);
    await expect(messages).not.toContainText('已修改加法');
    await rail.getByText('规划修复加法', { exact: true }).click();
    await expect(input).toHaveValue('回到分支继续检查');
    await input.fill('');
    await page.getByRole('tab', { name: 'Shell 1', exact: true }).click();
    await terminal.locator('.xterm-screen').click();
    await page.keyboard.type('cjs');
    await page.keyboard.press('Enter');
    await expect.poll(() => existsSync(join(cwd, 'tested.txt')), { timeout: 15000 }).toBe(true);
    expect(readFileSync(join(cwd, 'tested.txt'), 'utf8')).toBe('3');
    await terminal.getByRole('button', { name: '收起终端' }).click();
    await messages.getByRole('button', { name: '撤销本轮', exact: true }).click();
    await expect(dialog).toContainText(file);
    await dialog.getByRole('button', { name: '撤销修改' }).click();
    await expect(button('恢复修改')).toBeVisible();
    expect(readFileSync(source, 'utf8')).toBe(original);
    await expect(input).toHaveValue(/运行 node test.cjs/);
    await button('恢复修改').click();
    await dialog.getByRole('button', { name: '恢复修改' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(input).toHaveValue('');
    expect(readFileSync(source, 'utf8')).toBe(fixed);
    await input.fill('/browser');
    await page.getByRole('option', { name: /打开浏览器/ }).click();
    await button('选择网页元素').click();
    await expect(page.getByText('请在网页上点选元素，按 Esc 取消。')).toBeVisible();
    await app.evaluate(async ({ webContents }, origin) => {
      const tab = webContents.getAllWebContents().find((t) => t.getURL() === origin + '/');
      if (!tab) throw new Error('Missing personal page');
      tab.focus();
      for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased'])
        await tab.debugger.sendCommand('Input.dispatchMouseEvent', {
          type,
          x: 20,
          y: 17,
          button: 'left',
          clickCount: 1,
        });
    }, origin);
    await expect(dialog.getByLabel(/所选元素.*sum/)).toBeChecked();
    await dialog.getByLabel(/GET.*api\/orders.*503/).check();
    await button('查找相关源码').click();
    await expect(button('orders.cjs:1')).toBeVisible();
    await button('预览证据').click();
    await expect(dialog).toContainText('/api/orders');
    await button('加入对话草稿').click();
    await expect(page.getByText(/网页证据-.*txt/).first()).toBeVisible();
    await input.fill('请检查网页证据');
    await input.press('ControlOrMeta+Enter');
    await expect(messages).toContainText('已收到页面元素与错误请求', { timeout: 30000 });
    await input.fill(delegate);
    // 网页证据的回复可以先于本轮结束到达。等输入框恢复可发送后再交给主助手。
    await expect(button('发送')).toBeEnabled();
    await input.press('ControlOrMeta+Enter');
    await toolbar.getByRole('button', { name: '协作 1', exact: true }).click();
    const collaboration = page.getByRole('complementary', { name: '协作', exact: true });
    await expect(collaboration.getByRole('button', { name: '委派给 Agent' })).toHaveCount(0);
    await openBeside(collaboration.getByTestId('work-row').filter({ hasText: '分析所选订单接口' }));
    const child = page.getByRole('complementary', { name: '子智能体', exact: true });
    await expect(child).toContainText('只读分析');
    await expect(child).toContainText(childResult, { timeout: 30000 });
    await page.getByRole('tab', { name: '协作', exact: true }).click();
    await collaboration.getByRole('button', { name: '更多协作操作' }).click();
    await collaboration.getByRole('button', { name: '汇总结果' }).click();
    await expect(messages).toContainText(conclusion, { timeout: 30000 });
    await collaboration.getByRole('button', { name: '更多协作操作' }).click();
    await collaboration.getByRole('button', { name: '转为任务', exact: true }).click();
    await expect(dialog).toContainText('daily-review');
    await expect(dialog).toContainText(/网页证据-.*txt/);
    // 整段讨论的交接要带上前几轮的已选资料，不能只在可追加列表里看到名字。
    await expect(dialog.getByRole('checkbox', { name: /daily-review · v1/ })).toBeChecked();
    await expect(dialog).toContainText(/移除附件 网页证据-.*txt/);
    await expect(dialog).toContainText(file);
    const requirement = dialog.getByRole('textbox', { name: '需求', exact: true });
    await expect(requirement).toHaveValue(/运行 node test.cjs/);
    await dialog.getByText('从讨论中添加').click();
    await dialog.getByRole('button', { name: '加入需求' }).last().click();
    await expect(requirement).toHaveValue(new RegExp(conclusion));
    await requirement.fill(work + '\n' + (await requirement.inputValue()));
    await dialog.getByRole('button', { name: /^开始/ }).click();
    const detail = page.getByRole('complementary', { name: '任务详情', exact: true });
    await detail.getByRole('link', { name: '打开完整任务' }).click();
    await expect(page).toHaveURL(/\/tasks\//);
    await expect(page.getByTestId('result-card').getByRole('button', { name: '合并到 main' })).toBeVisible({
      timeout: 90000,
    });
    const taskRoot = git(repo, 'worktree', 'list', '--porcelain')
      .split('\n')
      .filter((l) => l.startsWith('worktree '))
      .map((l) => l.slice(9))
      .find((dir) => dir !== cwd && dir !== repo);
    if (!taskRoot) throw new Error('Missing independent task worktree');
    expect(readFileSync(join(taskRoot, 'tested.txt'), 'utf8')).toBe('3');
    expect(readFileSync(join(taskRoot, file), 'utf8')).toBe(fixed);
    await link('返回原讨论').click();
    await expect(messages).toContainText(conclusion);
    // 待合并通知会唤醒原对话。若在回复中离开，助手会按 D112 跟随到项目页。
    await expect(messages).toContainText(reviewNotice, { timeout: 30000 });
    await expect(button('停止')).toHaveCount(0);
    await expect(page.getByRole('dialog', { name: '转为任务' })).toHaveCount(0);
    await expect(toolbar).toBeVisible();
    const other = createRepo();
    await page
      .getByRole('navigation', { name: 'Agent Workflow' })
      .getByRole('button', { name: '更多', exact: true })
      .click();
    await link('项目').click();
    await button('添加项目').click();
    await dialog.getByLabel('仓库目录').fill(other);
    await dialog.getByRole('button', { name: '添加项目' }).click();
    await expect(dialog).toHaveCount(0);
    await link('主页').click();
    await rail.getByRole('button', { name: '在 ' + other.split('/').at(-1) + ' 新建开发对话' }).click();
    await dialog.getByRole('button', { name: '新建开发对话' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(button('Plan')).toBeVisible();
    await model.selectOption('daily/chat');
    await expect(model).toHaveValue('daily/chat');
    await input.fill('另一个项目');
    await button('发送').click();
    await expect(messages).toContainText(answer, { timeout: 30000 });
    await expect(messages).not.toContainText(childResult);
    expect(readFileSync(source, 'utf8')).toBe(fixed);
    expect(readFileSync(join(repo, file), 'utf8')).toBe(manual);
    expect(git(repo, 'status', '--porcelain')).toBe(initialStatus);
  } finally {
    await app.close();
    server.close();
  }
});
