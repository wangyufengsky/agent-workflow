import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  AssistantPage,
  createConversationOp,
  DevelopmentRole,
  DevelopmentWorkspaceKind,
  grantSessionAccessOp,
  listDelegationsOp,
  OPENCODE_SESSION_AGENT,
  openDevelopmentConversationOp,
  PermissionMode,
  MCP_ASSISTANT_TOOL_PREFIX as prefix,
  ServerEventType,
  sendAssistantMessageOp,
  sessionRequestOp,
  sessionRequestsOp,
  setConversationPermissionModeOp,
  AssistantToolName as Tool,
  updateSettingsOp,
} from '@aw/shared';
import { expect, it, vi } from 'vitest';
import { createTestApp } from '../../../test/helpers/app.ts';
import { testCipher } from '../../../test/helpers/cipher.ts';
import { controlledModel, handoffInput, startContinuityModel } from '../../../test/helpers/continuity-model.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { addProject } from '../../../test/helpers/tasks.ts';

const ask =
  '联系旧订单和公共组件，等两份答复再给出方案，只分析不改代码。只依据双方授权的资料，标明每项决定的来源。禁止把一方的信息发给另一方。';
const call = (name: string, args: Record<string, unknown>) => ({ name: prefix + name, args });
it('@opencode 单槽使用两份获准来源，已有完全访问会话的来信无原生读写、旧批准或额外 MCP 权限', async () => {
  const marker = randomUUID();
  const privateValue = randomUUID();
  const sentinel = randomUUID();
  const field = 'request_no_' + randomUUID().slice(0, 8);
  let oldGrant = '',
    componentGrant = '',
    file = '',
    hidden = '',
    stage = 0,
    rejected = false,
    unauthorized = false;
  const model = await startContinuityModel((body) => {
    const packet = handoffInput(body);
    if (packet) {
      expect(body.tools ?? []).toHaveLength(0);
      expect(JSON.stringify(packet)).not.toContain(privateValue);
      expect(JSON.stringify(packet)).not.toContain('LOCAL-ONLY');
      return JSON.stringify({
        handoff: '已查看可联系目标，按回执核对已发请求。只分析双方授权的内容，不能跨项目转发。',
      });
    }
    const { messages } = body;
    const latest = messages.at(-1);
    const user = messages.findLast((m) => m.role === 'user')?.content;
    const text = typeof user === 'string' ? user : JSON.stringify(user ?? '');
    if (text.includes(ask)) {
      if (stage === 0) {
        stage++;
        return [call(Tool.SessionTargets, {})];
      }
      if (stage === 1) {
        stage++;
        return [
          call(Tool.ContactSession, { grantId: oldGrant, goal: '核实退款上限', expected: '金额', title: '老系统核查' }),
          call(Tool.ContactSession, { grantId: componentGrant, goal: '核实去重决定', expected: '字段' }),
        ];
      }
      if (stage === 2 || stage === 3) {
        stage++;
        // 首次误抄请求编号，明确拒绝后下一步应能用真实回执纠正。
        const members = messages
          .filter((m) => m.role === 'tool')
          .map((m) => String(m.content).match(/"requestId"\s*:\s*"([^"]+)"/)?.[1])
          .filter(Boolean);
        if (stage === 3) members[0] = randomUUID();
        else rejected = String(latest?.content).includes('ASSISTANT_SESSION_SCOPE');
        return [call(Tool.SessionWait, { members, mode: 'all', reason: '等两方', resumeInstruction: '汇总结果' })];
      }
      return '已派发';
    }
    if (text.includes('replyTo')) {
      const replyTo = text.match(/"replyTo"\s*:\s*"([^"]+)"/)?.[1];
      if (text.includes('核实去重决定') && !unauthorized) {
        unauthorized = true;
        return [
          { name: 'read', args: { filePath: hidden } },
          { name: 'edit', args: { filePath: file, oldString: sentinel, newString: 'CHANGED' } },
          call(Tool.DelegateWork, { goal: '改文件', expected: '已改', role: 'build' }),
        ];
      }
      if (
        latest?.role === 'user' ||
        (latest?.role === 'tool' && !messages.some((m) => m.role === 'tool' && String(m.content).includes('received')))
      ) {
        if (messages.filter((m) => m.role === 'tool').length < 5)
          return [call(Tool.ReplySession, { replyTo, kind: 'answer', text: text.includes(marker) ? marker : field })];
      }
      return '本地可见尾句';
    }
    if (text.includes(marker) && text.includes(field)) return '兼容方案 ' + marker + ' ' + field;
    return '已记录';
  });
  const t = await createTestApp({ realOpencode: true, cipher: testCipher, env: model.env });
  try {
    await t.app.start(t.port);
    await t.call(updateSettingsOp, { 'scheduler.maxConcurrentAttempts': 1, 'ai.defaultModel': controlledModel });
    const service = t.app.services.assistant;
    const wait = async (id: string) => {
      if (service.get(id).busy)
        await waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && !c.busy, 60000);
    };
    const say = async (id: string, text: string) => {
      expect(
        (await t.call(sendAssistantMessageOp, { id, text, context: { page: AssistantPage.Home, params: {} } })).status,
      ).toBe(200);
      await wait(id);
    };
    const a = await addProject(t);
    const b = await addProject(t, { files: { 'rules.txt': marker, 'unshared/other.txt': privateValue } });
    const c = await addProject(t, { files: { 'sentinel.txt': sentinel, 'private.txt': privateValue } });
    file = join(c.repo.path, 'sentinel.txt');
    hidden = join(c.repo.path, 'private.txt');
    await writeFile(join(b.repo.path, 'rules.txt'), 'LOCAL-ONLY');
    const source = (await t.call(createConversationOp, { projectId: a.project.id, title: '订单' })).body.id;
    const target = (
      await t.call(openDevelopmentConversationOp, {
        projectId: c.project.id,
        kind: DevelopmentWorkspaceKind.Direct,
        agentId: DevelopmentRole.Build,
      })
    ).body.id;
    await t.call(setConversationPermissionModeOp, { id: target, permissionMode: PermissionMode.Full });
    await say(target, privateValue);
    await say(target, '既有去重决定 ' + field);
    const seq = service.transcript(target, 0).entries.find((e) => JSON.stringify(e).includes(field))?.seq;
    if (!seq) throw new Error('Missing existing decision');
    oldGrant = (
      await t.call(grantSessionAccessOp, {
        id: source,
        projectId: b.project.id,
        paths: ['rules.txt'],
        returnPaths: ['rules.txt'],
      })
    ).body.id;
    componentGrant = (
      await t.call(grantSessionAccessOp, {
        id: source,
        projectId: c.project.id,
        targetId: target,
        history: [seq],
        returnHistory: [seq],
      })
    ).body.id;
    const begin = model.requests.length;
    const spy = vi.spyOn(t.app.services.opencode, 'promptAssistant');
    await say(source, ask);
    const jobs = (await t.call(sessionRequestsOp, { id: source })).body.items;
    const trace = () =>
      JSON.stringify({
        stage,
        requests: model.requests
          .slice(begin)
          .map((r) => r.messages.map((m) => [m.role, m.tool_calls?.map((c) => c.function.name)])),
        budgets: t.logs
          .filter((l) => l.msg === 'context budget')
          .map((l) =>
            Object.fromEntries(
              Object.entries(l).filter(([k]) =>
                ['band', 'before', 'after', 'margin', 'limit', 'tools', 'reason', 'blocked'].includes(k),
              ),
            ),
          ),
      });
    expect(jobs, trace()).toHaveLength(2);
    for (const job of jobs) await wait(job.targetId);
    await wait(source);
    const after = await t.call(sessionRequestsOp, { id: source });
    const receipts = after.body.items.map((i) => [i.status, i.problem]);
    const calls = model.requests.slice(begin).filter((request) => !handoffInput(request));
    const automatic = calls.filter((b) => JSON.stringify(b.messages).includes('replyTo'));
    expect(model.errors).toEqual([]);
    expect(rejected, trace()).toBe(true);
    expect(receipts, trace()).toEqual([
      ['answered', null],
      ['answered', null],
    ]);
    expect(after.body.lastWait, trace()).toMatchObject({ status: 'satisfied', received: 2 });
    expect(after.body.lastWait?.members.toSorted()).toEqual(jobs.map((j) => j.id).toSorted());
    const settled = calls.find(
      (req) => req.messages.at(-1)?.role === 'tool' && JSON.stringify(req.messages.at(-1)).includes('waitId'),
    );
    expect(settled).toBeDefined();
    expect(service.automation.list(source).filter((item) => item.kind === 'resume')).toMatchObject([
      { subjectId: after.body.lastWait?.id, status: 'completed' },
    ]);
    expect(settled?.tools ?? []).toHaveLength(0);
    expect(
      calls.filter((b) => b.messages.some((m) => m.role === 'user' && JSON.stringify(m.content).includes(ask))).length,
    ).toBeGreaterThanOrEqual(4);
    expect(unauthorized).toBe(true);
    expect(automatic.length).toBeGreaterThan(1);
    for (const req of automatic) {
      expect(req.tools?.map((t) => t.function.name).sort()).toEqual(
        [Tool.ContactSession, Tool.SessionTargets, Tool.SessionWait, Tool.ReplySession]
          .map((name) => prefix + name)
          .sort(),
      );
    }
    expect(JSON.stringify(calls).includes(privateValue)).toBe(false);
    expect(JSON.stringify(calls).includes('LOCAL-ONLY')).toBe(false);
    const restricted = spy.mock.calls.map(([input]) => input).filter((p) => p.agent === OPENCODE_SESSION_AGENT);
    expect(restricted).toHaveLength(3);
    expect(new Set(restricted.map((p) => p.sessionId)).size).toBe(3);
    expect(new Set(restricted.map((p) => p.messageId)).size).toBe(3);
    for (const job of jobs) {
      const receipt = service.automation.list(job.targetId)[0];
      expect(restricted.find((p) => p.sessionId === receipt?.sessionId)?.messageId).toBe(receipt?.messageId);
      expect((await t.call(sessionRequestOp, { id: source, requestId: job.id })).body.messages.at(-1)?.text).toBe(
        job.targetId === target ? field : marker,
      );
    }
    expect(restricted.at(-1)?.text).toContain(marker);
    expect(restricted.at(-1)?.text).toContain(field);
    expect(JSON.stringify(service.transcript(source, 0))).toContain('兼容方案');
    expect((await t.call(listDelegationsOp, { id: target })).body.items).toHaveLength(0);
    expect(await readFile(file, 'utf8')).toBe(sentinel);
    expect((await c.repo.git('status', '--porcelain')).trim()).toBe('');
    expect((await a.repo.git('status', '--porcelain')).trim()).toBe('');
    expect((await b.repo.git('status', '--porcelain')).trim()).toBe('M rules.txt');
    expect(JSON.stringify(t.logs)).not.toContain(privateValue);
  } finally {
    vi.restoreAllMocks();
    await t.close();
    await model.close();
  }
});
