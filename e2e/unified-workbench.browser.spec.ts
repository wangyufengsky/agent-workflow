import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { type AssistantConversationDTO, assistantConversationSchema, developmentAgentSchema } from '@aw/shared';
import AxeBuilder from '@axe-core/playwright';
import { expect, type Page } from '@playwright/test';
import { test } from './assistant-fixtures.ts';
import { API_BASE, AUTH } from './env.ts';
import { createProject, deferredAppTool, git, patchSettings } from './helpers.ts';

async function checkDialog(page: Page, name: string, contrastSample: string) {
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeInViewport();
  // 入场淡入与按钮启用时的颜色过渡都会影响采样。仅等待当前弹窗内的有限动画。
  await expect
    .poll(() =>
      dialog.evaluate((el) =>
        el
          .getAnimations({ subtree: true })
          .some((a) => a.playState === 'running' && a.effect?.getComputedTiming().iterations !== Infinity),
      ),
    )
    .toBe(false);
  const scan = await new AxeBuilder({ page })
    .include('[role="dialog"]')
    .withRules(['aria-valid-attr-value', 'button-name', 'color-contrast', 'label'])
    .analyze();
  expect(scan.violations).toEqual([]);
  const contrast = scan.passes.find((rule) => rule.id === 'color-contrast');
  expect(
    contrast?.nodes.some((node) => node.html.includes(contrastSample)),
    contrastSample,
  ).toBe(true);
  expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  await page.screenshot({ path: test.info().outputPath(name), animations: 'disabled' });
}

function workspace(c: AssistantConversationDTO) {
  if (!c.workspace) throw new Error('No workspace returned');
  return c.workspace;
}

test('高级入口在创建前核对角色和模型，审批不改变只读上限，切换角色保留草稿', async ({
  page,
  request,
  ownConversation,
}) => {
  const project = await createProject(request, null);
  await writeFile(join(project.repoPath, '不带入.txt'), '未提交');
  const saved = await request.post(`${API_BASE}/assistant/development/agents`, {
    headers: AUTH,
    data: {
      name: '审阅账单',
      role: 'readonly',
      projectId: project.id,
      description: '检查账单',
      prompt: '',
      modelPreference: null,
    },
  });
  expect(saved.ok()).toBe(true);
  const agent = developmentAgentSchema.parse(await saved.json());
  await patchSettings(request, { 'ui.theme': 'codex' });
  await page.setViewportSize({ width: 1380, height: 900 });
  await page.goto(`/?assistantProjectId=${project.id}`);
  const input = page.getByRole('textbox', { name: '告诉助手，或开始任务' });
  const dialog = page.getByRole('dialog');
  const location = page.getByRole('button', { name: /^当前工作环境/ });
  const advanced = async () => {
    await page.getByRole('button', { name: '添加资料与上下文' }).click();
    await page.getByRole('menuitem', { name: '转到项目开发' }).click();
  };
  await expect(input).toBeVisible();
  await expect(location).toHaveCount(0);
  await input.fill('请先核实账单');
  await advanced();
  await dialog.getByRole('button', { name: '取消' }).click();
  await expect(input).toHaveValue('请先核实账单');
  await advanced();
  const role = dialog.getByRole('combobox', { name: '工作方式' });
  await expect(role).toHaveValue('plan');
  await expect(dialog).toContainText('主目录的 1 个未提交路径仍保留在原处');
  await role.selectOption('build');
  await expect(dialog).toContainText('Build 将直接修改');
  await role.selectOption(agent.id);
  await expect(dialog).toContainText('直接读取当前目录');
  await expect(dialog).not.toContainText('Build 将直接修改');
  await dialog.getByRole('combobox', { name: '模型偏好' }).selectOption('opencode/fake-model');
  await dialog.getByRole('combobox', { name: '思考强度' }).selectOption('v:deep');
  await expect(dialog.getByRole('button', { name: '新建开发对话', exact: true })).toBeInViewport();
  await checkDialog(page, 'options-light.png', '新建开发对话</button>');
  const pending = page.waitForResponse(
    (r) => r.url().endsWith('/assistant/development/conversations') && r.request().method() === 'POST',
  );
  await dialog.getByRole('button', { name: '新建开发对话', exact: true }).click();
  const created = assistantConversationSchema.parse(await (await pending).json());
  ownConversation(created.id);
  expect(created.agent).toMatchObject({ id: agent.id, role: 'readonly' });
  expect(created.modelPreference).toEqual({ model: 'opencode/fake-model', variant: 'deep' });
  const w = workspace(created);
  expect(w.kind).toBe('isolated');
  await expect(location).toContainText('只读分析');
  await expect(location).toHaveAccessibleName(/只读分析 · 审阅账单/);
  await page.screenshot({ path: test.info().outputPath('composer-light.png'), animations: 'disabled' });
  await input.fill('写到一半，暂不发送');
  await page.getByRole('button', { name: '对话权限 · 始终询问' }).click();
  const approvals = page.getByRole('group', { name: '对话权限' });
  await expect(approvals).toContainText('此角色只读');
  await approvals.getByRole('button', { name: /完全访问/ }).click();
  await expect(page.getByRole('button', { name: '对话权限 · 完全访问' })).toBeEnabled();
  await location.focus();
  await location.press('Enter');
  await expect(dialog).toContainText(w.directory);
  await expect(dialog).toContainText(w.baseSha);
  await expect(dialog).toContainText('只读分析 · 审阅账单');
  await expect(dialog).toContainText('完全访问');
  await expect(dialog).toContainText('没有会话正在写入');
  await expect(dialog.getByText('目录占用', { exact: true })).toBeVisible();
  await checkDialog(page, 'scope-light.png', '目录占用</dt>');
  // Electron 主窗口最小尺寸。长路径与完整基准允许纵向滚动，不能把动作按钮挤出左右边界。
  await page.setViewportSize({ width: 1024, height: 700 });
  const changeMode = dialog.getByRole('button', { name: '工作方式' });
  await changeMode.scrollIntoViewIfNeeded();
  await expect(changeMode).toBeInViewport();
  expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  await page.keyboard.press('Escape');
  await expect(input).toHaveValue('写到一半，暂不发送');
  await expect(location).toBeFocused();
  await location.click();
  await dialog.getByRole('button', { name: '工作方式' }).click();
  const plan = dialog.locator('section').filter({ has: page.getByText('Plan', { exact: true }) });
  await plan.getByRole('button', { name: '选择', exact: true }).click();
  await expect(location).toContainText('先规划');
  await expect(input).toHaveValue('写到一半，暂不发送');
  const current = await request.get(`${API_BASE}/assistant/conversations/${created.id}`, { headers: AUTH });
  const next = assistantConversationSchema.parse(await current.json());
  expect(next.agent?.role).toBe('plan');
  expect(next.workspace?.id).toBe(w.id);
  expect(next.modelPreference).toEqual(created.modelPreference);
  expect(next.permissionMode).toBe('full');
  expect(next.usage.turns).toBe(0);
  await page.goBack();
  await expect(input).toHaveValue('请先核实账单');
  await page.goForward();
  await expect(input).toHaveValue('写到一半，暂不发送');
  expect((await request.delete(`${API_BASE}/assistant/development/agents/${agent.id}`, { headers: AUTH })).ok()).toBe(
    true,
  );
});

