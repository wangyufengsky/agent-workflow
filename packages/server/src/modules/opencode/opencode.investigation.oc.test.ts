import { randomUUID } from 'node:crypto';
import { symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  beginSessionContactOp,
  compactAssistantOp,
  contactSessionOp,
  createConversationOp,
  getConversationOp,
  grantSessionAccessOp,
  MCP_ASSISTANT_TOOL_PREFIX as prefix,
  readSessionSourceOp,
  revokeSessionAccessOp,
  ServerEventType,
  sendAssistantMessageOp,
  sessionRequestOp,
  sessionRequestsOp,
  AssistantToolName as Tool,
  updateSettingsOp,
} from '@aw/shared';
import { expect, it } from 'vitest';
import { createTestApp } from '../../../test/helpers/app.ts';
import {
  controlledModel,
  handoffInput,
  handoffReply,
  startContinuityModel,
} from '../../../test/helpers/continuity-model.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { addProject } from '../../../test/helpers/tasks.ts';

const inspect = prefix + Tool.InspectSession;
const field = (key: string, s: string) =>
  s.replaceAll('\\', '').match(new RegExp('"' + key + '"\\s*:\\s*"([^"]+)"', 'u'))?.[1];
const call = (args: Record<string, unknown>) => [{ name: inspect, args }];

