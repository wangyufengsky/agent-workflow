import { mkdir, mkdtemp, readFile, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { skillCatalogSchema } from '@aw/shared';
import { expect } from '@playwright/test';
import { test } from './assistant-fixtures.ts';
import { API_BASE, AUTH } from './env.ts';
import {
  createProject,
  deferredAppTool,
  passReview,
  patchSettings,
  queueAssistantTurn,
  queueTurn,
  startTask,
  submitResult,
  TASK_RUN_TIMEOUT_MS,
} from './helpers.ts';

const source = (name: string, body: string) => `---\nname: ${name}\ndescription: 汇报制作约定\n---\n\n${body}`;

test('新建和导入 Skill，按项目和角色授权，在助手里选用并保存提炼草稿', async ({ page, request }, info) => {
  await patchSettings(request, { 'ui.theme': 'codex' });
  const project = await createProject(request, null);
  await page.goto('/settings');
  await expect(page.getByRole('heading', { name: '我的 Skill', exact: true })).toHaveCount(0);
  await page
    .getByRole('navigation', { name: 'Agent Workflow' })
    .getByRole('button', { name: '更多', exact: true })
    .click();
  await page.getByRole('navigation').getByRole('link', { name: '我的 Skill', exact: true }).click();
  await expect(page).toHaveURL(/\/skills$/);
  const library = page.locator('#my-skills');
  await library.getByRole('button', { name: /^内置 \d+$/ }).click();
  await library.getByRole('searchbox', { name: '搜索 Skill' }).fill('aw-page-check');
  const details = library.getByRole('complementary', { name: 'Skill 详情' });
  await expect(details.getByText('开发工程师', { exact: true })).toBeVisible();
  await expect(details.getByText('测试工程师', { exact: true })).toBeVisible();
  await expect(details.getByText('评审员', { exact: true })).toBeVisible();
  await details.getByRole('tab', { name: 'SKILL.md' }).click();
  await expect(details.locator('pre')).toContainText('name: aw-page-check');
  await expect(details.getByRole('button', { name: '编辑正文' })).toHaveCount(0);

  const audience = library.getByRole('combobox', { name: '按使用对象筛选' });
  await library.getByRole('searchbox', { name: '搜索 Skill' }).fill('');
  await audience.selectOption({ label: 'Git 工作台代码审查' });
  await library.getByRole('button', { name: /^代码审查/ }).click();
  await expect(details.getByRole('heading', { name: '代码审查', exact: true })).toBeVisible();
  await expect(details.getByText('Git 工作台代码审查', { exact: true })).toBeVisible();
  await expect(details.getByText('评审员', { exact: true })).toBeVisible();
  await details.getByRole('tab', { name: 'SKILL.md' }).click();
  await expect(details.locator('pre')).toContainText('name: aw-code-review');
  await audience.selectOption({ label: '应用助手' });
  await expect(library.getByRole('button', { name: /任务验收与交付/ })).toBeVisible();
  await expect(library.getByRole('button', { name: /后端开发与接口交接/ })).toHaveCount(0);
  await audience.selectOption({ label: '测试工程师' });
  await expect(library.getByRole('button', { name: /后端开发与接口交接/ })).toBeVisible();
  await library.getByRole('button', { name: /图片与截图识别/ }).click();
  await expect(details.getByRole('heading', { name: '图片与截图识别', exact: true })).toBeVisible();
  await expect(details.getByText('应用助手', { exact: true })).toBeVisible();
  await expect(details.getByText('测试工程师', { exact: true })).toBeVisible();
  await audience.selectOption('');

  await library.getByRole('button', { name: /页面检查/ }).click();
  await expect(details.getByRole('heading', { name: '页面检查', exact: true })).toBeInViewport();
  await expect(library.getByRole('button', { name: '新建 Skill' })).toBeInViewport();
  await library.getByRole('button', { name: '新建 Skill' }).click();
  const editor = page.getByRole('dialog');
  await editor.getByLabel('SKILL.md', { exact: true }).fill(source('weekly-report-e2e', '先展示已核验的数字。'));
  await editor.getByRole('button', { name: '保存 Skill' }).click();
  await expect(library.getByRole('button', { name: /weekly-report-e2e/ })).toBeVisible();

  const file = page.waitForEvent('filechooser');
  await library.getByRole('button', { name: '导入 SKILL.md' }).click();
  await (await file).setFiles({
    name: 'SKILL.md',
    mimeType: 'text/markdown',
    buffer: Buffer.from(source('sheet-review-e2e', '检查表头和空行。')),
  });
  await expect(editor.getByLabel('SKILL.md', { exact: true })).toHaveValue(/sheet-review-e2e/);
  await editor.getByRole('button', { name: '保存 Skill' }).click();
  await expect(library.getByRole('button', { name: /sheet-review-e2e/ })).toBeVisible();

  await library.getByRole('button', { name: /weekly-report-e2e/ }).click();
  await details.getByRole('button', { name: '编辑使用范围' }).click();
  await expect(editor.getByText(/当前步骤需要时才加载正文/)).toBeVisible();
  await editor.getByRole('checkbox', { name: '允许助手在对话中手动选用' }).uncheck();
  await editor.getByRole('button', { name: '添加角色授权' }).click();
  await expect(editor.getByRole('combobox', { name: '流程' })).toHaveCount(0);
  const projectPicker = editor.getByRole('combobox', { name: '项目', exact: true });
  await projectPicker.selectOption({ label: '所有项目' });
  await expect(editor.getByRole('button', { name: '保存 Skill' })).toBeDisabled();
  const firstRow = editor.getByRole('group', { name: '任务角色' }).getByRole('checkbox');
  const positions = await firstRow.evaluateAll((inputs) =>
    inputs.slice(0, 2).map((input) => input.getBoundingClientRect().top),
  );
  expect(positions).toHaveLength(2);
  expect(positions[0]).toBe(positions[1]);
  await editor.getByRole('checkbox', { name: '评审员', exact: true }).check();
  await expect(editor.getByRole('button', { name: '保存 Skill' })).toBeInViewport({ ratio: 1 });
  await editor.screenshot({ path: info.outputPath('roles-light.png'), animations: 'disabled' });
  await editor.getByRole('button', { name: '保存 Skill' }).click();
  await expect(details.getByText('未在助手中启用。')).toBeVisible();
  await expect(details.getByText('评审员', { exact: true })).toBeVisible();
  await library.getByRole('combobox', { name: '按使用对象筛选' }).selectOption({ label: '评审员' });
  await expect(library.getByRole('button', { name: /weekly-report-e2e/ })).toBeVisible();
  await expect(library.getByRole('button', { name: /sheet-review-e2e/ })).toHaveCount(0);
  await page.goto('/projects/' + project.id);
  await page.getByRole('button', { name: '编辑 weekly-report-e2e 的使用范围' }).click();
  await expect(editor.getByRole('checkbox', { name: '评审员', exact: true })).toBeChecked();
  await expect(projectPicker.locator('option:checked')).toHaveText('所有项目');
  await patchSettings(request, { 'ui.theme': 'default' });
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'default');
  await editor.screenshot({ path: info.outputPath('roles-dark.png'), animations: 'disabled' });
  await patchSettings(request, { 'ui.theme': 'codex' });
  await projectPicker.selectOption(project.id);
  await editor.getByRole('button', { name: '保存 Skill' }).click();
  await expect(editor).toBeHidden();
  await expect(page.getByText(project.name + ' · 评审员')).toBeVisible();
  await page.goto(`/?projectId=${project.id}&workflow=feature`);
  await expect(page.getByText('任务可用的 Skill')).toBeVisible();
  await expect(page.getByText('weekly-report-e2e · v1', { exact: true })).toBeVisible();

  await queueAssistantTurn(request, [{ type: 'text', text: '已按约定整理。' }]);
  await page.goto('/');
  const input = page.getByLabel('告诉助手，或开始任务');
  await input.fill('/');
  await expect(page.getByRole('option', { name: /weekly-report-e2e/ })).toHaveCount(0);
  await page.getByRole('option', { name: /sheet-review-e2e/ }).click();
  await input.fill('整理这次表格检查的复盘 /aw-office-docs');
  await expect(page.getByRole('option', { name: /Word 与 Excel/ })).toBeVisible();
  await input.press('Enter');
  await expect(input).toHaveValue('整理这次表格检查的复盘 ');
  await input.press('ControlOrMeta+Enter');
  const messages = page.getByTestId('home-messages');
  await expect(messages).toContainText('sheet-review-e2e · v1');
  await expect(messages).toContainText('aw-office-docs · v1');
  await expect(messages.getByRole('button', { name: 'aw-office-docs · v1' })).toHaveCount(0);
  await expect(messages).toContainText('已按约定整理。');

  await queueAssistantTurn(request, [
    deferredAppTool('open_form', {
      form: 'skills.create',
      values: { source: source('draft-report-e2e', '先核对表头。') },
    }),
  ]);
  await input.fill('打开整理好的 Skill 草稿');
  await input.press('ControlOrMeta+Enter');
  await expect(editor.getByRole('heading', { name: '助手拟好的 Skill' })).toBeVisible();
  await editor.getByLabel('SKILL.md', { exact: true }).fill(source('draft-report-e2e', '检查表头后逐列核对数据类型。'));
  await editor.getByRole('button', { name: '保存 Skill' }).click();
  await expect(page).toHaveURL(/\/skills$/);
  await expect(library.getByRole('button', { name: /draft-report-e2e/ })).toBeVisible();
});