test('旧链接与 /agents 继续可用，实施前区分工作分支、目标和本轮交付', async ({ page, request, ownConversation }) => {
  const project = await createProject(request, null);
  const other = await createProject(request, null);
  const created = await request.post(`${API_BASE}/assistant/development/conversations`, {
    headers: AUTH,
    data: { projectId: project.id, kind: 'isolated', branch: 'fix/refund', agentId: 'plan' },
  });
  const c = assistantConversationSchema.parse(await created.json());
  ownConversation(c.id);
  await patchSettings(request, { 'ui.theme': 'dracula' });
  await page.setViewportSize({ width: 1100, height: 810 });
  await page.goto(`/?conversation=${c.id}`);
  const input = page.getByRole('textbox', { name: '告诉助手，或开始任务' });
  const dialog = page.getByRole('dialog');
  const location = page.getByRole('button', { name: /^当前工作环境/ });
  await expect(location).toContainText('先规划');
  await expect(location).toContainText('fix/refund');
  await input.fill('/agents');
  await page.getByRole('option', { name: /切换开发角色/ }).click();
  await expect(dialog).toContainText('选择开发 Agent');
  await page.keyboard.press('Escape');
  const queued = await request.post(`${API_BASE}/dev/fake-opencode/scripts`, {
    headers: AUTH,
    data: {
      match: { agent: 'aw-development-plan', directory: workspace(c).directory },
      steps: [{ type: 'text', text: '先核对退款精度，再补回归测试。' }],
    },
  });
  expect(queued.ok()).toBe(true);
  await input.fill('先规划退款修改');
  await input.press('Enter');
  const implement = page.getByRole('button', { name: '按计划实施' });
  await implement.click();
  await expect(dialog).toContainText(workspace(c).directory);
  await dialog.getByLabel('验证通过后').selectOption('mergePush');
  await dialog.getByLabel('合并到分支').fill('fix/refund');
  await expect(dialog.getByRole('button', { name: '确认切换到 Build 并实施' })).toBeDisabled();
  await dialog.getByLabel('合并到分支').fill('release');
  await expect(dialog).toContainText('fix/refund → 本地 release → origin/release');
  await expect(dialog.getByRole('button', { name: '确认切换到 Build 并实施' })).toBeEnabled();
  await checkDialog(page, 'delivery-dark.png', '确认切换到 Build 并实施</button>');
  await page.keyboard.press('Escape');
  await implement.click();
  await expect(dialog.getByLabel('验证通过后')).toHaveValue('local');
  await expect(dialog).not.toContainText('origin/release');
  await page.keyboard.press('Escape');
  git(workspace(c).directory, 'switch', '-q', '-c', 'fix/reviewed');
  await location.click();
  await expect(dialog).toContainText('fix/reviewed');
  await page.keyboard.press('Escape');
  await implement.click();
  await dialog.getByLabel('验证通过后').selectOption('push');
  await expect(dialog).toContainText('请切回工作区分支 fix/refund');
  await expect(dialog.getByRole('button', { name: '确认切换到 Build 并实施' })).toBeDisabled();
  await expect(dialog).not.toContainText('origin/fix/reviewed');
  await page.keyboard.press('Escape');
  git(workspace(c).directory, 'switch', '-q', '--detach');
  await implement.click();
  await dialog.getByLabel('验证通过后').selectOption('push');
  await expect(dialog).toContainText('请切回工作区分支 fix/refund');
  await expect(dialog.getByRole('button', { name: '确认切换到 Build 并实施' })).toBeDisabled();
  await dialog.getByLabel('验证通过后').selectOption('local');
  await expect(dialog.getByRole('button', { name: '确认切换到 Build 并实施' })).toBeDisabled();
  await page.keyboard.press('Escape');
  await location.click();
  await expect(dialog).toContainText('请切回工作区分支 fix/refund');
  await dialog.getByRole('button', { name: '调整工作区' }).click();
  const preview = dialog.getByRole('checkbox', { name: '带入以下对话摘录' });
  await preview.check();
  await dialog.getByRole('combobox', { name: '工作方式' }).selectOption('build');
  await dialog.getByRole('combobox', { name: '模型偏好' }).selectOption('opencode/fake-model');
  await dialog.getByRole('combobox', { name: '项目', exact: true }).selectOption(other.id);
  await expect(dialog).toContainText(other.repoPath);
  await expect(preview).not.toBeChecked();
  await expect(dialog.getByRole('combobox', { name: '工作方式' })).toHaveValue('plan');
  await expect(dialog.getByRole('combobox', { name: '模型偏好' })).toHaveValue('');
  await page.keyboard.press('Escape');
  const latest = assistantConversationSchema.parse(
    await (await request.get(`${API_BASE}/assistant/conversations/${c.id}`, { headers: AUTH })).json(),
  );
  expect(latest.agent?.role).toBe('plan');
  expect(latest.usage.turns).toBe(1);
});