it('@opencode R4a 已授权目录固定版本，独立会话搜索未预选文件、按行取证，传回来源并撤销', async () => {
  const filename = 'lib/checkout/' + randomUUID() + '.ts';
  const hidden = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const key = randomUUID();
  const marker = 'investigate-' + randomUUID();
  let phase = 0,
    searched = false,
    read = false,
    verified = false;
  const model = await startContinuityModel(({ messages, tools }) => {
    const input = String(messages.findLast((m) => m.role === 'user')?.content);
    if (!input.includes(marker)) return '已归档';
    const requestId = field('requestId', input);
    const replyTo = field('replyTo', input);
    const commit = field('commit', input);
    if (!requestId || !replyTo || !commit || !tools?.some((t) => t.function.name === inspect)) return '缺少查询能力';
    const receipt = String(messages.at(-1)?.content).replaceAll('\\', '');
    phase++;
    if (phase === 1 && input.includes('findPaymentKey') && !input.includes(filename))
      return call({ action: 'detail', requestId });
    if (
      phase === 2 &&
      receipt.includes(commit) &&
      receipt.includes('"directories":["lib/checkout"]') &&
      !receipt.includes('"messages":')
    )
      return call({ action: 'directory', path: 'lib/checkout', requestId });
    if (phase === 3 && receipt.includes(filename))
      return call({ action: 'search', path: 'lib/checkout', query: 'findPaymentKey', requestId });
    if (phase === 4 && receipt.includes(filename) && receipt.includes('"line":2')) {
      searched = true;
      return call({ action: 'read', requestId, path: field('path', receipt), start: 3, lines: 1 });
    }
    if (phase === 5 && receipt.includes(key) && receipt.includes(commit) && receipt.includes('"start":3')) {
      read = true;
      return call({ action: 'search', path: 'lib/checkout', query: 'function', requestId });
    }
    if (phase === 6 && receipt.includes(filename) && receipt.includes('"line":2') && !receipt.includes(key)) {
      const source = messages.find((m) => m.role === 'tool' && String(m.content).includes(key));
      const paired = messages.flatMap((m) => m.tool_calls ?? []).find((c) => c.id === source?.tool_call_id);
      if (paired?.function.name !== inspect || field('action', paired.function.arguments) !== 'read')
        return '缺少已核实的原文';
      verified = true;
      return [
        {
          name: prefix + Tool.ReplySession,
          args: { replyTo, kind: 'answer', text: commit + ' ' + filename + ' L3 ' + key },
        },
      ];
    }
    return '已核实';
  }, 88000);
  const t = await createTestApp({ realOpencode: true, env: model.env });
  try {
    await t.app.start(t.port);
    await t.call(updateSettingsOp, {
      'ai.contextEngine': true,
      'scheduler.maxConcurrentAttempts': 1,
      'ai.defaultModel': controlledModel,
    });
    const a = await addProject(t);
    const b = await addProject(t, {
      files: {
        'guide.md': '请在授权范围搜索 findPaymentKey 并读下一行',
        [filename]: '// test\nfunction findPaymentKey() {\n return "' + key + '";\n}',
        'other/foreign.ts': String(hidden[0]),
        'lib/private/local.ts': String(hidden[1]),
        'lib/checkout/.hidden': String(hidden[2]),
      },
    });
    await symlink('../../other/foreign.ts', join(b.repo.path, 'lib/checkout/linked.ts'));
    await b.repo.git('add', '-A');
    await b.repo.git('commit', '-qm', 'link');
    const commit = (await b.repo.git('rev-parse', 'HEAD')).trim();
    await writeFile(join(b.repo.path, filename), String(hidden[3]));
    await b.repo.git('commit', '-qam', 'next');
    const { id } = (await t.call(createConversationOp, { projectId: a.project.id })).body;
    const params = {
      id,
      clientKey: randomUUID(),
      projectId: b.project.id,
      commit,
      goal: marker,
      expected: '带行号和版本的结论',
      paths: ['guide.md'],
      returnPaths: ['guide.md'],
      directories: ['lib'],
      returnDirectories: ['lib/checkout'],
    };
    const row = await t.call(beginSessionContactOp, params);
    expect(row.status).toBe(201);
    const { id: requestId, targetId, grantId } = row.body;
    expect((await t.call(beginSessionContactOp, params)).body.targetId).toBe(targetId);
    expect((await t.call(getConversationOp, { id: targetId })).body.projectId).toBe(b.project.id);
    await waitForEvent(
      t.app.events,
      ServerEventType.AssistantUpdated,
      (c) => c.id === targetId && !c.busy && !!c.usage.latest,
      40000,
    );
    const detail = (await t.call(sessionRequestOp, { id, requestId })).body;
    expect(model.errors).toEqual([]);
    expect(
      { searched, read, verified },
      JSON.stringify({
        phase,
        steps: model.requests.map((r) => [
          r.tools?.some((t) => t.function.name === inspect),
          JSON.stringify(r.messages).includes(marker),
          JSON.stringify(r.messages).includes('findPaymentKey'),
          JSON.stringify(r.messages).includes(filename),
        ]),
        status: detail.status,
        problem: detail.problem,
      }),
    ).toEqual({ searched: true, read: true, verified: true });
    expect(detail.messages.at(-1)?.text).toContain(filename + ' L3 ' + key);
    const afterReply = model.requests.find((r) =>
      r.messages.some((m) => m.tool_calls?.some((c) => c.function.name === prefix + Tool.ReplySession)),
    );
    expect(afterReply).toBeDefined();
    expect(afterReply?.messages.some((m) => m.role === 'tool' && String(m.content).includes(key))).toBe(false);
    expect(detail).toMatchObject({ commit, citations: [{ path: filename, start: 3, end: 3 }] });
    const observed = JSON.stringify(model.requests);
    for (const secret of hidden) expect(observed.includes(secret)).toBe(false);
    expect(observed.includes('linked.ts')).toBe(false);
    const link = { id, requestId, path: filename, start: 3, lines: 1 };
    expect((await t.call(readSessionSourceOp, link)).body).toMatchObject({ commit, text: ' return "' + key + '";' });
    for (const path of [
      'lib/checkout/linked.ts',
      'lib/checkout/../private/local.ts',
      'lib/private/local.ts',
      'lib/checkout/.hidden',
      'other/foreign.ts',
    ])
      expect((await t.call(readSessionSourceOp, { ...link, path })).status).toBe(403);
    await t.call(revokeSessionAccessOp, { id, grantId });
    expect((await t.call(readSessionSourceOp, link)).status).toBe(403);
    for (const { repo } of [a, b]) expect(await repo.git('status', '--porcelain')).toBe('');
  } finally {
    await t.close();
    await model.close();
  }
}, 90000);

