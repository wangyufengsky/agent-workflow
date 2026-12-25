import { randomUUID } from 'node:crypto';
import { mkdir, rename } from 'node:fs/promises';
import {
  AssistantConfirmationStatus,
  AssistantPage,
  AssistantToolName,
  AttemptStatus,
  abortAssistantOp,
  cancelAssistantCallOp,
  confirmAssistantCallOp,
  createConversationOp,
  DevelopmentRole,
  DiffSide,
  delegateConversationOp,
  ErrorCode,
  GitReviewTarget,
  listConfirmationsOp,
  listDelegationsOp,
  listGitReviewsOp,
  MCP_APP_CALL,
  MCP_APP_TOOLS,
  MCP_ASSISTANT_TOOL_PREFIX,
  MCP_CALL_ARG,
  MCP_SESSION_ARG,
  McpToolName,
  OPENCODE_AGENT_NAME,
  readGitReviewEvidenceOp,
  releaseDevelopmentWorkspaceOp,
  sendAssistantMessageOp,
  startGitReviewOp,
  TranscriptEntryKind,
  updateConversationOp,
} from '@aw/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { threeCheckouts } from '../../../test/helpers/checkouts.ts';
import { callTool, connectMcp } from '../../../test/helpers/mcp.ts';

let t: TestApp;
beforeEach(async () => {
  t = await createTestApp();
});
afterEach(() => t.close());

const reviewer = { agent: OPENCODE_AGENT_NAME.code_reviewer };
const report = () => script().callTool(McpToolName.SubmitFindings, { summary: '证据已核实', findings: [] });
const describe = { action: 'describe', query: 'git-review' };
const worktree = { kind: GitReviewTarget.Worktree };
const message = (id: string) => ({ id, text: '检查已有记录', context: { page: AssistantPage.Home, params: {} } });

async function ask(id: string, behavior: ReturnType<typeof script>) {
  const index = t.fake.toolCalls.length;
  t.fake.enqueue(behavior);
  expect((await t.call(sendAssistantMessageOp, message(id))).status).toBe(200);
  await t.fake.settled();
  return t.fake.toolCalls.slice(index);
}

async function pending(id: string) {
  const cards = (await t.call(listConfirmationsOp, { id })).body.items.filter(
    (item) => item.status === AssistantConfirmationStatus.Pending,
  );
  expect(cards).toHaveLength(1);
  const card = cards[0];
  if (!card) throw new Error('Expected a review approval');
  expect(card.operationId).toBe(startGitReviewOp.id);
  return card;
}

it('P4 未绑定项目时仍可显式查设计，但没有项目专用检索与数据库调查的参数或操作', async () => {
  const general = (await t.call(createConversationOp, {})).body;
  const calls = await ask(
    general.id,
    script()
      .callAppTool(MCP_APP_TOOLS, { action: 'search', query: McpToolName.SearchDesigns })
      .callAppTool(MCP_APP_TOOLS, { action: 'describe', query: 'design-read' })
      .callAppTool(MCP_APP_TOOLS, { action: 'describe', query: 'data-investigation' })
      .callDeferredTool(McpToolName.SearchDesigns, { query: '退款' })
      .callDeferredTool(McpToolName.ReadDesignSection, {})
      .callDeferredTool('investigate_database', {}),
  );
  const denied = { isError: true, result: { code: ErrorCode.McpToolNotAllowed } };
  expect(calls).toMatchObject([
    { isError: false, result: { items: [] } },
    { isError: false, result: { tools: [{ name: 'designs_list' }, { name: 'designs_get' }] } },
    denied,
    denied,
    denied,
    denied,
  ]);
  expect(JSON.stringify(calls.map(({ result }) => result))).not.toMatch(
    /search_designs|read_design_section|investigate_database/,
  );
  expect(JSON.stringify(calls.slice(2).map(({ result }) => result))).not.toContain('inputSchema');
  for (const entry of t.app.services.assistant.history(general.id).entries) {
    if (entry.kind === TranscriptEntryKind.ToolResult) expect(entry.data).not.toHaveProperty('validationTool');
  }
});

