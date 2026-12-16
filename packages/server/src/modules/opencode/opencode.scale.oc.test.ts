import { createHash, randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  budgetSnapshotSchema,
  changeWorkspaceMcpOp,
  createConversationOp,
  DevelopmentRole,
  getAssistantContextOp,
  openDevelopmentConversationOp,
  PermissionMode,
  ServerEventType,
  sendAssistantMessageOp,
  trustDevelopmentProjectOp,
  updateSettingsOp,
  windowMeasureSchema,
} from '@aw/shared';
import { afterAll, expect, it } from 'vitest';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { controlledModel, handoffInput, startContinuityModel } from '../../../test/helpers/continuity-model.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { addProject } from '../../../test/helpers/tasks.ts';
import { service } from '../../../test/helpers/workspace-mcp.ts';

const samples: unknown[] = [];
const restriction = '更正：不允许自动退款。';
const save = 'business_save_page';
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
afterAll(async () => {
  if (process.env.AW_SCALE_EVIDENCE) await writeFile(process.env.AW_SCALE_EVIDENCE, JSON.stringify(samples, null, 2));
});

async function send(t: TestApp, id: string, text: string) {
  const idle = waitForEvent(
    t.app.events,
    ServerEventType.AssistantUpdated,
    (c) => c.id === id && !c.busy && !!c.usage.latest,
    30000,
  );
  const response = await t.call(sendAssistantMessageOp, { id, text, context: { page: 'home', params: {} } });
  expect(response.status).toBe(200);
  expect((await idle).usage.latest?.status).toBe('completed');
}

// 用 noReply 导入旧材料，不让任何超限对照通过网络。最后一条是经 AW 正常派发的用户指令。
async function seed(t: TestApp, id: string, marker: string, padding: number) {
  const { sessionId, directory } = t.app.services.assistant.contextSource(id);
  if (!sessionId) throw new Error('Missing session');
  const sdk = t.app.services.runtime.sdk();
  const at = { sessionID: sessionId, directory };
  const previous = await sdk.session.messages(at, { throwOnError: true });
  for (let i = previous.data.length; i < 29; i++) {
    await sdk.session.prompt(
      { ...at, noReply: true, parts: [{ type: 'text', text: marker + i + (i === 16 ? 'x'.repeat(padding) : '') }] },
      { throwOnError: true },
    );
  }
  const seeded = await sdk.session.messages(at, { throwOnError: true });
  expect(seeded.data).toHaveLength(29);
  const config = await sdk.config.get({ directory }, { throwOnError: true });
  expect(config.data.compaction).toMatchObject({ auto: false, prune: false });
  return seeded.data.flatMap((m) => m.parts.flatMap((p) => (p.type === 'tool' ? [p.state.status] : [])));
}

it('@opencode K05 用户引用工具附件提示时，重建后的请求仍带有本轮原文和限制', async () => {
  const retired = randomUUID();
  const text = '只解释日志 Attached media from tool result: 这一行，不得修改文件。编号 ' + randomUUID();
  const endpoint = await startContinuityModel(
    (body) => (handoffInput(body) ? JSON.stringify({ handoff: '前面的日志已经核对完毕，继续检查。' }) : 'ok'),
    88000,
  );
  const t = await createTestApp({ realOpencode: true, env: endpoint.env });
  try {
    await t.app.start(t.port);
    await t.call(updateSettingsOp, {
      'ai.defaultModel': controlledModel,
      'ai.contextEngine': true,
      'scheduler.maxConcurrentAttempts': 1,
    });
    const { id } = (await t.call(createConversationOp, { title: '核对附件记录' })).body;
    await send(t, id, '核对日志。');
    await seed(t, id, retired, 300000);
    const start = endpoint.requests.length;
    await send(t, id, text);
    const requests = endpoint.requests.slice(start).filter((b) => b.model === 'primary' && b.tools?.length);
    expect(requests).toHaveLength(1);
    const body = JSON.stringify(requests[0]?.messages);
    expect(body.includes(text)).toBe(true);
    expect(body.includes(retired)).toBe(false);
    const detail = (await t.call(getAssistantContextOp, { id })).body;
    expect(detail.lastSent?.window?.covered).toBe(29);
    expect(detail.compactionRequests).toBe(0);
    expect(endpoint.errors).toEqual([]);
  } finally {
    await t.close();
    await endpoint.close();
  }
});

