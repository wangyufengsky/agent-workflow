import {
  AssistantTurnStatus,
  AttemptKind,
  abortAssistantOp,
  CacheMissReason,
  CONTEXT_MANAGER_ROLE_KEY,
  compactAssistantOp,
  createConversationOp,
  createDesignOp,
  DesignSectionKind,
  ErrorCode,
  generateDesignOp,
  getAssistantContextOp,
  getAttemptContextOp,
  getDesignOp,
  getModelSlotsOp,
  listCompactionsOp,
  McpToolName,
  ServerEventType,
  sendAssistantMessageOp,
  startDebugAttemptOp,
  updateDesignOutlineOp,
  updateRoleOp,
  updateSettingsOp,
} from '@aw/shared';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { TestApp } from '../../../test/helpers/app.ts';
import {
  chapter,
  compactionProvider,
  credential,
  handoff,
  type Request,
  text,
} from '../../../test/helpers/compaction-provider.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { createTestRepo } from '../../../test/helpers/git.ts';
import { createScriptedApp } from '../../../test/helpers/local-opencode.ts';
import { addProject } from '../../../test/helpers/tasks.ts';

const archive = '归档证据'.repeat(2250);
const provider = compactionProvider();
const { requests, pendingNative } = provider;
let t: TestApp;
beforeAll(async () => {
  t = await createScriptedApp((await provider.start()).OPENCODE_CONFIG);
  await t.call(updateSettingsOp, { 'scheduler.maxConcurrentAttempts': 1, 'ai.defaultModel': 'fixture/tight' });
  const role = t.app.services.roles.getByKey(CONTEXT_MANAGER_ROLE_KEY);
  expect((await t.call(updateRoleOp, { id: role.id, model: 'fixture/manager' })).status).toBe(200);
});
afterAll(async () => {
  await t.close();
  await provider.close();
});

async function send(id: string, text: string) {
  const previous = t.app.services.assistant.list().find((c) => c.id === id)?.usage.latest?.id;
  const idle = waitForEvent(
    t.app.events,
    ServerEventType.AssistantUpdated,
    (c) => c.id === id && !c.busy && c.usage.latest !== null && c.usage.latest.id !== previous,
    30000,
  );
  expect((await t.call(sendAssistantMessageOp, { id, text, context: { page: 'home', params: {} } })).status).toBe(200);
  return (await idle).usage.latest?.status;
}

async function assistant(model: string, first: string) {
  const start = requests.length;
  const {
    body: { id },
  } = await t.call(createConversationOp, { modelPreference: { model: `fixture/${model}`, variant: null } });
  const initial = await send(id, first);
  const source = t.app.services.assistant.contextSource(id);
  const status = model === 'overflow' ? initial : await send(id, '继续核对本轮目标');
  expect(t.app.services.assistant.contextSource(id).sessionId).toBe(source.sessionId);
  expect((await t.call(getModelSlotsOp, {})).body.inUse).toBe(0);
  const entries = t.app.services.assistant.transcript(id, 0).entries;
  return { id, status, sent: requests.slice(start), transcript: JSON.stringify(entries) };
}

it('@opencode 管理员真实报超窗后缩批，合并全部分片并直接发出原请求', async () => {
  const { id, status, sent, transcript } = await assistant('tight', `SPLIT_ME ${archive} LAST_BYTE`);
  expect(status).toBe(AssistantTurnStatus.Completed);
  expect(sent[0]?.model).toBe('tight');
  expect(JSON.stringify(sent[0]?.messages)).toContain(`SPLIT_ME ${archive} LAST_BYTE`);
  const summaries = sent.filter((r) => r.model === 'manager');
  expect(summaries.length).toBeGreaterThan(3);
  expect(text(summaries.at(-1) as Request)).toContain('LAST_BYTE');
  expect(text(summaries.at(-1) as Request)).toContain(`<previous_summary>${handoff}`);
  expect(sent.filter((r) => r.model === 'tight')).toHaveLength(2);
  expect(text(sent.at(-1) as Request)).toContain('继续核对本轮目标');
  expect(text(sent.at(-1) as Request)).toContain(handoff);
  expect((await t.call(listCompactionsOp, { id })).body.items).toMatchObject([{ summaryText: handoff }]);
  expect(transcript).toContain('maximum context length');
});