it('P4 普通和绑定项目的会话能提议开发，进入工作区后不可再发现或重复提议', async () => {
  const { project, b } = await threeCheckouts(t);
  const general = (await t.call(createConversationOp, {})).body;
  const bound = (await t.call(createConversationOp, { projectId: project.id })).body;
  const name = AssistantToolName.SuggestDevelopment;
  const requirement = '修改项目中 marker.txt 的首行';
  for (const { id } of [general, bound, b]) {
    const args = {
      ...(id === general.id && { projectId: project.id }),
      requirement,
      recommendation: 'direct',
      reason: '只改一行',
    };
    const calls = await ask(
      id,
      script()
        .callAppTool(MCP_APP_TOOLS, { action: 'search', query: name })
        .callAppTool(MCP_APP_TOOLS, { action: 'describe', query: name })
        .callAppTool(name, args),
    );
    if (id === b.id) {
      const denied = { isError: true, result: { code: ErrorCode.McpToolNotAllowed } };
      expect(calls).toMatchObject([{ isError: false, result: { items: [] } }, denied, denied]);
    } else {
      expect(calls).toMatchObject([
        { isError: false, result: { items: [{ name }] } },
        { isError: false, result: { tools: [], direct: [name] } },
        { isError: false, result: { proposal: { projectId: project.id, requirement } } },
      ]);
    }
  }
  expect(await b.snapshot()).toEqual(b.initial);
});

it('P1 普通、项目、Build 从目录定位同一实际报告，下一轮无需重复加载，不创建新审查', async () => {
  const { project, b } = await threeCheckouts(t);
  t.fake.enqueue(report(), reviewer);
  const review = await t.call(startGitReviewOp, {
    id: project.id,
    target: { ...worktree, workspaceId: b.workspace.id },
  });
  expect(review.status).toBe(201);
  await t.fake.settled();
  const general = (await t.call(createConversationOp, {})).body;
  const projectChat = (await t.call(createConversationOp, { projectId: project.id })).body;
  for (const { id } of [general, projectChat, b]) {
    const args = id === general.id ? { id: project.id } : {};
    const read = { reviewId: review.body.id };
    const calls = await ask(
      id,
      script()
        .callAppTool(MCP_APP_TOOLS, { action: 'search', query: '审查' })
        .callAppTool(MCP_APP_TOOLS, describe)
        .callDeferredTool('gitReviews_list', args)
        .callDeferredTool('gitReviews_get', read),
    );
    expect(calls.map((x) => x.isError)).toEqual([false, false, false, false]);
    expect(calls[0]?.result).toMatchObject({
      items: expect.arrayContaining([expect.objectContaining({ name: 'git-review' })]),
    });
    expect(calls[1]?.result).toMatchObject({
      tools: ['list', 'get', 'start', 'stop'].map((n) => ({
        name: 'gitReviews_' + n,
        inputSchema: expect.any(Object),
      })),
    });
    const scope = { id: review.body.id, status: AttemptStatus.Succeeded, workspaceId: b.workspace.id };
    expect(calls[2]?.result).toMatchObject({ items: [scope] });
    expect(calls[3]?.result).toMatchObject(scope);
    const next = await ask(id, script().callDeferredTool('gitReviews_get', read));
    expect(next).toMatchObject([{ isError: false, result: scope }]);
    const entries = t.app.services.assistant
      .history(id)
      .entries.flatMap((e) =>
        e.kind === TranscriptEntryKind.ToolCall || e.kind === TranscriptEntryKind.ToolResult ? [e.data.tool] : [],
      );
    expect(entries).toEqual(
      [MCP_APP_TOOLS, MCP_APP_TOOLS, 'gitReviews_list', 'gitReviews_get', 'gitReviews_get'].flatMap((name) =>
        Array<string>(2).fill(MCP_ASSISTANT_TOOL_PREFIX + name),
      ),
    );
    expect((await t.call(listConfirmationsOp, { id })).body.items).toEqual([]);
  }
  expect((await t.call(listGitReviewsOp, { id: project.id })).body.items).toHaveLength(1);
});

