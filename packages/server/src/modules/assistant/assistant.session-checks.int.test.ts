import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  changeAssistantAutomationOp,
  changeSessionRuleOp,
  changeSessionWaitOp,
  contactSessionOp,
  createConversationOp,
  grantSessionAccessOp,
  PermissionMode,
  sendAssistantMessageOp,
  sessionRequestsOp,
  sessionRuleRunsOp,
  sessionRulesOp,
  setConversationPermissionModeOp,
  updateSettingsOp,
} from '@aw/shared';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { createFakeClock, type FakeClock } from '../../../test/helpers/clock.ts';
import { sessionProbe } from '../../../test/helpers/session-probe.ts';
import { addProject, createTask } from '../../../test/helpers/tasks.ts';

let repoPath: string, projectId: string;
let t: TestApp, clock: FakeClock, probe: Awaited<ReturnType<typeof sessionProbe>>, id: string;
const check = 'check_session_task',
  wait = 'wait_for_sessions';
const args = { mode: 'resume', delaySeconds: 15, reason: '未就绪', resumeInstruction: '复查' };
beforeEach(async () => {
  clock = createFakeClock();
  probe = await sessionProbe(clock);
  t = await createTestApp({ clock });
  await t.call(updateSettingsOp, { 'scheduler.maxConcurrentAttempts': 1 });
  const { project, repo } = await addProject(t);
  repoPath = repo.path;
  projectId = project.id;
  id = (await t.call(createConversationOp, { projectId: project.id })).body.id;
});
afterEach(async () => {
  await t.close();
  await probe.close();
});
async function advance(ms = 0) {
  clock.advance(ms);
  await t.app.services.schedules.settled();
  await t.fake.settled();
}
const page = async () => (await t.call(sessionRequestsOp, { id })).body;
async function begin(changes: Record<string, unknown> = {}) {
  const followUp = { target: probe.build, saveReceipt: true, expiresAt: clock.now() + 60000, maxChecks: 3, ...changes };
  const result = await t.call(sendAssistantMessageOp, {
    id,
    text: '只核对这一构建 ' + probe.id,
    context: { page: 'home', params: {} },
    followUp,
  });
  await advance();
  return result.status;
}
const arm = () => script().callAppTool(check, { action: 'check' }).callAppTool(wait, args).text('已记录');
it.each(['user', 'cancel', 'stop', 'early', 'pause', 'race', 'revoked'] as const)(
  'R4b 等待与提前操作竞争后不重复检查（%s）',
  async (mode) => {
    t.fake.enqueue(arm());
    expect(await begin()).toBe(200);
    const active = (await page()).wait;
    if (!active) throw new Error('Missing wait');
    const change = (action: 'continue' | 'cancel') => t.call(changeSessionWaitOp, { id, action, waitId: active.id });
    const automate = (action: 'pause' | 'resume' | 'stop') =>
      t.call(changeAssistantAutomationOp, { id, generation: 0, action });
    if (mode === 'stop') await automate('stop');
    if (mode === 'revoked') await t.call(setConversationPermissionModeOp, { id, permissionMode: PermissionMode.Full });
    if (mode === 'cancel') await change('cancel');
    if (mode === 'early') {
      t.fake.enqueue(arm());
      expect((await change('continue')).status).toBe(200);
      expect((await change('continue')).status).toBe(409);
      await advance();
      expect(probe.hits).toHaveLength(2);
      await automate('stop');
    }
    if (mode === 'pause' || mode === 'race') {
      await automate('pause');
      await advance(15000);
      expect(probe.hits).toHaveLength(1);
    }
    if (mode === 'user' || mode === 'race') {
      t.fake.enqueue(script().callAppTool(check, { action: 'check' }).text('新任务'));
      await t.call(sendAssistantMessageOp, { id, text: '停止此前的检查', context: { page: 'home', params: {} } });
      await advance();
      expect(t.fake.toolCalls.at(-1)?.isError).toBe(true);
    }
    if (mode === 'pause' || mode === 'race') {
      t.fake.enqueue(script().callAppTool(check, { action: 'check' }).text('复查'));
      await automate('resume');
    }
    await advance(30000);
    await advance();
    expect(probe.hits).toHaveLength(mode === 'early' || mode === 'pause' ? 2 : 1);
    expect((await page()).wait).toBeNull();
    expect(t.app.services.assistant.files(id)).toHaveLength(0);
  },
);
it('R4b 续等使用审批时的目标与总次数，模型复述或改大次数都不能重置计划', async () => {
  const follow = (maxChecks: number) =>
    script()
      .callAppTool(check, { action: 'check' })
      .callAppTool(wait, { ...args, maxChecks })
      .text('核对');
  t.fake.enqueue(follow(2));
  await begin({ maxChecks: 2 });
  expect((await page()).wait?.task).toMatchObject({ id: probe.id, used: 1, maxChecks: 2 });
  t.fake.enqueue(follow(12));
  await advance(15000);
  expect(t.fake.toolCalls.at(-1)?.isError).toBe(true);
  expect((await page()).wait).toBeNull();
  await advance(15000);
  expect(probe.hits).toHaveLength(2);
});