test('修改助手开关保留旧流程限制，主动改为跨流程授权时必须选角色', async ({ page, request }) => {
  const project = await createProject(request, null);
  const name = 'legacy-scope-e2e';
  const created = await request.post(API_BASE + '/skills', {
    headers: AUTH,
    data: { source: source(name, '按原流程执行。') },
  });
  expect(created.status()).toBe(201);
  const { id }: { id: string } = await created.json();
  const bound = await request.put(`${API_BASE}/projects/${project.id}/skill-bindings/feature`, {
    headers: AUTH,
    data: { skillIds: [id] },
  });
  expect(bound.status()).toBe(200);
  const bindings = async () => {
    const data = await request.get(API_BASE + '/skills/catalog', { headers: AUTH });
    return skillCatalogSchema.parse(await data.json()).scopes.find((s) => s.id === id)?.bindings;
  };
  await page.goto('/skills');
  await page.getByRole('button', { name: new RegExp(name) }).click();
  const edit = page.getByRole('button', { name: '编辑使用范围' });
  const editor = page.getByRole('dialog');
  const save = editor.getByRole('button', { name: '保存 Skill' });
  await edit.click();
  await editor.getByRole('checkbox', { name: '允许助手在对话中手动选用' }).uncheck();
  await save.click();
  await expect(editor).toBeHidden();
  expect(await bindings()).toEqual([{ projectId: project.id, workflowKey: 'feature', roleIds: null }]);
  await edit.click();
  await editor.getByRole('button', { name: '改为跨流程授权' }).click();
  await expect(editor.getByRole('combobox', { name: '项目' })).toHaveValue(project.id);
  await expect(save).toBeDisabled();
  await editor.getByRole('checkbox', { name: '开发工程师' }).check();
  await save.click();
  await expect(editor).toBeHidden();
  expect(await bindings()).toEqual([{ projectId: project.id, roleIds: [expect.any(String)] }]);
});