test('主目录占用汇总同项目直接工作区，排除独立目录', async ({ page, request, ownConversation }) => {
  const project = await createProject(request, null);
  const open = async (kind: 'direct' | 'isolated', title: string) => {
    const response = await request.post(`${API_BASE}/assistant/development/conversations`, {
      headers: AUTH,
      data: { projectId: project.id, kind, agentId: 'readonly' },
    });
    const c = assistantConversationSchema.parse(await response.json());
    ownConversation(c.id);
    const named = await request.patch(`${API_BASE}/assistant/conversations/${c.id}`, {
      headers: AUTH,
      data: { title },
    });
    expect(named.ok()).toBe(true);
    return c;
  };
  const current = await open('direct', '当前核对');
  const shared = await open('direct', '同时核对账单');
  const isolated = await open('isolated', '单独修复');
  expect(workspace(current).directory).toBe(workspace(shared).directory);
  expect(workspace(current).directory).not.toBe(workspace(isolated).directory);
  await page.goto(`/?conversation=${current.id}`);
  await page.getByRole('button', { name: /^当前工作环境/ }).click();
  const dialog = page.getByRole('dialog', { name: '当前工作环境' });
  await expect(dialog).toContainText('另有 1 个对话使用此目录');
  await expect(dialog).toContainText('同时核对账单');
  await expect(dialog).not.toContainText('单独修复');
  await page.keyboard.press('Escape');
});