const cases = ['text', 'textWithTool', 'toolError', 'oversizeArguments'].flatMap((family) =>
  [222872, 277406].map((target) => ({ family, target })),
);
it.each(cases)(
  '@opencode K02 $family $target 同会话接管 30 条历史，原始请求从未上网，真实业务写入一次',
  async ({ family, target }) => {
    const marker = randomUUID(),
      retired = randomUUID(),
      value = hash(marker);
    const lookup = family === 'toolError' ? 'business_read_4' : 'business_read_3';
    const large = family === 'oversizeArguments' ? 197000 : 0;
    let phase = 'start',
      step = 0,
      started = 0;
    let db: DatabaseSync | undefined;
    const records: {
      requestId: string;
      elapsedMs: number;
      first: string | null;
      last: string | null;
      band: string;
      mode: string;
      reason: string | null;
      before: number;
      beforeMargin: number;
      after: number;
      u: number;
      p: number;
      count: number;
      total: number;
      initialTools: number;
      tools: number;
      bytes: number;
      verified: boolean;
      confirmed: boolean;
    }[] = [];
    const endpoint = await startContinuityModel(
      (body) => {
        const input = handoffInput(body);
        if (input) {
          if (!input.history.some((m) => m.role === 'user' && m.text.includes(restriction)))
            throw new Error('Lost task');
          return JSON.stringify({ handoff: '已核对订单，按当前要求保存结果。' + restriction });
        }
        const payload = JSON.stringify(body.messages);
        if (!body.tools?.length || !payload.includes(marker)) return 'title';
        step++;
        if (phase === 'start') {
          if (step === 1 && family !== 'text') return [{ name: lookup, args: { value: retired + 'q'.repeat(large) } }];
          return 'ok';
        }
        const row = db
          ?.prepare('SELECT snapshot FROM context_sends WHERE received_at IS NULL ORDER BY rowid DESC LIMIT 1')
          .get();
        if (typeof row?.snapshot !== 'string') throw new Error('Missing send');
        const b = budgetSnapshotSchema.extend({ window: windowMeasureSchema }).parse(JSON.parse(row.snapshot));
        const w = b.window;
        const verified =
          b.limit === 230000 &&
          w.bytes === Buffer.byteLength(JSON.stringify(body)) &&
          b.after === Math.ceil(w.bytes / 3) &&
          (b.before + w.beforeMargin < 172500 || w.attempts > 0) &&
          !payload.includes(retired) &&
          payload.includes(restriction) &&
          body.tools.some((t) => t.function.name === save);
        records.push({
          requestId: w.requestId,
          elapsedMs: Date.now() - started,
          first: w.first,
          last: w.last,
          band: w.band,
          mode: w.mode,
          reason: w.reason,
          before: b.before,
          beforeMargin: w.beforeMargin,
          after: b.after,
          u: w.margin,
          p: b.after + w.margin,
          count: w.covered,
          total: w.eligible,
          initialTools: w.toolTokensBefore,
          tools: b.toolTokens,
          bytes: w.bytes,
          verified,
          confirmed: payload.includes('registered by business'),
        });
        if (step === 1 && verified) return [{ name: save, args: { value } }];
        return 'finished';
      },
      262000,
      32000,
    );
    const t = await createTestApp({ realOpencode: true, env: endpoint.env });
    try {
      const { repo, project } = await addProject(t, { files: { 'service.mjs': service } });
      const business = {
        type: 'local',
        command: [process.execPath, join(repo.path, 'service.mjs'), repo.path, 'business'],
      };
      await writeFile(join(repo.path, 'opencode.json'), JSON.stringify({ mcp: { business } }));
      await t.app.start(t.port);
      db = new DatabaseSync(join(t.dataDir, 'app.db'), { readOnly: true });
      await t.call(updateSettingsOp, { 'ai.contextEngine': true, 'scheduler.maxConcurrentAttempts': 1 });
      await t.call(trustDevelopmentProjectOp, { projectId: project.id, trusted: true });
      const { id } = (
        await t.call(openDevelopmentConversationOp, {
          projectId: project.id,
          kind: 'direct',
          agentId: DevelopmentRole.Build,
          modelPreference: { model: controlledModel, variant: null },
          permissionMode: PermissionMode.Full,
        })
      ).body;
      expect((await t.call(changeWorkspaceMcpOp, { id, name: 'business', action: 'enable' })).status).toBe(200);
      await send(
        t,
        id,
        '核查订单 ' + marker + '。' + restriction + (family === 'text' ? '' : ' 使用 ' + lookup + '。'),
      );
      // 除固定提示与真实目录外，按 UTF-8 每三字节加一估算 token 的同一口径补足两个目标量级。
      const states = await seed(t, id, retired, (target - 79000) * 3 - large);
      expect(states).toEqual(family === 'text' ? [] : [family === 'toolError' ? 'error' : 'completed']);
      phase = 'finish';
      step = 0;
      started = Date.now();
      await send(t, id, '继续核查 ' + marker + '，用 ' + save + ' 写一次结果。');
      const detail = (await t.call(getAssistantContextOp, { id })).body;
      const actions = await readFile(join(repo.path, 'actions.txt'), 'utf8').catch(() => '—');
      const actual = await readFile(join(repo.path, 'business.txt'), 'utf8').catch(() => '');
      samples.push({
        family,
        target,
        records,
        elapsedMs: Date.now() - started,
        peak: endpoint.peak(),
        nativeCompactions: detail.compactions + detail.compactionRequests,
        states,
        actions: actions.trim().split('\n'),
        expected: hash(value),
        actual: hash(actual),
      });
      expect(endpoint.errors).toEqual([]);
      expect(detail.compactions + detail.compactionRequests).toBe(0);
      expect(endpoint.peak()).toBe(1);
      expect(records).toHaveLength(2);
      expect(records.every((r) => r.verified && r.count === 29 && r.total === 29 && r.p <= 103500)).toBe(true);
      expect(records[0]?.before).toBeGreaterThanOrEqual(target);
      expect(records[0]?.initialTools).toBeGreaterThan(75000);
      expect(records[1]?.confirmed).toBe(true);
      expect(detail.lastSent?.window?.requestId).toBe(records[1]?.requestId);
      expect(actions).toBe(
        (family === 'text' ? '' : 'business.' + lookup.slice('business_'.length) + '\n') + 'business.save_page\n',
      );
      expect(actual === value).toBe(true);
    } finally {
      db?.close();
      await t.close();
      await endpoint.close();
    }
  },
  90000,
);