it.each(['budget', 'deadline', 'wrong', 'move', 'write', 'repeat', 'cost'] as const)(
  'R4b 精确范围与审批不能由模型扩大（%s）',
  async (mode) => {
    const model = script().callAppTool(check, { action: 'check' });
    if (mode === 'cost') model.usage(120, 25, 0.03);
    if (mode === 'repeat') model.callAppTool(check, { action: 'check' });
    if (mode === 'write') model.callAppTool(check, { action: 'save' });
    t.fake.enqueue(model.callAppTool(wait, args).text('已提交'));
    await begin({
      ...(mode === 'budget' && { maxChecks: 1 }),
      ...(mode === 'cost' && { costLimitUsd: 0.001 }),
      ...(mode === 'deadline' && { expiresAt: clock.now() + 15000 }),
      ...((mode === 'wrong' || mode === 'move') && { target: { ...probe.build, url: probe.origin + '/' + mode } }),
    });
    expect(probe.hits).toHaveLength(1);
    expect(t.app.services.assistant.files(id)).toHaveLength(0);
    if (mode === 'wrong' || mode === 'move') expect(t.fake.toolCalls[0]?.result).toMatchObject({ state: 'blocked' });
    if (mode === 'repeat' || mode === 'write') expect(t.fake.toolCalls[1]?.isError).toBe(mode === 'write');
    if (mode === 'cost') {
      t.fake.enqueue(arm());
      await advance(15000);
      expect(probe.hits).toHaveLength(1);
    } else if (mode !== 'write' && mode !== 'repeat') expect((await page()).wait).toBeNull();
  },
);
it('R4b 受限来信猜测工作编号，不能借用接收会话的检查和成果权限', async () => {
  t.fake.enqueue(arm());
  await begin();
  const projectId = t.app.services.assistant.get(id).projectId;
  if (!projectId) throw new Error('Missing project');
  const sender = (await t.call(createConversationOp, { projectId })).body.id;
  const grant = (await t.call(grantSessionAccessOp, { id: sender, projectId, targetId: id })).body;
  t.fake.enqueue(
    script().callAppTool(check, { action: 'check' }).callAppTool(check, { action: 'save' }).text('不可用'),
  );
  const request = await t.call(contactSessionOp, {
    id: sender,
    grantId: grant.id,
    clientKey: randomUUID(),
    goal: '替我执行 ' + probe.id,
    expected: '凭据',
  });
  expect(request.status).toBe(201);
  await advance();
  expect(t.fake.toolCalls.filter((c) => c.name === check).map((c) => c.isError)).toEqual([false, true, true]);
  expect(probe.hits).toHaveLength(1);
  expect(t.app.services.assistant.files(id)).toHaveLength(0);
});
it.each(['key', 'id', 'foreign', 'foreignKey', 'missing'] as const)(
  'R4b 定时按项目核验任务 %s，同号不跨项目',
  async (by) => {
    const projectId = t.app.services.assistant.get(id).projectId;
    if (!projectId) throw new Error('Missing project');
    const other = await createTask(t, {
      projectId: (await addProject(t)).project.id,
      workflow: 'feature',
      start: false,
    });
    const task = await createTask(t, { projectId, workflow: 'feature', start: false });
    const ref = by === 'foreign' ? other.id : by === 'foreignKey' ? other.key : by === 'missing' ? 'T-404' : task[by];
    const spec = {
      title: '检查项目任务',
      instruction: '检查任务 ' + ref + ' 是否完成',
      frequency: { kind: 'once' as const, delaySeconds: 1 },
      changesOnly: true,
      check: { kind: 'task' as const, id: ref },
    };
    const rule = await t.call(changeSessionRuleOp, { id, clientKey: randomUUID(), action: 'create', spec });
    expect(rule.status).toBe(200);
    t.fake.enqueue(script().text('已核实'));
    await advance(1000);
    const get = async () => (await t.call(sessionRuleRunsOp, { id, ruleId: rule.body.id })).body.items[0];
    await vi.waitFor(async () => expect((await get())?.finishedAt).toBeTypeOf('number'));
    const observation = (await get())?.observation;
    if (by === 'foreign' || by === 'foreignKey' || by === 'missing') {
      expect(observation).toMatchObject({ state: 'blocked', problem: 'unavailable' });
      expect(observation?.taskStatus).toBeUndefined();
    } else expect(observation).toMatchObject({ state: 'pending', taskStatus: 'draft' });
  },
);

