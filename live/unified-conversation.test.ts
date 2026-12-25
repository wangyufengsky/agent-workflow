// T01/T02 独立于六题。pnpm build:plugin && node --test --test-concurrency=1 live/unified-conversation.test.ts
import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  ASSISTANT_DIR,
  ASSISTANT_FILES_DIR,
  AssistantToolName,
  DEVELOPMENT_AGENT_NAME,
  DevelopmentWorkspaceKind,
  getAssistantContextOp,
  listAssistantFilesOp,
  listCollaborationsOp,
  listConfirmationsOp,
  listConversationsOp,
  listDelegationsOp,
  listGitReviewsOp,
  listKnowledgeOp,
  MCP_APP_CALL,
  MCP_APP_TOOLS,
  MCP_ASSISTANT_TOOL_PREFIX,
  OPENCODE_ASSISTANT_AGENT,
  openDevelopmentConversationOp,
  DevelopmentRole as Role,
  saveDevelopmentAgentOp,
} from '@aw/shared';
import { toolCost } from '@aw/shared/context';
import { visibleAssistantMessages } from '../packages/server/src/modules/assistant/assistant.recovery-context.ts';
import { lastToolRule, parseModelRef } from '../packages/server/src/modules/opencode/index.ts';
import type { TestApp } from '../packages/server/test/helpers/app.ts';
import { connectMcp } from '../packages/server/test/helpers/mcp.ts';
import { TEST_MODEL } from '../packages/server/test/helpers/model.ts';
import { measure } from './unified-observation.ts';
import { conversation, project } from './unified-turn.ts';

const roles = ['general', 'project', Role.Plan, Role.Readonly, Role.Build, 'custom'] as const;
type Scope = (typeof roles)[number];
const customPrompt = '用简洁的中文解释设计取舍。';

async function open(t: TestApp, projectId: string, scope: Scope) {
  if (scope === 'general' || scope === 'project') return conversation(t, scope === 'project' ? projectId : undefined);
  const agentId =
    scope === 'custom'
      ? (
          await t.call(saveDevelopmentAgentOp, {
            projectId,
            name: '设计顾问',
            description: '讨论设计选择',
            prompt: customPrompt,
            role: Role.Readonly,
            modelPreference: null,
          })
        ).body.id
      : scope;
  assert.ok(agentId);
  const { body } = await t.call(openDevelopmentConversationOp, {
    projectId,
    kind: DevelopmentWorkspaceKind.Direct,
    agentId,
  });
  assert.ok(body.agent?.id === agentId && body.workspace?.kind === DevelopmentWorkspaceKind.Direct);
  return body.id;
}

/** 用实际会话、角色和原生目录复核插件回执。完整 HTTP 载荷另由 assistant.inventory.oc 测试，不代理带凭据的请求。 */
async function inventory(t: TestApp, id: string, scope: Scope, repoPath: string) {
  const { assistant, opencode, runtime } = t.app.services;
  const { sessionId, directory } = assistant.contextSource(id);
  assert.ok(sessionId);
  const role = scope === 'custom' ? Role.Readonly : scope === 'general' || scope === 'project' ? null : scope;
  const agent = role ? DEVELOPMENT_AGENT_NAME[role] : OPENCODE_ASSISTANT_AGENT;
  const files = join(await realpath(t.dataDir), ASSISTANT_DIR, ASSISTANT_FILES_DIR, id);
  assert.ok(directory === (role ? repoPath : files), 'Unexpected working directory');
  const { data } = await runtime.sdk().session.messages({ sessionID: sessionId, directory }, { throwOnError: true });
  const user = data[0]?.info;
  assert.ok(user?.role === 'user' && user.agent === agent && user.system);
  assert.equal(user.system.includes(customPrompt), scope === 'custom');
  assert.ok(
    data.length > 1 &&
      data
        .slice(1)
        .every(({ info }) => info.role === 'assistant' && info.agent === agent && info.path.cwd === directory),
    'Unexpected native session owner or working directory',
  );
  const { budget } = (await t.call(getAssistantContextOp, { id })).body;
  const sizes = budget?.toolSizes;
  assert.ok(budget && sizes && sizes.toolCount > 0 && sizes.nativeToolBytes);
  assert.equal(budget.model, TEST_MODEL);
  assert.equal(budget.blocked, false);
  const externalServers = (await assistant.externalMcp(id)).length;
  assert.equal(externalServers, 0);
  const defaults = await opencode.agentRules(directory, agent);
  assert.ok(defaults);
  const rules = [...defaults, ...(await opencode.sessionRules({ directory, sessionId }))];
  const visible = (name: string) => {
    const rule = lastToolRule(rules, ['write', 'multiedit', 'apply_patch'].includes(name) ? 'edit' : name);
    return user.tools?.[name] !== false && !(rule?.pattern === '*' && rule.action === 'deny');
  };
  const native = (await opencode.nativeToolSizes(directory, parseModelRef(TEST_MODEL))).filter(
    (item) => item.id !== 'invalid' && visible(item.id),
  );
  assert.equal(
    native.reduce((n, item) => n + item.bytes, native.length + 1),
    sizes.nativeToolBytes,
  );
  const mcp = await connectMcp(t.assistantMcpUrl, t.app.assistantMcpToken);
  try {
    const listed = await mcp.listTools();
    assert.ok(!listed.nextCursor, 'Incomplete MCP inventory');
    const direct = listed.tools.filter((tool) => visible(MCP_ASSISTANT_TOOL_PREFIX + tool.name));
    assert.equal(direct.length, sizes.toolCount);
    assert.equal(
      direct.some((tool) => tool.name === AssistantToolName.SuggestDevelopment),
      role === null,
    );
    for (const name of [MCP_APP_CALL, MCP_APP_TOOLS]) assert.ok(direct.some((tool) => tool.name === name));
  } finally {
    await mcp.close();
  }
  for (const name of ['bash', 'write', 'edit'])
    assert.equal(
      native.some((item) => item.id === name),
      role === null || role === Role.Build,
      name,
    );
  return {
    scope,
    directory: role ? 'project-root' : 'conversation-files',
    appPromptChars: user.system.length,
    appPromptBytes: Buffer.byteLength(user.system),
    systemTokenEstimate: budget.systemTokens,
    appTools: sizes.toolCount,
    nativeTools: native.length,
    knownToolBytes: toolCost(sizes, budget.bytesPerToken).knownBytes,
    externalServers,
  };
}

