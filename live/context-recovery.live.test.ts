import { randomBytes } from 'node:crypto';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AssistantTurnStatus,
  CONTEXT_MANAGER_ROLE_KEY,
  compactAssistantOp,
  createConversationOp,
  ServerEventType,
  sendAssistantMessageOp,
  updateRoleOp,
  updateSettingsOp,
} from '@aw/shared';
import { expect, it } from 'vitest';
import { createTestApp } from '../packages/server/test/helpers/app.ts';
import { waitForEvent } from '../packages/server/test/helpers/events.ts';
import { TEST_MODEL } from '../packages/server/test/helpers/model.ts';

it('@live 上下文管理员不可用时，由真实模型原生交接并在原会话读回随机标记', async () => {
  const marker = `AW-${randomBytes(4).toString('hex').toUpperCase()}`;
  const server = createServer((req, res) => {
    req.resume();
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'Test manager unavailable', type: 'invalid_request_error' } }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing provider address');
  const home = await mkdtemp(join(tmpdir(), 'aw-live-summary-'));
  const config = join(home, 'opencode.json');
  await writeFile(
    config,
    JSON.stringify({
      provider: {
        testOutage: {
          npm: '@ai-sdk/openai-compatible',
          options: { baseURL: `http://127.0.0.1:${address.port}/v1`, apiKey: 'unused' },
          models: { manager: { name: 'Unavailable manager', limit: { context: 64000, output: 2048 } } },
        },
      },
    }),
  );
  const t = await createTestApp({ realOpencode: true, env: { ...process.env, OPENCODE_CONFIG: config } });
  try {
    await t.app.start(t.port);
    await t.call(updateSettingsOp, { 'scheduler.maxConcurrentAttempts': 1, 'ai.defaultModel': TEST_MODEL });
    const role = t.app.services.roles.getByKey(CONTEXT_MANAGER_ROLE_KEY);
    expect((await t.call(updateRoleOp, { id: role.id, model: 'testOutage/manager' })).status).toBe(200);
    const {
      body: { id },
    } = await t.call(createConversationOp, {});
    const ask = async (text: string) => {
      const previous = t.app.services.assistant.list().find((c) => c.id === id)?.usage.latest?.id;
      const idle = waitForEvent(
        t.app.events,
        ServerEventType.AssistantUpdated,
        (c) => c.id === id && !c.busy && c.usage.latest !== null && c.usage.latest.id !== previous,
        120000,
      );
      expect((await t.call(sendAssistantMessageOp, { id, text, context: { page: 'home', params: {} } })).status).toBe(
        200,
      );
      const result = await idle;
      expect(result.usage.latest?.status).toBe(AssistantTurnStatus.Completed);
    };
    await ask(
      `In this isolated test please remember the exact reference ${marker} for my next question. It is the only fact to preserve across compaction. Do not call tools. Reply only OK.`,
    );
    const { sessionId, directory } = t.app.services.assistant.contextSource(id);
    if (!sessionId) throw new Error('No retained session');
    expect((await t.call(compactAssistantOp, { id })).status).toBe(204);
    expect(JSON.stringify(t.app.services.assistant.transcript(id, 0).entries)).toContain('Test manager unavailable');
    await ask('What was the exact reference I asked you to remember? Return only the reference. Do not call tools.');
    expect(t.app.services.assistant.contextSource(id).sessionId).toBe(sessionId);
    const history = await t.app.services.opencode.sessionMessages({ sessionId, directory });
    const checkpoint = history.find(({ info }) => info.role === 'assistant' && info.summary);
    const reply = history.at(-1);
    expect(checkpoint?.parts.some((p) => p.type === 'text' && p.text.includes(marker))).toBe(true);
    expect(reply?.info.role).toBe('assistant');
    expect(reply?.parts.some((p) => p.type === 'text' && p.text.includes(marker))).toBe(true);
  } finally {
    await t.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 300000);