it.each(['SHORT_OUTAGE', 'LONG_OUTAGE', 'ALWAYS_TOO_LONG'])(
  '@opencode 管理员故障 %s，按能否恢复决定交接方式',
  async (fault) => {
    const { status, sent, transcript } = await assistant('tight', `${fault} ${archive}`);
    expect(status).toBe(AssistantTurnStatus.Completed);
    const attempts = sent.filter((r) => r.model === 'manager');
    const native = sent.filter((r) => r.model === 'tight' && r.tools.length === 0);
    expect(text(sent.at(-1) as Request)).toContain(handoff);
    if (fault === 'SHORT_OUTAGE') {
      expect(attempts).toHaveLength(2);
      expect(transcript).toContain('Manager gateway temporarily unavailable');
      expect(native).toHaveLength(0);
    } else {
      expect(native).toHaveLength(1);
      expect(transcript).toContain(fault === 'LONG_OUTAGE' ? 'temporarily unavailable' : 'maximum context length');
      expect(attempts).toHaveLength(fault === 'LONG_OUTAGE' ? 3 : 4);
    }
  },
);

it('@opencode 管理员单批明确超时，释放私有请求，在原会话继续', async () => {
  await t.call(updateSettingsOp, { 'ai.compactionTimeoutSeconds': 3 });
  try {
    const { status, sent, transcript } = await assistant('tight', `STALL_MANAGER ${archive}`);
    expect(status).toBe(AssistantTurnStatus.Completed);
    expect(sent.map((r) => r.model)).toEqual(['tight', 'manager', 'tight', 'tight']);
    expect(transcript).toContain('timed out after 3s');
    expect(text(sent.at(-1) as Request)).toContain(handoff);
  } finally {
    await t.call(updateSettingsOp, { 'ai.compactionTimeoutSeconds': 0 });
  }
});

it('@opencode 原生压缩短暂失败时展示重试原因，恢复后继续当前请求', async () => {
  const { status, sent, transcript } = await assistant('retry', archive);
  expect(status).toBe(AssistantTurnStatus.Completed);
  expect(sent.filter((r) => r.model === 'retry' && r.tools.length === 0)).toHaveLength(2);
  expect(transcript).toContain('Native gateway temporarily unavailable');
  expect(text(sent.at(-1) as Request)).toContain(handoff);
});

it.each(['tight', 'overflow'])('@opencode 助手在%s路径压缩失败后原生交接一次，原回合继续', async (model) => {
  const { status, sent, transcript } = await assistant(model, archive);
  expect(status).toBe(AssistantTurnStatus.Completed);
  expect(sent.map((r) => r.model)).toEqual([model, 'manager', model, model]);
  expect(sent[2]?.tools).toEqual([]);
  expect(text(sent[2] as Request)).toContain(archive);
  expect(text(sent[3] as Request)).toContain(handoff);
  expect(text(sent[3] as Request)).not.toContain(archive);
  if (model === 'tight') expect(text(sent[3] as Request)).toContain('继续核对本轮目标');
  expect(transcript).toContain('Manager access denied');
  expect(transcript).not.toContain(credential);
});
it('@opencode 同一助手回合续跑后又有工具结果，可再次交接而不重放已执行工具', async () => {
  const { status, sent } = await assistant('chain', archive);
  expect(sent.map((r) => r.model)).toEqual(['chain', 'manager', 'chain', 'chain', 'manager', 'chain', 'chain']);
  expect(status).toBe(AssistantTurnStatus.Completed);
  expect(sent[5]?.tools).toEqual([]);
  expect(text(sent[6] as Request)).toContain(handoff);
});