test('超限 ZIP 提示实际大小和上限', async ({ page }) => {
  const dir = await mkdtemp(join(tmpdir(), 'aw-skill-'));
  const archive = join(dir, 'large.zip');
  await writeFile(archive, '');
  await truncate(archive, 129 * 1024 * 1024);
  await page.goto('/skills');
  const library = page.locator('#my-skills');
  await library.getByLabel('导入 ZIP').setInputFiles(archive);
  await expect(library.getByRole('alert')).toContainText(/large\.zip.*129 MiB.*128 MiB/);
});

test('保存后在长列表中显示新技能', async ({ page, request }) => {
  const ids: string[] = [];
  try {
    for (let i = 0; i < 16; i++) {
      const created = await request.post(API_BASE + '/skills', {
        headers: AUTH,
        data: { source: source('catalog-example-' + i, '核对表格。') },
      });
      expect(created.status()).toBe(201);
      ids.push((await created.json()).id);
    }
    await page.goto('/skills');
    const library = page.locator('#my-skills');
    const name = 'report-converter-e2e';
    const folder = await mkdtemp(join(tmpdir(), 'aw-skill-'));
    await mkdir(join(folder, 'lib'), { recursive: true });
    await writeFile(join(folder, 'SKILL.md'), source(name, '转换报表。'));
    await writeFile(join(folder, 'lib', 'converter.jar'), Buffer.from([0, 255]));
    await library.getByLabel('导入文件夹').setInputFiles(folder);
    const saved = page.waitForResponse((r) => r.url() === API_BASE + '/skills' && r.request().method() === 'POST');
    await page.getByRole('dialog').getByRole('button', { name: '保存 Skill' }).click();
    ids.push((await (await saved).json()).id);
    await expect(library.getByRole('alert')).toHaveCount(0);
    const row = library.getByRole('button', { name: new RegExp(name) });
    await expect(row).toHaveAttribute('aria-pressed', 'true');
    await expect(row).toBeInViewport();
    await expect(page.getByRole('status').getByText('已保存 report-converter-e2e · v1')).toBeVisible();
  } finally {
    for (const id of ids) await request.delete(API_BASE + '/skills/' + id, { headers: AUTH });
  }
});