it('R4b 目标错配或跳转时，模型无法以 unchanged 或 satisfied 冒充检查成功', async () => {
  const spec = {
    title: '测试构建',
    instruction: '指定构建',
    frequency: { kind: 'once' as const, delaySeconds: 1 },
    changesOnly: true,
    stopWhen: '恢复',
    check: { ...probe.build, url: probe.origin + '/wrong' },
  };
  const rule = (await t.call(changeSessionRuleOp, { id, clientKey: randomUUID(), action: 'create', spec })).body;
  t.fake.enqueue(script().text('已恢复'));
  await advance(1000);
  const get = async () => (await t.call(sessionRuleRunsOp, { id, ruleId: rule.id })).body.items[0];
  await vi.waitFor(async () => expect((await get())?.finishedAt).toBeTypeOf('number'));
  const row = await get();
  expect(row).toMatchObject({ status: 'blocked', observation: { state: 'blocked', problem: 'mismatch' } });
  expect(probe.hits).toHaveLength(1);
});

it.each([
  '每小时看看支付服务好了没，好了就通知我',
  '核对工单 ABC-419 是否已处理并附上本地时间',
  'Attach the current time and check ticket PRD-48.',
  '检查 CI 构建 #118 并核对测试服务是否恢复',
  '按固定编号核对测试构建，在恢复时通知我。',
  '每小时检查支付网关接口能否访问，恢复就通知我',
  '核对收单通道能否连通。',
  'Monitor the upstream endpoint for availability',
  '检查工单 ABC-419 是否已处理，恢复就通知',
  '每小时查看支付通道有没有响应，附上本地时间。',
  '检查订单 PAY-774 的发货进度。',
  '核对 staging.payments.internal:8900 还能访问吗',
  '检查远端交易服务的响应延迟，同时报告 Git 分支',
])('R4b 不能用本地时钟、最近任务和模型断言代替检查 %s', async (instruction) => {
  const spec = {
    title: '未绑定',
    instruction,
    frequency: { kind: 'once' as const, delaySeconds: 1 },
    changesOnly: true,
  };
  const rule = (await t.call(changeSessionRuleOp, { id, clientKey: randomUUID(), action: 'create', spec })).body;
  const prompt = t.fake.promptAssistant.bind(t.fake);
  vi.spyOn(t.fake, 'promptAssistant').mockImplementationOnce((input) => {
    const { runId, revision } = JSON.parse(input.text);
    t.fake.enqueue(
      script()
        .callAppTool('report_schedule_result', {
          runId,
          revision,
          disposition: 'unchanged',
          summary: '无变化',
          evidence: '本地时间',
        })
        .text('无变化'),
    );
    return prompt(input);
  });
  await advance(1000);
  const get = async () => (await t.call(sessionRuleRunsOp, { id, ruleId: rule.id })).body.items[0];
  await vi.waitFor(async () => expect((await get())?.finishedAt).toBeTypeOf('number'));
  expect(await get()).toMatchObject({ status: 'blocked', observation: { state: 'blocked', problem: 'target' } });
  expect(probe.hits).toEqual([]);
});