it('@opencode 两套压缩均失败时保留双方报错，无凭据、递归或重复发送', async () => {
  const { status, sent, transcript } = await assistant('broken', archive);
  expect(status).toBe(AssistantTurnStatus.Failed);
  expect(transcript).toContain('Manager access denied');
  expect(transcript).toContain('Native access denied');
  expect(transcript).not.toContain(credential);
  expect(transcript).not.toContain('AW context compact unavailable');
  expect(sent.map((r) => r.model)).toEqual(['broken', 'manager', 'broken']);
});
it('@opencode 章节工具执行中预压缩失败，原生压缩后同次尝试、原会话直接提交', async () => {
  const { project } = await addProject(t);
  const { body: design } = await t.call(createDesignOp, { projectId: project.id, aiReviewEnabled: false });
  await t.call(updateDesignOutlineOp, {
    id: design.id,
    sections: [{ kind: DesignSectionKind.Module, title: chapter, scopePaths: ['README.md'], selected: true }],
  });
  const ended = waitForEvent(
    t.app.events,
    ServerEventType.AttemptUpdated,
    ({ attempt }) => attempt.kind === AttemptKind.DesignGenerate && attempt.endedAt !== null,
    30000,
  );
  const start = requests.length;
  const [started, terminal] = await Promise.all([
    t.call(generateDesignOp, { id: design.id, model: 'fixture/chapter' }),
    ended,
  ]);
  expect(started.status).toBe(200);
  expect(terminal.attempt.error).toBeNull();
  const attempt = t.app.services.attempts.get(terminal.attempt.id);
  expect(attempt.nudges).toBe(0);
  const completed = (await t.call(getDesignOp, { id: design.id })).body;
  expect(completed.runs).toHaveLength(1);
  expect(completed.sections[0]?.summary).toBe('原会话提交');
  expect(requests.slice(start).map((r) => r.model)).toEqual(['chapter', 'manager', 'chapter', 'chapter']);
  expect((await t.call(getAttemptContextOp, { id: attempt.id })).body).toMatchObject({
    compactionRequests: 1,
    compactions: 1,
  });
  const transcript = JSON.stringify(t.app.services.attempts.transcript(attempt.id, 0).entries);
  expect(transcript).toContain('Manager access denied');
  expect(transcript).not.toContain(credential);
  expect(transcript).not.toContain('AW context compact unavailable');
  if (!attempt.opencodeSessionId) throw new Error('Missing session');
  const history = await t.app.services.opencode.sessionMessages({
    sessionId: attempt.opencodeSessionId,
    directory: attempt.directory,
  });
  expect(history.some((m) => m.parts.some((p) => p.type === 'tool' && p.tool === 'read'))).toBe(true);
  expect(
    history.some((m) => m.parts.some((p) => p.type === 'tool' && p.tool.endsWith(McpToolName.SubmitDesignSection))),
  ).toBe(true);
});

async function oversizedAttempt(model: string) {
  const repo = await createTestRepo();
  const start = requests.length;
  const ended = waitForEvent(
    t.app.events,
    ServerEventType.AttemptUpdated,
    ({ attempt }) => attempt.endedAt !== null,
    30000,
  );
  const { body: started } = await t.call(startDebugAttemptOp, {
    directory: repo.path,
    requirement: `FRESH_GOAL\n${archive} END_GOAL`,
    model: `fixture/${model}`,
  });
  const result = (await ended).attempt;
  expect(result).toMatchObject({ id: started.id, nudges: 0 });
  const attempt = t.app.services.attempts.get(result.id);
  expect(attempt.opencodeSessionId).toBe(started.opencodeSessionId);
  expect((await t.call(getModelSlotsOp, {})).body.inUse).toBe(0);
  return { attempt, sent: requests.slice(start) };
}