test('文件夹导入可取消，编辑引用文件后可回看原版并下载二进制模板', async ({ page, request }) => {
  const project = await createProject(request, null);
  const dir = join(project.repoPath, '资料包');
  const name = 'directory-example-e2e';
  const bytes = Buffer.from([0, 255, 17, 201]);
  await mkdir(join(dir, 'references'), { recursive: true });
  await mkdir(join(dir, 'assets'));
  await writeFile(join(dir, 'SKILL.md'), source(name, '检查本地模板。'));
  await writeFile(join(dir, 'references', '写作 指南.md'), '初始约定');
  await writeFile(join(dir, 'assets', '模板.bin'), bytes);
  await page.goto('/skills');
  const library = page.locator('#my-skills');
  const editor = page.getByRole('dialog');
  const bad = page.waitForEvent('filechooser');
  await library.getByRole('button', { name: '导入 ZIP' }).click();
  await (await bad).setFiles({ name: 'broken.zip', mimeType: 'application/zip', buffer: Buffer.from('not a zip') });
  await expect(library.getByText(/broken\.zip.*无法解压 ZIP/)).toBeVisible();
  const open = async () => {
    const chooser = page.waitForEvent('filechooser');
    await library.getByRole('button', { name: '导入文件夹' }).click();
    await (await chooser).setFiles(dir);
    await expect(editor.getByLabel('SKILL.md', { exact: true })).toHaveValue(source(name, '检查本地模板。'));
  };
  await open();
  await editor.getByRole('button', { name: '取消' }).click();
  await expect(library.getByRole('button', { name: new RegExp(name) })).toHaveCount(0);
  await open();
  await editor.getByRole('button', { name: '保存 Skill' }).click();
  const details = library.getByRole('complementary', { name: 'Skill 详情' });
  await expect(details.getByRole('heading', { name, exact: true })).toBeVisible();
  await details.getByRole('tab', { name: '文件 · 版本' }).click();
  await details.getByRole('button', { name: '编辑文件' }).click();
  await editor.getByRole('button', { name: '写作 指南.md' }).click();
  await editor.getByLabel('references/写作 指南.md').fill('修订的约定');
  await editor.getByRole('button', { name: '保存 Skill' }).click();
  const version = details.getByRole('combobox', { name: '查看版本' });
  await expect(version).toHaveValue('2');
  await details.getByRole('button', { name: '写作 指南.md' }).click();
  await expect(details.getByText('修订的约定')).toBeVisible();
  await version.selectOption('1');
  await details.getByRole('button', { name: '写作 指南.md' }).click();
  await expect(details.getByText('初始约定')).toBeVisible();
  await details.getByRole('button', { name: '模板.bin' }).click();
  const download = page.waitForEvent('download');
  await details.getByRole('button', { name: '下载文件' }).click();
  expect(await readFile(await (await download).path())).toEqual(bytes);
  await open();
  await expect(editor.getByText(/库里已有 directory-example-e2e · v2/)).toBeVisible();
  await editor.getByRole('button', { name: '更新已有 Skill' }).click();
  await expect(version).toHaveValue('3');
  await details.getByRole('button', { name: '写作 指南.md' }).click();
  await expect(details.getByText('初始约定')).toBeVisible();
});