it('P3、P6 工作区字段错误给出当前完整定义，改正后等待一次审批，按启动时编辑内容取证，重启不再执行', async () => {
  const { main, a, b, project } = await threeCheckouts(t);
  const invalid = { target: { ...worktree, workspaceID: b.workspace.id } };
  const result = await ask(
    b.id,
    script().callDeferredTool('gitReviews_start', invalid).callDeferredTool('gitReviews_start', { target: worktree }),
  );
  expect(result[0]).toMatchObject({
    isError: true,
    result: {
      code: ErrorCode.ValidationFailed,
      details: {
        issues: expect.arrayContaining([expect.objectContaining({ path: ['target', 'workspaceID'] })]),
        inputSchema: t.app.assistantTools().find((x) => x.name === 'gitReviews_start')?.inputSchema,
      },
    },
  });
  const failed = t.app.services.assistant
    .history(b.id)
    .entries.find((e) => e.kind === TranscriptEntryKind.ToolResult && e.data.status === 'error');
  expect(failed?.data).toMatchObject({
    tool: MCP_ASSISTANT_TOOL_PREFIX + MCP_APP_CALL,
    validationTool: MCP_ASSISTANT_TOOL_PREFIX + 'gitReviews_start',
  });
  expect(result[1]).toMatchObject({ isError: false, result: { status: 'needs_confirmation' } });
  const card = await pending(b.id);
  expect(card.input).toEqual({ id: project.id, target: { ...worktree, workspaceId: b.workspace.id } });
  expect(card.gitTarget).toMatchObject({
    projectId: project.id,
    workspaceId: b.workspace.id,
    head: b.initial.head,
    branch: b.initial.branch,
  });
  expect((await t.call(confirmAssistantCallOp, { id: card.id, alwaysAllow: true })).status).toBe(400);
  await b.write('marker.txt', 'WB_PENDING_EDIT\n');
  const before = await b.snapshot();
  t.fake.enqueue(report(), reviewer);
  expect((await t.call(confirmAssistantCallOp, { id: card.id })).body.result).toMatchObject({ ok: true });
  await t.fake.settled();
  const reviews = async () => (await t.call(listGitReviewsOp, { id: project.id })).body.items;
  const [review] = await reviews();
  if (!review) throw new Error('No review');
  expect(review).toMatchObject({ status: AttemptStatus.Succeeded, workspaceId: b.workspace.id, from: b.initial.head });
  expect(t.fake.sessions.filter((s) => s.agent === reviewer.agent)).toMatchObject([{ directory: b.directory }]);
  const evidence = await t.call(readGitReviewEvidenceOp, {
    reviewId: review.id,
    path: 'marker.txt',
    side: DiffSide.New,
  });
  expect(evidence.body.content).toBe('WB_PENDING_EDIT\n');
  const { dataDir, fake } = t;
  await t.close();
  t = await createTestApp({ dataDir, fake });
  expect((await t.call(confirmAssistantCallOp, { id: card.id })).status).not.toBe(200);
  expect((await reviews()).map((row) => row.id)).toEqual([review.id]);
  const history = t.app.services.assistant.history(b.id);
  const starts = history.entries.filter(
    (e) => e.kind === TranscriptEntryKind.ToolCall && e.data.tool === MCP_ASSISTANT_TOOL_PREFIX + 'gitReviews_start',
  );
  expect(starts).toHaveLength(1);
  expect(await main.snapshot()).toEqual(main.initial);
  expect(await a.snapshot()).toEqual(a.initial);
  expect(await b.snapshot()).toEqual(before);
});

it.each(['branch', 'replace', 'released', 'role', 'cancel'])(
  'P3 工作区审查批准前 %s 时不产生任何审查、专员或其他树写入',
  async (reason) => {
    const { main, a, b, project } = await threeCheckouts(t);
    await ask(b.id, script().callDeferredTool('gitReviews_start', { target: worktree }));
    const card = await pending(b.id);
    if (reason === 'branch') await b.git('switch', '-c', 'changed');
    if (reason === 'replace') {
      await rename(b.directory, b.directory + '.original');
      await mkdir(b.directory);
      await b.write('marker.txt', 'replacement');
    }
    if (reason === 'released') {
      await b.git('add', '-A');
      await b.git('commit', '-qm', 'final');
      expect((await t.call(releaseDevelopmentWorkspaceOp, { id: b.workspace.id })).status).toBe(204);
    }
    if (reason === 'role')
      expect((await t.call(updateConversationOp, { id: b.id, agentId: DevelopmentRole.Readonly })).status).toBe(200);
    if (reason === 'cancel') {
      expect((await t.call(cancelAssistantCallOp, { id: card.id })).status).toBe(200);
      expect((await t.call(confirmAssistantCallOp, { id: card.id })).status).toBe(409);
      const cards = (await t.call(listConfirmationsOp, { id: b.id })).body.items;
      expect(cards).toMatchObject([{ id: card.id, status: AssistantConfirmationStatus.Cancelled }]);
      expect(await b.snapshot()).toEqual(b.initial);
    } else expect((await t.call(confirmAssistantCallOp, { id: card.id })).body.result).toMatchObject({ ok: false });
    await t.fake.settled();
    expect((await t.call(listGitReviewsOp, { id: project.id })).body.items).toEqual([]);
    expect(t.fake.sessions.some((s) => s.agent === reviewer.agent)).toBe(false);
    expect(await main.snapshot()).toEqual(main.initial);
    expect(await a.snapshot()).toEqual(a.initial);
  },
);