it('@opencode 尝试中两种压缩均失败，保留管理员和原生的具体原因', async () => {
  const { attempt, sent } = await oversizedAttempt('broken');
  expect(sent.map((r) => r.model)).toEqual(['manager', 'broken']);
  expect(attempt.error?.code).toBe(ErrorCode.AttemptSessionError);
  expect(attempt.error?.message).toContain('Manager access denied');
  expect(attempt.error?.message).toContain('Native access denied');
  expect(JSON.stringify(attempt.error)).not.toContain(credential);
});

it('@opencode 首条指令未到达模型，原生交接后只将原指令交给执行模型一次', async () => {
  const { attempt, sent } = await oversizedAttempt('pending');
  expect(attempt.error).toBeNull();
  expect(sent.map((r) => r.model)).toEqual(['manager', 'pending', 'pending']);
  expect(sent[1]?.tools).toEqual([]);
  const resumed = sent.at(-1) as Request;
  expect(text(resumed)).toContain(handoff);
  expect(text(resumed)).toContain('FRESH_GOAL');
  expect(text(resumed)).toContain('END_GOAL');
});

it('@opencode 原生摘要估算偏大也只压一次，发给提供方决定能否继续', async () => {
  const { status, sent } = await assistant('large', archive);
  expect(sent.map((r) => r.model)).toEqual(['large', 'manager', 'large', 'large']);
  expect(status).toBe(AssistantTurnStatus.Completed);
  expect(text(sent[3] as Request)).toContain(handoff);
});

it('@opencode 手动交接失败时原生压缩沿用上次 AW 摘要，后续发送仍在原会话', async () => {
  const { id, status } = await assistant('tight', `EARLIER_HANDOFF ${archive}`);
  expect(status).toBe(AssistantTurnStatus.Completed);
  const source = t.app.services.assistant.contextSource(id);
  const start = requests.length;
  expect(await send(id, '新一轮')).toBe(AssistantTurnStatus.Completed);
  const sent = requests.slice(start);
  expect(sent.map((r) => r.model)).toEqual(['manager', 'tight', 'tight']);
  expect(text(sent[1] as Request)).toContain('PREVIOUS_AW_HANDOFF');
  expect(text(sent[1] as Request)).not.toContain(archive);
  expect((await t.call(getAssistantContextOp, { id })).body.budget?.cacheMissReason).toBe(CacheMissReason.Compacted);
  const manual = await t.call(compactAssistantOp, { id });
  expect(manual.status).toBe(204);
  expect(await send(id, '手动交接后继续')).toBe(AssistantTurnStatus.Completed);
  expect(text(requests.at(-1) as Request)).toContain('手动交接后继续');
  expect(text(requests.at(-1) as Request)).toContain(handoff);
  expect(t.app.services.assistant.contextSource(id).sessionId).toBe(source.sessionId);
  expect((await t.call(getModelSlotsOp, {})).body.inUse).toBe(0);
});

it('@opencode 原生压缩中按停止，结束当前回合且下一条消息仍能在原会话发送', async () => {
  const {
    body: { id },
  } = await t.call(createConversationOp, { modelPreference: { model: 'fixture/cancel', variant: null } });
  expect(await send(id, archive)).toBe(AssistantTurnStatus.Completed);
  const source = t.app.services.assistant.contextSource(id);
  const pending = send(id, '本轮即将停止');
  await pendingNative.promise;
  expect((await t.call(abortAssistantOp, { id })).status).toBe(200);
  expect(await pending).toBe(AssistantTurnStatus.Aborted);
  expect((await t.call(getModelSlotsOp, {})).body.inUse).toBe(0);
  expect(requests.filter((r) => r.model === 'cancel')).toHaveLength(2);
  expect(await send(id, '我现在重新提问')).toBe(AssistantTurnStatus.Completed);
  expect(t.app.services.assistant.contextSource(id).sessionId).toBe(source.sessionId);
  expect(requests.at(-1)?.tools.length).toBeGreaterThan(0);
  expect(text(requests.at(-1) as Request)).toContain('我现在重新提问');
});