test('发现项目 Skill、添加与删除资源、取消草稿并按项目启用自动选用', async ({ page, request }) => {
  const project = await createProject(request, null);
  const dir = join(project.repoPath, '.opencode', 'skill', 'team', 'project-tool');
  const name = 'project-tool-e2e';
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'SKILL.md'), source(name, '整理模板。'));
  await writeFile(join(dir, '旧文件.txt'), '暂存');
  const broken = join(project.repoPath, '.opencode', 'skill', 'team', 'broken');
  await mkdir(broken);
  await writeFile(join(broken, 'SKILL.md'), '---\nname: [\n---\n正文');
  await page.goto('/skills');
  const library = page.locator('#my-skills');
  const editor = page.getByRole('dialog');
  await library.getByRole('button', { name: '发现本机 Skill' }).click();
  await editor.getByRole('combobox', { name: '查找位置' }).selectOption(project.id);
  await expect(editor.getByText(name, { exact: true })).toBeVisible();
  await expect(editor.getByText(/team\/broken\/SKILL.md.*YAML 格式有误/)).toBeVisible();
  await editor.getByRole('button', { name: '预览并编辑' }).click();
  await editor.getByRole('button', { name: '旧文件.txt' }).click();
  await editor.getByRole('button', { name: '移除文件' }).click();
  await editor.getByRole('button', { name: '添加文件' }).click();
  await editor.getByLabel('新文件路径').fill('scripts/report.py');
  await editor.getByRole('button', { name: '新建文本' }).click();
  await editor.getByLabel('scripts/report.py').fill('print("ok")');
  await editor.getByRole('button', { name: '保存 Skill' }).click();
  const details = library.getByRole('complementary', { name: 'Skill 详情' });
  await expect(details.getByRole('heading', { name, exact: true })).toBeVisible();
  await expect(details.getByText(/仅适用于/)).toContainText(project.name);
  await details.getByRole('button', { name: '编辑使用范围' }).click();
  await expect(editor.getByText(/本机用户权限/)).toBeVisible();
  await editor.getByRole('button', { name: '添加角色授权' }).click();
  const projectPicker = editor.getByRole('combobox', { name: '项目', exact: true });
  await expect(projectPicker).toHaveValue(project.id);
  await expect(projectPicker.getByRole('option', { name: '所有项目' })).toHaveCount(0);
  await editor.getByRole('checkbox', { name: '开发工程师', exact: true }).check();
  await editor.getByRole('checkbox', { name: '允许助手按需自动加载' }).check();
  await editor.getByRole('button', { name: '保存 Skill' }).click();
  await expect(details.getByText('助手可根据需要自动加载。')).toBeVisible();
  await details.getByRole('tab', { name: '文件 · 版本' }).click();
  await details.getByRole('button', { name: '编辑文件' }).click();
  await editor.getByRole('button', { name: 'report.py' }).click();
  await editor.getByRole('button', { name: '移除文件' }).click();
  await editor.getByRole('button', { name: '取消' }).click();
  await details.getByRole('button', { name: 'report.py' }).click();
  await expect(details.getByText('print("ok")')).toBeVisible();
  await expect(details.getByRole('button', { name: '旧文件.txt' })).toHaveCount(0);
  await expect(details.getByRole('combobox', { name: '查看版本' })).toHaveValue('1');
});