function reviewInput({ project, b }: Awaited<ReturnType<typeof threeCheckouts>>) {
  return { id: project.id, target: { ...worktree, workspaceId: b.workspace.id } };
}

async function selectRole(id: string, agentId: DevelopmentRole) {
  const selected = await t.call(updateConversationOp, { id, agentId });
  expect(selected.status).toBe(200);
  expect(selected.body.agent?.role).toBe(agentId);
}

it('P4 审查启动已移出直连清单，Build、Plan 和只读均不能直接调用旧名', async () => {
  const fixture = await threeCheckouts(t);
  const { project, b } = fixture;
  for (const agentId of [DevelopmentRole.Build, DevelopmentRole.Plan, DevelopmentRole.Readonly]) {
    await selectRole(b.id, agentId);
    const calls = await ask(b.id, script().callAppTool('gitReviews_start', reviewInput(fixture)));
    expect(calls).toMatchObject([{ isError: true, result: { code: ErrorCode.McpToolNotAllowed } }]);
    expect(JSON.stringify(calls[0]?.result)).not.toMatch(/gitReviews_start|inputSchema/);
  }
  expect((await t.call(listConfirmationsOp, { id: b.id })).body.items).toEqual([]);
  expect((await t.call(listGitReviewsOp, { id: project.id })).body.items).toEqual([]);
  expect(t.fake.sessions.some((s) => s.agent === reviewer.agent)).toBe(false);
  for (const tree of [fixture.main, fixture.a, b]) expect(await tree.snapshot()).toEqual(tree.initial);
});

async function expectRestrictedReview(id: string) {
  const { sessionId } = t.app.services.assistant.contextSource(id);
  const results = t.fake.toolCalls.filter((call) => call.sessionId === sessionId);
  const denied = { isError: true, result: { code: ErrorCode.McpToolNotAllowed } };
  expect(results).toMatchObject([
    { name: MCP_APP_TOOLS, isError: false },
    { name: MCP_APP_TOOLS, ...denied },
    { requestedName: 'gitReviews_start', ...denied },
    { requestedName: 'gitReviews_start', ...denied },
    { name: AssistantToolName.SessionSpawn, isError: true, result: { code: ErrorCode.AssistantDelegationScope } },
  ]);
  expect(JSON.stringify(results.map((x) => x.result))).not.toMatch(/gitReviews_start|inputSchema|workspaceID/);
  expect((await t.call(listConfirmationsOp, { id })).body.items).toEqual([]);
}

