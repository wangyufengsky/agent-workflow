import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  DesignSectionKind,
  DesignStalenessState,
  DesignStatus,
  ErrorCode,
  GitFindingStatus,
  GitReviewTarget,
  getDesignOp,
  MCP_APP_CALL,
  MCP_ASSISTANT_TOOL_PREFIX,
  McpToolName,
  OPENCODE_AGENT_NAME,
} from '@aw/shared';
import { type APIRequestContext, expect, type Locator } from '@playwright/test';
import { test } from './assistant-fixtures.ts';
import { API_BASE, AUTH } from './env.ts';
import { appTool, createProject, deferredAppTool, git, patchSettings, queueAssistantTurn } from './helpers.ts';

const sourcePath = 'fees.ts';
const sectionTitle = '清分计费';

async function prepareDesign(request: APIRequestContext) {
  const project = await createProject(request, null);
  writeFileSync(join(project.repoPath, sourcePath), 'export const fee = 1;\n');
  git(project.repoPath, 'add', sourcePath);
  git(project.repoPath, 'commit', '-m', 'Record initial fee');
  const from = git(project.repoPath, 'rev-parse', 'HEAD');

  const created = await request.post(`${API_BASE}/designs`, {
    headers: AUTH,
    data: { projectId: project.id, aiReviewEnabled: false },
  });
  await expect(created).toBeOK();
  const { id, title } = getDesignOp.output.parse(await created.json());
  const url = `${API_BASE}/designs/${id}`;
  const outline = await request.put(`${url}/outline`, {
    headers: AUTH,
    data: {
      sections: [{ kind: DesignSectionKind.Module, title: sectionTitle, scopePaths: [sourcePath], selected: true }],
    },
  });
  await expect(outline).toBeOK();
  const [section] = getDesignOp.output.parse(await outline.json()).sections;
  if (section === undefined) throw new Error('Missing fee section');
  await expect(
    await request.post(`${API_BASE}/dev/fake-opencode/scripts`, {
      headers: AUTH,
      data: {
        match: { title, agent: OPENCODE_AGENT_NAME.designer },
        steps: [
          {
            type: 'callTool',
            name: McpToolName.SubmitDesignSection,
            args: {
              sectionId: section.id,
              summary: '每笔交易收取固定手续费。',
              blocks: [{ type: 'markdown', markdown: '每笔交易收取固定手续费。' }],
              files: [{ relPath: sourcePath, responsibility: '计算手续费', symbols: [] }],
              diagrams: [],
            },
          },
        ],
      },
    }),
  ).toBeOK();
  await expect(await request.post(`${url}/generate`, { headers: AUTH, data: {} })).toBeOK();
  const readDesign = async () => {
    const response = await request.get(url, { headers: AUTH });
    await expect(response).toBeOK();
    return getDesignOp.output.parse(await response.json());
  };
  await expect.poll(async () => (await readDesign()).status).toBe(DesignStatus.Ready);

  writeFileSync(join(project.repoPath, sourcePath), 'export const fee = 2;\n');
  git(project.repoPath, 'add', sourcePath);
  git(project.repoPath, 'commit', '-m', 'Adjust fee');
  return { project, id, section, from, to: git(project.repoPath, 'rev-parse', 'HEAD'), readDesign };
}