test('选用后改版并删除，重载助手消息仍能查看原版正文和文件', async ({ page, request }) => {
  const name = 'archived-skill-e2e';
  const files = [{ path: 'references/模板.txt', data: Buffer.from('初版模板').toString('base64') }];
  const created = await request.post(`${API_BASE}/skills`, {
    headers: AUTH,
    data: { source: source(name, '只使用原版模板。'), files },
  });
  expect(created.status()).toBe(201);
  const { id }: { id: string } = await created.json();
  await queueAssistantTurn(request, [{ type: 'text', text: '已使用原版模板。' }]);
  await page.goto('/');
  const input = page.getByLabel('告诉助手，或开始任务');
  await input.fill('/' + name);
  await page.getByRole('option', { name: new RegExp(name) }).click();
  await input.fill('请按模板填写');
  await input.press('ControlOrMeta+Enter');
  const messages = page.getByTestId('home-messages');
  await expect(messages).toContainText('已使用原版模板。');
  const url = `${API_BASE}/skills/${id}`;
  const updated = await request.put(url, { headers: AUTH, data: { source: source(name, '改用第二版。'), files: [] } });
  expect(updated.ok()).toBe(true);
  expect((await request.delete(url, { headers: AUTH })).status()).toBe(204);
  await page.reload();
  const title = `${name} · v1`;
  await messages.getByRole('button', { name: title, exact: true }).click();
  const viewer = page.getByRole('dialog', { name: title });
  await expect(viewer.locator('pre')).toContainText('只使用原版模板。');
  await expect(viewer.getByRole('textbox')).toHaveCount(0);
  await expect(viewer.getByRole('button', { name: '编辑文件' })).toHaveCount(0);
  await viewer.getByRole('button', { name: '模板.txt' }).click();
  await expect(viewer.locator('pre')).toHaveText('初版模板');
  await viewer.getByRole('button', { name: '关闭' }).click();
  await input.fill('/' + name);
  await expect(page.getByText('没有符合条件的 Skill。', { exact: true })).toBeVisible();
});