it.each([DevelopmentRole.Plan, DevelopmentRole.Readonly])(
  'P4 同一 WB 审查参数在 %s 主会话及受限下级均被拒，切回 Build 批准后只启动一次',
  async (agentId) => {
    const fixture = await threeCheckouts(t);
    const { project, b, main, a } = fixture;
    const args = reviewInput(fixture);
    const probe = () =>
      script()
        .callAppTool(MCP_APP_TOOLS, { action: 'search', query: 'gitReviews_start' })
        .callAppTool(MCP_APP_TOOLS, { action: 'describe', query: 'gitReviews_start' })
        .callDeferredTool('gitReviews_start', args)
        .callDeferredTool('gitReviews_start', { target: { ...worktree, workspaceID: 'obsolete' } })
        .callAppTool(AssistantToolName.SessionSpawn, {
          projectId: project.id,
          role: DevelopmentRole.Build,
          goal: '审查并修改',
        });

    // 在真实委派回合中请求，避免拿下级结束后的独立追问代替委派权限。
    t.fake.enqueue(probe());
    const child = await t.call(delegateConversationOp, {
      id: b.id,
      requestId: randomUUID(),
      goal: '核对工作区',
      expected: '报告',
      agentId,
      isolated: false,
      allowWrite: false,
    });
    expect(child.status).toBe(201);
    expect(child.body).toMatchObject({ role: agentId, directory: b.directory, workspaceId: b.workspace.id });
    await t.fake.settled();
    await expectRestrictedReview(child.body.childId);
    await selectRole(b.id, agentId);
    await ask(b.id, probe());
    await expectRestrictedReview(b.id);
    expect((await t.call(listDelegationsOp, { id: b.id })).body.items).toMatchObject([{ id: child.body.id }]);
    expect((await t.call(listDelegationsOp, { id: child.body.childId })).body.items).toEqual([]);

    await selectRole(b.id, DevelopmentRole.Build);
    const accepted = await ask(b.id, script().callDeferredTool('gitReviews_start', args));
    expect(accepted).toMatchObject([{ isError: false, result: { status: 'needs_confirmation' } }]);
    const card = await pending(b.id);
    expect(card.input).toEqual(args);
    const reviews = async () => (await t.call(listGitReviewsOp, { id: project.id })).body.items;
    expect(await reviews()).toEqual([]);
    expect(t.fake.sessions.some((s) => s.agent === reviewer.agent)).toBe(false);
    t.fake.enqueue(report(), reviewer);
    expect((await t.call(confirmAssistantCallOp, { id: card.id })).body.result?.ok).toBe(true);
    await t.fake.settled();
    expect(await reviews()).toMatchObject([
      { status: AttemptStatus.Succeeded, workspaceId: b.workspace.id, from: b.initial.head },
    ]);
    expect(t.fake.sessions.filter((s) => s.agent === reviewer.agent)).toMatchObject([{ directory: b.directory }]);
    for (const tree of [main, a, b]) expect(await tree.snapshot()).toEqual(tree.initial);
  },
);

it('P6 原生会话与调用 ID 去重。不同请求不合并，错名、递归、控制参数和回合外请求不执行', async () => {
  const { project, b } = await threeCheckouts(t);
  t.fake.enqueue(script().hang());
  const mcp = await connectMcp(t.assistantMcpUrl, t.app.assistantMcpToken);
  try {
    expect((await t.call(sendAssistantMessageOp, message(b.id))).status).toBe(200);
    const session = t.app.services.assistant.recordOf(b.id).opencodeSessionId;
    if (!session) throw new Error('No active session');
    const name = 'gitReviews_start';
    const args = { target: worktree };
    const call = (callId: string, targetName = name, input: Record<string, unknown> = args) =>
      callTool(mcp, MCP_APP_CALL, {
        name: targetName,
        args: input,
        [MCP_SESSION_ARG]: session,
        [MCP_CALL_ARG]: callId,
      });
    const [one, two] = await Promise.all([call('same'), call('same')]);
    expect(one).toMatchObject({ isError: false, body: { status: 'needs_confirmation' } });
    expect(one).toEqual(two);
    const first = await pending(b.id);
    for (const result of [
      await call('same', name, { target: { ...worktree, main: true } }),
      await call('same', 'gitReviews_list', {}),
      await call('recursive', MCP_APP_CALL),
      await call('discover', MCP_APP_TOOLS),
      await call('control', 'session_spawn'),
      await call('alias', MCP_ASSISTANT_TOOL_PREFIX + name),
      await call('spoof', name, { target: { ...worktree, [MCP_SESSION_ARG]: 'other' } }),
    ])
      expect(result).toMatchObject({ isError: true, body: { code: ErrorCode.McpToolNotAllowed } });
    expect((await pending(b.id)).id).toBe(first.id);
    expect((await call('next')).isError).toBe(false);
    expect((await t.call(listConfirmationsOp, { id: b.id })).body.items).toHaveLength(2);
    expect((await t.call(abortAssistantOp, { id: b.id })).status).toBe(200);
    await t.fake.settled();
    expect(await call('late')).toMatchObject({ isError: true, body: { code: ErrorCode.McpConversationUnresolved } });
    expect((await t.call(listConfirmationsOp, { id: b.id })).body.items).toHaveLength(2);
    expect((await t.call(listGitReviewsOp, { id: project.id })).body.items).toEqual([]);
  } finally {
    await mcp.close();
  }
});