test('跟随角色时先处理过期模型和档位，覆盖后不改角色偏好', async ({ page, request, ownConversation }) => {
  const project = await createProject(request, null);
  const save = async (name: string, model: string, variant: string | null) => {
    const saved = await request.post(`${API_BASE}/assistant/development/agents`, {
      headers: AUTH,
      data: {
        name,
        projectId: project.id,
        role: 'readonly',
        description: '审阅',
        prompt: '',
        modelPreference: { model, variant },
      },
    });
    await expect(saved).toBeOK();
    return developmentAgentSchema.parse(await saved.json());
  };
  const missing = await save('旧模型', 'opencode/retired', null);
  const changed = await save('旧档位', 'opencode/fake-model', 'retired');
  await page.goto(`/?assistantProjectId=${project.id}`);
  await page.getByRole('button', { name: '添加资料与上下文' }).click();
  await page.getByRole('menuitem', { name: '转到项目开发' }).click();
  const dialog = page.getByRole('dialog');
  const roles = dialog.getByRole('combobox', { name: '工作方式' });
  const button = dialog.getByRole('button', { name: '新建开发对话', exact: true });
  await roles.selectOption(missing.id);
  await expect(dialog.getByRole('status').filter({ hasText: 'opencode/retired' })).toContainText('已不可用');
  await expect(button).toBeDisabled();
  await roles.selectOption(changed.id);
  await expect(dialog).toContainText('原推理档位 retired 已不可用');
  await expect(button).toBeDisabled();
  await dialog.getByRole('button', { name: '改用模型默认推理档位' }).click();
  await expect(button).toBeEnabled();
  const created = page.waitForResponse(
    (r) => r.url().endsWith('/assistant/development/conversations') && r.request().method() === 'POST',
  );
  await button.click();
  const chat = assistantConversationSchema.parse(await (await created).json());
  ownConversation(chat.id);
  expect(chat.agent?.modelPreference).toEqual(changed.modelPreference);
  expect(chat.modelPreference).toEqual({ model: 'opencode/fake-model', variant: null });
});

test('主目录切换后按计划实施，真正交付到弹窗核对过的新分支', async ({ page, request, ownConversation }) => {
  const project = await createProject(request, null);
  const root = project.repoPath;
  const remote = join(root, '.git', 'test-origin.git');
  git(root, 'init', '--bare', remote);
  git(root, 'remote', 'add', 'origin', remote);
  const response = await request.post(`${API_BASE}/assistant/development/conversations`, {
    headers: AUTH,
    data: { projectId: project.id, kind: 'direct', agentId: 'plan' },
  });
  const chat = assistantConversationSchema.parse(await response.json());
  ownConversation(chat.id);
  // 脚本以创建时的会话目录路由，实际执行角色另核对本轮快照。
  const queue = async (steps: unknown[]) => {
    await expect(
      await request.post(`${API_BASE}/dev/fake-opencode/scripts`, {
        headers: AUTH,
        data: { match: { directory: workspace(chat).directory }, steps },
      }),
    ).toBeOK();
  };
  await queue([{ type: 'text', text: '按要求推送工作分支。' }]);
  await page.goto(`/?conversation=${chat.id}`);
  const input = page.getByRole('textbox', { name: '告诉助手，或开始任务' });
  await input.fill('制定交付计划');
  await input.press('Enter');
  const implement = page.getByRole('button', { name: '按计划实施' });
  await expect(implement).toBeVisible();
  git(root, 'switch', '-c', 'reviewed');
  const commit = git(root, 'rev-parse', 'HEAD');
  await implement.click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('验证通过后').selectOption('push');
  await expect(dialog).toContainText('reviewed → origin/reviewed');
  await expect(dialog).toContainText(`HEAD（当前提交） ${commit.slice(0, 10)}`);
  await expect(dialog.getByTitle(commit)).toHaveText(commit.slice(0, 10));
  await queue([deferredAppTool('git_push', { branch: 'reviewed' }), { type: 'text', text: '本轮交付结束' }]);
  await dialog.getByRole('button', { name: '确认切换到 Build 并实施' }).click();
  await expect(page.getByText('本轮交付结束', { exact: true })).toBeVisible();
  const latest = assistantConversationSchema.parse(
    await (await request.get(`${API_BASE}/assistant/conversations/${chat.id}`, { headers: AUTH })).json(),
  );
  expect(latest.usage.latest?.agent?.role).toBe('build');
  expect(git(remote, 'for-each-ref', '--format=%(refname:short) %(objectname)', 'refs/heads')).toBe(
    `reviewed ${commit}`,
  );
  expect(git(root, 'status', '--porcelain')).toBe('');
  await expect(page.getByTestId('confirmation-card')).toHaveCount(0);
});