it('@opencode R5 七次仅通知不唤醒，冷启分页发现第一条及末条长材料。并发插入不影响游标，撤权后拒读', async () => {
  const first = randomUUID(),
    last = randomUUID(),
    marker = randomUUID();
  let targetId = '',
    owner = '',
    projectId = '',
    seventh = '',
    firstId = '',
    revoked = false;
  let phase = 0,
    foundFirst = false,
    foundLast = false,
    rejected = false,
    foreign = false;
  let pending = async () => {};
  const pages: number[] = [];
  const model = await startContinuityModel(async (body) => {
    const packet = handoffInput(body);
    if (packet) {
      expect(body.tools ?? []).toHaveLength(0);
      expect(JSON.stringify(packet)).not.toContain(first);
      expect(JSON.stringify(packet)).not.toContain(last);
      return handoffReply('已分页查看通知。继续前须重新核对当前会话的查阅权限。');
    }
    const { messages, tools } = body;
    const input = String(messages.findLast((m) => m.role === 'user')?.content);
    if (!input.includes(marker) || !tools?.length) return '已收到';
    const receipt = String(messages.at(-1)?.content).replaceAll('\\', '');
    const next = Number(receipt.match(/"next":(\d+)/u)?.[1]);
    const all = JSON.stringify(messages);
    if (revoked) {
      if (all.includes(last) || all.includes(first)) throw new Error('Revoked inbox body was replayed');
      if (foreign) {
        rejected = receipt.includes('not authorized');
        return '无法访问';
      }
      foreign = true;
      return call({ action: 'material', requestId: seventh });
    }
    ++phase;
    if (phase === 1 && all.includes('inspect_session_request') && !all.includes(last) && !all.includes(first))
      return call({ action: 'list' });
    if (phase === 2 && field('requestId', receipt) === seventh && next) {
      await pending();
      return call({ action: 'list', before: next });
    }
    if (phase === 3 && receipt.includes(firstId))
      return call({ action: 'material', requestId: field('requestId', receipt) });
    if (phase === 4 && receipt.includes(first)) {
      foundFirst = true;
      return call({ action: 'material', requestId: seventh });
    }
    if (phase >= 5 && phase <= 10) {
      pages.push(receipt.length);
      if (receipt.includes(last)) {
        foundLast = true;
        return '两份材料均已核实';
      }
      if (next) return call({ action: 'material', requestId: seventh, offset: next });
    }
    return '缺少可用材料';
  }, 88000);
  let t = await createTestApp({ realOpencode: true, env: model.env });
  try {
    await t.app.start(t.port);
    await t.call(updateSettingsOp, {
      'ai.contextEngine': true,
      'scheduler.maxConcurrentAttempts': 1,
      'ai.defaultModel': controlledModel,
    });
    projectId = (await addProject(t)).project.id;
    const create = async () => (await t.call(createConversationOp, { projectId })).body.id;
    targetId = await create();
    owner = await create();
    const grantId = (await t.call(grantSessionAccessOp, { id: owner, targetId, projectId })).body.id;
    const notice = async (n: number, material: string) => {
      const response = await t.call(contactSessionOp, {
        id: owner,
        grantId,
        clientKey: randomUUID(),
        notice: true,
        goal: '通知 ' + n,
        expected: '仅通知',
        material,
      });
      expect(response.status).toBe(201);
      return response.body.id;
    };
    firstId = await notice(1, first);
    for (let i = 2; i < 7; i++) await notice(i, '普通通知');
    seventh = await notice(7, '🟦正文'.repeat(950) + last);
    expect((await t.call(sessionRequestsOp, { id: targetId })).body.total).toBe(7);
    const { dataDir } = t;
    await t.close();
    t = await createTestApp({ realOpencode: true, env: model.env, dataDir });
    await t.app.start(t.port);
    pending = async () => {
      await notice(8, '并发通知');
    };
    expect(model.requests).toHaveLength(0);
    const check = async (id: string) => {
      const idle = waitForEvent(
        t.app.events,
        ServerEventType.AssistantUpdated,
        (c) => c.id === id && !c.busy && !!c.usage.latest,
        40000,
      );
      expect(
        (
          await t.call(sendAssistantMessageOp, {
            id,
            text: '分页查通知，核对首尾 ' + marker,
            context: { page: 'home', params: {} },
          })
        ).status,
      ).toBe(200);
      expect((await idle).usage.latest?.status).toBe('completed');
    };
    await check(targetId);
    expect(model.errors).toEqual([]);
    expect({ foundFirst, foundLast }, JSON.stringify({ phase, pages })).toEqual({ foundFirst: true, foundLast: true });
    expect(pages.length).toBeGreaterThan(1);
    expect(Math.max(...pages)).toBeLessThan(2400);
    const rows = (await t.call(sessionRequestsOp, { id: targetId })).body.items;
    expect(rows.filter((r) => 'retrievedAt' in r && r.retrievedAt).map((r) => r.id)).toEqual([seventh, firstId]);
    expect((await t.call(compactAssistantOp, { id: targetId })).status).toBe(204);
    expect(model.requests.filter(handoffInput)).toHaveLength(1);
    revoked = true;
    await check(await create());
    expect(rejected).toBe(true);
    foreign = false;
    rejected = false;
    await t.call(revokeSessionAccessOp, { id: owner, grantId });
    await check(targetId);
    expect(rejected).toBe(true);
    expect(model.errors).toEqual([]);
  } finally {
    await t.close();
    await model.close();
  }
}, 120000);