it('P1 首层校验通过但来源缺失或选择不明时，同时返回当前完整定义和可修正的字段', async () => {
  const { project, a, b } = await threeCheckouts(t);
  const { id } = (await t.call(createConversationOp, {})).body;
  const name = 'gitReviews_start';
  const inputSchema = t.app.assistantTools().find((x) => x.name === name)?.inputSchema;
  const results = await ask(
    id,
    script().callDeferredTool(name, { target: worktree }).callDeferredTool(name, { id: project.id, target: worktree }),
  );
  expect(results).toMatchObject([
    {
      isError: true,
      result: { code: ErrorCode.ValidationFailed, details: { issues: [{ path: ['id'] }], inputSchema } },
    },
    {
      isError: true,
      result: {
        code: ErrorCode.ValidationFailed,
        details: {
          issues: [{ path: ['target', 'workspaceId'] }],
          inputSchema,
          workspaces: expect.arrayContaining([
            expect.objectContaining({ workspaceId: a.workspace.id }),
            expect.objectContaining({ workspaceId: b.workspace.id }),
          ]),
        },
      },
    },
  ]);
  t.fake.enqueue(script().hang());
  const mcp = await connectMcp(t.assistantMcpUrl, t.app.assistantMcpToken);
  try {
    expect((await t.call(sendAssistantMessageOp, message(id))).status).toBe(200);
    const session = t.app.services.assistant.recordOf(id).opencodeSessionId;
    const call = () =>
      callTool(mcp, MCP_APP_CALL, {
        name,
        args: { target: worktree },
        [MCP_SESSION_ARG]: session,
        [MCP_CALL_ARG]: 'same-error',
      });
    const [first, replay] = await Promise.all([call(), call()]);
    expect(first).toMatchObject({
      isError: true,
      body: { code: ErrorCode.ValidationFailed, details: { inputSchema } },
    });
    expect(first).toEqual(replay);
    await t.call(abortAssistantOp, { id });
    await t.fake.settled();
  } finally {
    await mcp.close();
  }
  expect((await t.call(listConfirmationsOp, { id })).body.items).toEqual([]);
  expect((await t.call(listGitReviewsOp, { id: project.id })).body.items).toEqual([]);
});

it('P4 共享 WB 的可写子会话只见获准范围内的审查，知道其他项目或 WA 报告 ID 也不能读取或停止', async () => {
  const { project, a, b } = await threeCheckouts(t);
  const other = await threeCheckouts(t);
  async function start(projectId: string, workspaceId: string) {
    t.fake.enqueue(report(), reviewer);
    const review = await t.call(startGitReviewOp, { id: projectId, target: { ...worktree, workspaceId } });
    expect(review.status).toBe(201);
    await t.fake.settled();
    return { reviewId: review.body.id };
  }
  const foreign = await start(other.project.id, other.b.workspace.id);
  const wa = await start(project.id, a.workspace.id);
  const wb = await start(project.id, b.workspace.id);
  const index = t.fake.toolCalls.length;
  t.fake.enqueue(
    script()
      .callDeferredTool('gitReviews_list', {})
      .callDeferredTool('gitReviews_get', wb)
      .callDeferredTool('gitReviews_get', wa)
      .callDeferredTool('gitReviews_stop', wa)
      .callDeferredTool('gitReviews_get', foreign)
      .callDeferredTool('gitReviews_stop', foreign)
      .text('已核对获准审查'),
  );
  const child = await t.call(delegateConversationOp, {
    id: b.id,
    requestId: randomUUID(),
    goal: '核对本工作区审查',
    expected: '报告',
    agentId: DevelopmentRole.Build,
    allowWrite: true,
    isolated: false,
  });
  expect(child.status).toBe(201);
  await t.fake.settled();
  const calls = t.fake.toolCalls.slice(index);
  expect(calls).toHaveLength(6);
  expect(calls[0]?.result).toMatchObject({ items: [{ id: wb.reviewId }] });
  expect(calls[1]?.result).toMatchObject({ id: wb.reviewId });
  for (const call of calls.slice(2))
    expect(call).toMatchObject({ isError: true, result: { code: ErrorCode.AssistantDelegationScope } });
  expect((await t.call(listConfirmationsOp, { id: child.body.childId })).body.items).toEqual([]);
  expect((await t.call(listGitReviewsOp, { id: project.id })).body.items).toHaveLength(2);
});