test('助手直接快查项目设计，版本对比和增量更新须确认，人工问题处置不可调用', async ({ page, request }) => {
  await patchSettings(request, { 'ui.theme': 'codex', 'assistant.alwaysAllow': [] });
  const { project, id, section, from, to, readDesign } = await prepareDesign(request);
  await page.goto(`/?projectId=${project.id}`);
  const input = page.getByRole('textbox', { name: '告诉助手，或开始任务' });
  const stream = page.getByTestId('home-messages');
  const actions = stream.getByTestId('assistant-action');
  const cards = stream.getByTestId('confirmation-card');
  const ask = async (question: string) => {
    await input.fill(question);
    await input.press('ControlOrMeta+Enter');
  };

  await queueAssistantTurn(request, [
    deferredAppTool('designs_staleness', { id }),
    deferredAppTool('designs_lookupImpact', { id, paths: [sourcePath] }),
  ]);
  await ask('设计过期了吗？手续费文件的改动会影响什么？');

  // 操作卡可能在消息区边缘。先移到可读位置，再核实用户确实展开了输出。
  async function openOutput(action: Locator): Promise<unknown> {
    const summary = action.locator('summary');
    await summary.evaluate((element) => element.scrollIntoView({ block: 'center' }));
    await summary.click();
    await expect(action).toHaveJSProperty('open', true);
    const output = action.locator('pre').last();
    await expect(output).toBeVisible();
    return JSON.parse(await output.innerText());
  }

  const staleness = actions.filter({ hasText: '检查项目设计是否过期' });
  await expect(staleness).toHaveAttribute('data-state', 'done');
  expect(await openOutput(staleness)).toMatchObject({
    state: DesignStalenessState.Stale,
    baseSha: from,
    headSha: to,
    changedFilesCount: 1,
    affectedSectionIds: [section.id],
  });
  const impact = actions.filter({ hasText: '按路径查询设计影响' });
  await expect(impact).toHaveAttribute('data-state', 'done');
  expect(await openOutput(impact)).toMatchObject({
    designId: id,
    snapshotSha: from,
    candidates: expect.arrayContaining([expect.objectContaining({ title: sectionTitle })]),
    uncoveredPaths: [],
  });
  await expect(cards).toHaveCount(0);

  const disposition = { reviewId: 'review', findingId: 'finding', status: GitFindingStatus.Accepted };
  await queueAssistantTurn(request, [
    appTool(MCP_APP_CALL, {
      name: 'gitReviews_start',
      args: { id: project.id, target: { kind: GitReviewTarget.Compare, from, to } },
    }),
    deferredAppTool('designs_incrementalUpdate', { id, sectionIds: [section.id] }),
    appTool('gitReviews_updateFindingStatus', disposition),
    appTool(MCP_APP_CALL, { name: 'gitReviews_updateFindingStatus', args: disposition }),
  ]);
  await ask('比较这两个版本，增量更新受影响的设计章节，并把代码问题标为已接受。');

  for (const title of ['AI 审查', '按变更增量更新项目设计']) {
    const card = cards.filter({ hasText: title });
    await expect(card).toContainText('等待确认');
    await expect(card.getByRole('button', { name: '确认', exact: true })).toBeEnabled();
  }
  const comparison = cards.filter({ hasText: 'AI 审查' });
  for (const text of ['比较两个版本', from.slice(0, 12), to.slice(0, 12)]) await expect(comparison).toContainText(text);
  await expect(comparison).not.toContainText(/项目主目录|检出分支|共同祖先/);
  await expect(comparison.locator('pre')).toHaveCount(0);
  const denied = actions.filter({ hasText: `${MCP_ASSISTANT_TOOL_PREFIX}gitReviews_updateFindingStatus` });
  await expect(denied).toHaveAttribute('data-state', 'failed');
  expect(await openOutput(denied)).toMatchObject({
    code: ErrorCode.NotFound,
    message: 'Unknown tool gitReviews_updateFindingStatus',
  });
  await denied.locator('summary').press('Enter');
  await expect(denied).toHaveJSProperty('open', false);
  await denied.locator('summary').press('Enter');
  await expect(denied.locator('pre').last()).toBeVisible();
  const blocked = actions.filter({ hasText: MCP_ASSISTANT_TOOL_PREFIX + MCP_APP_CALL });
  await expect(blocked).toHaveAttribute('data-state', 'failed');
  expect(await openOutput(blocked)).toMatchObject({
    code: ErrorCode.McpToolNotAllowed,
  });
  await expect(blocked).not.toContainText(/inputSchema|gitReviews_updateFindingStatus/);
  await expect(cards).toHaveCount(2);

  const reviews = await request.get(`${API_BASE}/projects/${project.id}/git/reviews`, { headers: AUTH });
  await expect(reviews).toBeOK();
  expect(await reviews.json()).toMatchObject({ items: [] });
  expect(await readDesign()).toMatchObject({
    status: DesignStatus.Ready,
    sourceSnapshot: { commitSha: from },
  });
});