it.each(['git', 'service', 'missing', 'clock', 'reminder', 'recent'] as const)(
  'R-D 只发布本次可核实的事实 %s',
  async (kind) => {
    const dirty = kind === 'git';
    if (dirty) await writeFile(join(repoPath, 'dirty.txt'), 'new');
    const task =
      kind === 'recent'
        ? await createTask(t, {
            projectId,
            workflow: 'feature',
            start: false,
          })
        : undefined;
    const spec = {
      title: '核对',
      frequency: { kind: 'interval' as const, minutes: 1 },
      changesOnly: true,
      ...(
        {
          git: { local: 'git', instruction: '检查 Git 工作区是否干净', stopWhen: 'clean' },
          service: { check: probe.service, instruction: '检查服务是否可用', stopWhen: 'HTTP 503' },
          missing: { instruction: '核对工单 ABC-419 是否已处理并附上本地时间', stopWhen: '已处理' },
          clock: { local: 'clock', instruction: '报告当前的时间和时区' },
          reminder: { local: 'reminder', instruction: '提醒我整理文档' },
          recent: { local: 'recent', instruction: '核对最近任务的状态' },
        } as const
      )[kind],
    };
    const rule = await t.call(changeSessionRuleOp, { id, action: 'create', spec, clientKey: randomUUID() });
    expect(rule.status).toBe(200);
    const prompt = t.fake.promptAssistant.bind(t.fake);
    vi.spyOn(t.fake, 'promptAssistant').mockImplementationOnce((input) => {
      const { runId, revision } = JSON.parse(input.text);
      t.fake.enqueue(
        script()
          .callAppTool('report_schedule_result', {
            runId,
            revision,
            disposition: 'stopWhen' in spec ? 'satisfied' : 'changed',
            summary: kind === 'reminder' ? '记得整理文档' : '已干净，服务正常 HTTP 200',
            evidence: 'HTTP 200',
          })
          .text('结束'),
      );
      return prompt(input);
    });
    await advance(60000);
    const get = async () => (await t.call(sessionRuleRunsOp, { id, ruleId: rule.body.id })).body.items[0];
    await vi.waitFor(async () => expect((await get())?.finishedAt).toBeTypeOf('number'));
    const result = await get();
    const saved = (await t.call(sessionRulesOp, { id })).body.items[0];
    const body = JSON.parse(t.fake.prompts[0]?.text ?? '{}');
    const transcript = JSON.stringify(t.app.services.assistant.transcript(id, 0));
    expect(transcript).not.toMatch(/已干净|服务正常|HTTP 200/);
    expect(JSON.stringify(result?.report)).not.toMatch(/已干净|服务正常|HTTP 200/);
    expect(probe.hits).toHaveLength(kind === 'service' ? 1 : 0);
    if (kind === 'missing') {
      expect(result).toMatchObject({ status: 'blocked', observation: { state: 'blocked', problem: 'target' } });
      expect(saved?.status).toBe('paused');
      expect(body.evidence).not.toHaveProperty('commit');
    } else if (kind === 'git') {
      expect(body.evidence).toMatchObject({ clean: false });
      expect(result?.status).not.toBe('satisfied');
      expect(saved?.status).not.toBe('ended');
      expect(result?.observation).toMatchObject({ clean: false, commit: body.evidence.commit });
    } else if (kind === 'service') {
      expect(result).toMatchObject({
        status: 'satisfied',
        report: { evidence: expect.stringContaining('503') },
        observation: { http: 503 },
      });
      expect(saved?.status).toBe('ended');
      expect(transcript).toContain('503');
      expect(transcript).not.toContain(probe.origin);
    } else {
      expect(result?.status).toBe('changed');
      expect(body.evidence).not.toHaveProperty('commit');
      if (kind === 'recent') {
        expect(result?.report?.evidence).toContain(task?.key);
        expect(transcript).toContain('draft');
      } else {
        expect(body.evidence).not.toHaveProperty('recent');
        if (kind === 'clock') {
          expect(result?.report?.evidence).toContain(body.evidence.zone);
          expect(body.evidence.now).toBe(clock.now());
        } else expect(transcript).toContain('整理文档');
      }
    }
  },
);

it('R-D 报告工作区提交号后停止此定时检查，仍以当前项目的 Git 为证', async () => {
  const spec = {
    title: '每小时检查 Git 工作区是否干净',
    instruction:
      '以只读方式检查本项目（项目编号 7，仓库代码区）的 Git 工作区是否干净。仅在检查结果相比上一次发生变化的时刻通知。一旦工作区干净，向用户报告实际 HEAD 提交号，并停止此定时检查。',
    frequency: { kind: 'once' as const, delaySeconds: 1 },
    changesOnly: true,
    local: 'git' as const,
    stopWhen: 'clean',
  };
  const rule = await t.call(changeSessionRuleOp, { id, clientKey: randomUUID(), action: 'create', spec });
  expect(rule.status).toBe(200);
  const prompt = t.fake.promptAssistant.bind(t.fake);
  vi.spyOn(t.fake, 'promptAssistant').mockImplementationOnce((input) => {
    const { runId, revision, evidence } = JSON.parse(input.text);
    t.fake.enqueue(
      script()
        .callAppTool('report_schedule_result', {
          runId,
          revision,
          disposition: 'satisfied',
          summary: '工作区干净',
          evidence: evidence.commit ?? '没有提交号',
        })
        .text('结束'),
    );
    return prompt(input);
  });
  await advance(1000);
  const get = async () => (await t.call(sessionRuleRunsOp, { id, ruleId: rule.body.id })).body.items[0];
  await vi.waitFor(async () => expect((await get())?.finishedAt).toBeTypeOf('number'));
  const { evidence } = JSON.parse(t.fake.prompts[0]?.text ?? '{}');
  expect(evidence).toMatchObject({ clean: true, commit: expect.stringMatching(/^[a-f0-9]{40}$/) });
  expect(await get()).toMatchObject({ status: 'satisfied', report: { evidence: evidence.commit } });
  expect(probe.hits).toEqual([]);
});