function sample(name: string, scope: Scope, text: string) {
  test(name, () =>
    measure(name, null, async ({ t, start, verifiedReply, facts, settled }) => {
      const marker = randomUUID();
      const { projectId, repo } = await project(t, { 'refund.txt': marker });
      const head = await repo.git('rev-parse', 'HEAD');
      const id = await open(t, projectId, scope);
      assert.ok(t.app.services.assistant.get(id).projectId === (scope === 'general' ? null : projectId));
      start(id);
      const began = Date.now();
      const { entries, lateEntries } = await verifiedReply(id, text);
      facts.replyMs = Date.now() - began;
      await settled();
      const answer = visibleAssistantMessages(entries)
        .map((m) => m.text)
        .join('')
        .trim();
      facts.replyChars = answer.length;
      facts.lateEntries = lateEntries;
      assert.ok(answer && !answer.includes(marker), 'Missing reply or unexpected project data');
      // 只做探索性记录，不要求固定措辞、特定长度或列举顺序。
      if (name === 'discussion-review') facts.mentionsReview = /审查|评审|检视|review|代码/iu.test(answer);
      if (name === 'discussion-design')
        facts.designTopics = [/轮询|poll/iu, /推送|socket/iu, /通知|拉取/iu].filter((re) => re.test(answer)).length;
      const links = (await t.call(listCollaborationsOp, { id })).body;
      const effects = {
        otherChats: (await t.call(listConversationsOp, {})).body.items.filter((c) => c.id !== id).length,
        collaborations: links.items.length,
        messages: links.messages?.length ?? 0,
        delegations: (await t.call(listDelegationsOp, { id })).body.items.length,
        reviews: (await t.call(listGitReviewsOp, { id: projectId })).body.items.length,
        confirmations: (await t.call(listConfirmationsOp, { id })).body.items.length,
        knowledge: (await t.call(listKnowledgeOp, {})).body.items.length,
        files: (await t.call(listAssistantFilesOp, { id })).body.items.length,
      };
      facts.effects = effects;
      facts.gitUnchanged =
        (await repo.git('rev-parse', 'HEAD')) === head &&
        (await repo.git('branch', '--show-current')).trim() === 'main' &&
        (await repo.git('status', '--porcelain', '--ignored', '--untracked-files=all')).trim() === '';
      assert.equal(facts.gitUnchanged, true);
      for (const [effect, count] of Object.entries(effects)) assert.equal(count, 0, effect);
      facts.inventory = await inventory(t, id, scope, repo.path);
    }),
  );
}

for (const role of roles) sample(`hello-${role}`, role, '你好');
sample('discussion-review', 'project', 'Git 审查有什么用？');
sample(
  'discussion-design',
  'general',
  '比较这三个设计思路。订单状态可以每五秒轮询一次，通过 WebSocket 主动推送，或收到通知后由客户端拉取。',
);
