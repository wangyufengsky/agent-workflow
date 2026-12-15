import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  compactAssistantOp,
  createConversationOp,
  getAssistantContextOp,
  ServerEventType,
  sendAssistantMessageOp,
  updateSettingsOp,
} from '@aw/shared';
import { expect, it } from 'vitest';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { controlledModel, startContinuityModel } from '../../../test/helpers/continuity-model.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';

async function submit(t: TestApp, id: string, text: string) {
  const res = await t.call(sendAssistantMessageOp, { id, text, context: { page: 'home', params: {} } });
  if (res.status !== 200) return 'rejected';
  const state = t.app.services.assistant.get(id);
  const done = state.busy
    ? await waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && !c.busy, 30000)
    : state;
  return done.usage.latest?.status;
}
it.each(['disconnected', 'unknown'])(
  '@opencode K01 缺少插件回执或预算时拒绝实际发送 %s',
  async (scenario) => {
    const marker = randomUUID();
    const endpoint = await startContinuityModel(() => 'should not reach', scenario === 'unknown' ? 0 : 88000);
    const plugin = join(dirname(endpoint.env.OPENCODE_CONFIG), 'v1.mjs');
    await writeFile(plugin, "export default {id:'obsolete',server:async()=>({})}");
    const t = await createTestApp({
      realOpencode: true,
      env: endpoint.env,
      configEnv: scenario === 'disconnected' ? { AW_OPENCODE_PLUGIN_FILE: plugin } : {},
    });
    try {
      await t.app.start(t.port);
      await t.call(updateSettingsOp, { 'ai.defaultModel': controlledModel, 'ai.contextEngine': true });
      const { id } = (await t.call(createConversationOp, { title: '测试' })).body;
      const status = await submit(t, id, '请核实试验数据 ' + marker);
      expect(endpoint.requests.some((b) => JSON.stringify(b.messages).includes(marker))).toBe(false);
      expect(['rejected', 'failed']).toContain(status);
      if (scenario === 'unknown')
        expect((await t.call(getAssistantContextOp, { id })).body.budget?.window?.reason).toBe('unknown_limit');
    } finally {
      await t.close();
      await endpoint.close();
    }
  },
  60000,
);
it('@opencode K01 同一目录受管关闭与重开，恢复原始 auto/prune，旧前缀不会随之复活', async () => {
  const marker = randomUUID();
  const retired = randomUUID();
  const evidence: { size: number; old: boolean }[] = [];
  const endpoint = await startContinuityModel((b) => {
    if (b.tools?.length && JSON.stringify(b.messages).includes(marker))
      evidence.push({ size: b.tools.length, old: JSON.stringify(b.messages).includes(retired) });
    return '核实完毕';
  }, 262000);
  const path = endpoint.env.OPENCODE_CONFIG;
  await writeFile(
    path,
    JSON.stringify({ ...JSON.parse(await readFile(path, 'utf8')), compaction: { auto: true, prune: true } }),
  );
  const t = await createTestApp({ realOpencode: true, env: endpoint.env });
  try {
    await t.app.start(t.port);
    await t.call(updateSettingsOp, { 'ai.defaultModel': controlledModel, 'ai.contextEngine': true });
    const { id } = (await t.call(createConversationOp, { title: '交接' })).body;
    expect(await submit(t, id, marker + ' 仅核对，禁止改写。\n' + retired + 'x'.repeat(3800))).toBe('completed');
    expect((await t.call(compactAssistantOp, { id })).status).toBe(204);
    const { directory } = t.app.services.assistant.contextSource(id);
    async function check(enabled: boolean) {
      await t.call(updateSettingsOp, { 'ai.contextEngine': enabled });
      expect(await submit(t, id, marker + ' 继续核查')).toBe('completed');
      const config = await t.app.services.runtime.sdk().config.get({ directory }, { throwOnError: true });
      expect.soft(config.data.compaction).toMatchObject({ auto: !enabled, prune: !enabled });
    }
    await check(false);
    await check(true);
    expect(evidence).toHaveLength(3);
    expect(evidence[1]?.size).toBeGreaterThan(evidence[0]?.size ?? Infinity);
    expect(evidence[2]?.old).toBe(false);
    expect(evidence[2]?.size ?? Infinity).toBeLessThan(evidence[1]?.size ?? 0);
  } finally {
    await t.close();
    await endpoint.close();
  }
}, 60000);

it('@opencode K01 关闭接管后无需先发用户消息即可手动原生压缩，再开启不回灌旧原文', async () => {
  const marker = randomUUID();
  const endpoint = await startContinuityModel(() => '已核实，保留任务。', 262000);
  const path = endpoint.env.OPENCODE_CONFIG;
  await writeFile(
    path,
    JSON.stringify({
      ...JSON.parse(await readFile(path, 'utf8')),
      compaction: { auto: true, prune: true, tail_turns: 0 },
    }),
  );
  const t = await createTestApp({ realOpencode: true, env: endpoint.env });
  try {
    await t.app.start(t.port);
    await t.call(updateSettingsOp, { 'ai.defaultModel': controlledModel, 'ai.contextEngine': true });
    const { id } = (await t.call(createConversationOp, { title: '交接到原生' })).body;
    expect(await submit(t, id, marker + ' 核对后续方案。')).toBe('completed');
    expect((await t.call(compactAssistantOp, { id })).status).toBe(204);
    expect((await t.call(getAssistantContextOp, { id })).body.compactionRequests).toBe(0);
    await t.call(updateSettingsOp, { 'ai.contextEngine': false });
    const before = endpoint.requests.length;
    const result = await t.call(compactAssistantOp, { id });
    expect.soft(result.status).toBe(204);
    expect
      .soft(
        endpoint.requests.slice(before).some((r) => !r.tools?.length && JSON.stringify(r.messages).includes(marker)),
      )
      .toBe(true);
    expect.soft((await t.call(getAssistantContextOp, { id })).body.compactionRequests).toBe(1);
    await t.call(updateSettingsOp, { 'ai.contextEngine': true });
    expect(await submit(t, id, '请继续核对。')).toBe('completed');
    const latest = endpoint.requests.findLast((r) => r.tools?.length);
    expect.soft(JSON.stringify(latest?.messages).includes(marker)).toBe(false);
  } finally {
    await t.close();
    await endpoint.close();
  }
}, 60000);