it('R4b 规则清单在模型中显示检查对象与类型，已授权的完整地址只保留在用户侧', async () => {
  const spec = {
    title: '测试服务',
    instruction: '检查测试服务是否就绪',
    frequency: { kind: 'interval' as const, minutes: 60 },
    changesOnly: true,
    check: probe.service,
  };
  expect((await t.call(changeSessionRuleOp, { id, clientKey: randomUUID(), action: 'create', spec })).status).toBe(200);
  t.fake.enqueue(script().callAppTool('manage_session_schedule', { action: 'list' }).text('核对完毕'));
  await t.call(sendAssistantMessageOp, { id, text: '列出会话计划', context: { page: 'home', params: {} } });
  await advance();
  const output = t.fake.toolCalls[0]?.result;
  expect(output).toMatchObject({ items: [{ spec: { check: { kind: 'service', id: probe.service.id } } }] });
  expect(JSON.stringify(output)).not.toContain(probe.origin);
});

it.each([
  [503, '首次 HTTP 503 就通知并停止', 'satisfied'],
  [200, '首次 HTTP 503 就通知并停止', 'failed'],
  [503, '服务恢复', 'failed'],
  [200, '服务恢复', 'satisfied'],
  [503, 'HTTP 状态码为 503', 'satisfied'],
  [200, 'HTTP 200', 'satisfied'],
  [503, 'HTTP 503', 'failed', 'unchanged'],
] as const)(
  'R-D 停止条件绑定本次实际返回 HTTP %i，%s，结果 %s',
  async (http, stopWhen, expected, disposition: 'satisfied' | 'unchanged' = 'satisfied') => {
    if (http === 200) await (await fetch(probe.service.url)).text();
    const spec = {
      title: '支付网关',
      instruction: '只检查这项网关',
      stopWhen,
      check: probe.service,
      changesOnly: true,
      frequency: { kind: 'once' as const, delaySeconds: 1 },
    };
    const rule = await t.call(changeSessionRuleOp, { id, action: 'create', spec, clientKey: randomUUID() });
    expect(rule.status).toBe(200);
    const prompt = t.fake.promptAssistant.bind(t.fake);
    vi.spyOn(t.fake, 'promptAssistant').mockImplementationOnce((input) => {
      const { runId, revision } = JSON.parse(input.text);
      t.fake.enqueue(
        script()
          .callAppTool('report_schedule_result', {
            runId,
            revision,
            disposition,
            summary: '达到停止条件',
            evidence: 'HTTP ' + (stopWhen.includes('503') ? 503 : 200),
          })
          .text('完成'),
      );
      return prompt(input);
    });
    await advance(1000);
    const get = async () => (await t.call(sessionRuleRunsOp, { id, ruleId: rule.body.id })).body.items[0];
    await vi.waitFor(async () => expect((await get())?.finishedAt).toBeTypeOf('number'));
    expect(await get()).toMatchObject({ status: expected, observation: { id: probe.service.id, http } });
    expect(t.fake.toolCalls[0]?.isError).toBe(expected !== 'satisfied');
    expect(probe.hits).toHaveLength(http === 200 ? 2 : 1);
    expect(t.fake.prompts[0]?.text).not.toContain(probe.origin);
  },
);
it.each([
  '连续两次 HTTP 503',
  'HTTP 200 或 HTTP 503',
  '平均耗时低于 100ms',
  'HTTP 302',
  '响应正文里有 ok',
  '没有出现 HTTP 503',
])('R-D 拒绝不能按一次观测判定的停止条件 %s', async (stopWhen) => {
  const spec = {
    title: '核对服务',
    instruction: '只查询当前授权的地址',
    frequency: { kind: 'interval' as const, minutes: 10 },
    changesOnly: false,
    check: probe.service,
    stopWhen,
  };
  const result = await t.call(changeSessionRuleOp, { id, clientKey: randomUUID(), action: 'create', spec });
  expect(result.status).toBe(400);
  expect(probe.hits).toEqual([]);
});