test('只勾选脱敏后的对话片段，生成多文件 Skill，编辑、删除文件后保存并导出 ZIP', async ({ page, request }) => {
  await patchSettings(request, { 'ui.theme': 'default' });
  await queueAssistantTurn(request, [{ type: 'text', text: '保留参考资料。' }]);
  await page.goto('/');
  const input = page.getByLabel('告诉助手，或开始任务');
  await input.fill('提炼核对方式 token=private-value /Users/alice/private/file');
  await input.press('ControlOrMeta+Enter');
  await expect(page.getByTestId('home-messages')).toContainText('保留参考资料。');
  await page.getByRole('button', { name: '切换对话' }).click();
  await page.getByRole('menuitem', { name: '提炼为 Skill' }).click();
  const editor = page.getByRole('dialog');
  const generate = editor.getByRole('button', { name: '生成多文件草稿' });
  await expect(generate).toBeDisabled();
  await editor.getByRole('checkbox', { name: '我的消息' }).check();
  const choice = editor.getByRole('textbox', { name: '我的消息' });
  await expect(choice).toHaveValue(/提炼核对方式/);
  await expect(choice).not.toHaveValue(/private-value|alice/);
  await choice.fill('提炼订单核对方式');
  await editor.getByText('检查即将发送的材料').click();
  await expect(editor.locator('pre')).toContainText('提炼订单核对方式');
  await expect(editor.locator('pre')).not.toContainText('保留参考资料。');
  const name = 'generated-report-e2e';
  const files = [
    { path: 'SKILL.md', content: source(name, '核对订单。') },
    { path: 'references/check.txt', content: '初稿' },
    { path: 'scripts/remove.cjs', content: 'throw new Error()' },
  ];
  const queued = await request.post(`${API_BASE}/dev/fake-opencode/scripts`, {
    headers: AUTH,
    data: { match: { agent: 'aw-document-processor' }, steps: [{ type: 'text', text: JSON.stringify({ files }) }] },
  });
  expect(queued.ok()).toBe(true);
  await generate.click();
  await expect(editor.getByRole('heading', { name: '助手拟好的 Skill' })).toBeVisible();
  await page.screenshot({ path: test.info().outputPath('skill-generation-dark.png'), animations: 'disabled' });
  await editor.getByRole('button', { name: 'check.txt' }).click();
  await editor.getByLabel('references/check.txt').fill('核对订单总金额');
  await editor.getByRole('button', { name: 'remove.cjs' }).click();
  await editor.getByRole('button', { name: '移除文件' }).click();
  await editor.getByRole('button', { name: '保存 Skill' }).click();
  await expect(page).toHaveURL(/\/skills$/);
  const library = page.locator('#my-skills');
  await library.getByRole('button', { name: new RegExp(name) }).click();
  const details = library.getByRole('complementary', { name: 'Skill 详情' });
  await details.getByRole('tab', { name: '文件 · 版本' }).click();
  await expect(details.getByRole('button', { name: 'remove.cjs' })).toHaveCount(0);
  await details.getByRole('button', { name: 'check.txt' }).click();
  await expect(details.getByText('核对订单总金额')).toBeVisible();
  const download = page.waitForEvent('download');
  await details.getByRole('button', { name: '导出 ZIP' }).click();
  const archive = await download;
  expect(archive.suggestedFilename()).toBe(`${name}-v1.zip`);
  const choose = page.waitForEvent('filechooser');
  await library.getByRole('button', { name: '导入 ZIP' }).click();
  await (await choose).setFiles({
    name: archive.suggestedFilename(),
    mimeType: 'application/zip',
    buffer: await readFile(await archive.path()),
  });
  await expect(editor.getByText(/库里已有 generated-report-e2e · v1/)).toBeVisible();
  await editor.getByRole('button', { name: 'check.txt' }).click();
  await editor.getByLabel('references/check.txt').fill('核对订单状态');
  await editor.getByText('修改 · references/check.txt').click();
  await expect(editor.getByText('核对订单总金额', { exact: true })).toBeVisible();
  await editor.getByRole('button', { name: '取消' }).click();
  await expect(details.getByRole('combobox', { name: '查看版本' })).toHaveValue('1');
  await patchSettings(request, { 'ui.theme': 'codex' });
});
test('从已交付任务只选所需步骤生成草稿，取消保留任务，不入库', async ({ page, request }) => {
  const project = await createProject(request, null);
  await queueTurn(request, project, { title: '定位根因' }, [submitResult('保留订单复核规则')]);
  await queueTurn(request, project, { title: '修复' }, [
    { type: 'edit', file: 'order.ts', content: 'export const total = 0;' },
    submitResult('订单复核完毕'),
  ]);
  await queueTurn(request, project, { agent: 'aw-reviewer' }, [passReview]);
  await startTask(page, project, '修 Bug', '修复订单为空时报错');
  await expect(page.getByTestId('result-card')).toBeVisible({ timeout: TASK_RUN_TIMEOUT_MS });
  await page.getByRole('button', { name: '提炼为 Skill' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('checkbox', { name: '定位根因', exact: true }).check();
  await dialog.getByText('检查即将发送的材料').click();
  await expect(dialog.locator('pre')).toContainText('保留订单复核规则');
  await expect(dialog.locator('pre')).not.toContainText('修复订单为空时报错');
  const name = 'discarded-task-e2e';
  const files = [
    { path: 'SKILL.md', content: source(name, '核对订单。') },
    { path: 'scripts/test.js', content: 'throw new Error()' },
  ];
  const queued = await request.post(`${API_BASE}/dev/fake-opencode/scripts`, {
    headers: AUTH,
    data: { match: { agent: 'aw-document-processor' }, steps: [{ type: 'text', text: JSON.stringify({ files }) }] },
  });
  expect(queued.ok()).toBe(true);
  await dialog.getByRole('button', { name: '生成多文件草稿' }).click();
  await expect(dialog.getByRole('button', { name: 'test.js' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).not.toBeVisible();
  await expect(page.getByTestId('result-card')).toBeVisible();
  await page.goto('/skills');
  await expect(page.locator('#my-skills').getByRole('button', { name: '新建 Skill' })).toBeVisible();
  await expect(page.locator('#my-skills').getByRole('button', { name: new RegExp(name) })).toHaveCount(0);
});
