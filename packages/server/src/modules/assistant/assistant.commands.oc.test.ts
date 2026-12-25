import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OPENCODE_ASSISTANT_AGENT } from '@aw/shared';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { z } from 'zod';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { createTestRepo } from '../../../test/helpers/git.ts';
import { createMessageId } from '../opencode/index.ts';
import { expandAssistantCommand } from './assistant.commands.ts';
import { createTerminals } from './assistant.terminals.ts';

let t: TestApp;
const model = { providerId: 'aw-workbench', modelId: 'sample' };
const requests: string[] = [];
const server = createServer(async (req, res) => {
  let raw = '';
  req.setEncoding('utf8');
  for await (const chunk of req) raw += chunk;
  const messages = z
    .object({ messages: z.array(z.object({ role: z.string(), content: z.unknown() })) })
    .parse(JSON.parse(raw)).messages;
  const last = messages.at(-1);
  const text = JSON.stringify(last?.content);
  if (last?.role === 'user') requests.push(JSON.stringify(messages));
  const edit = last?.role === 'user' && text?.includes('WRITE_SYNTHETIC');
  const command = "printf 'assistant\\n' > sample.txt";
  const delta = edit
    ? {
        role: 'assistant',
        tool_calls: [
          {
            index: 0,
            id: 'call_' + randomUUID(),
            type: 'function',
            function: {
              name: 'bash',
              arguments: JSON.stringify({ command, description: 'Write the synthetic test file' }),
            },
          },
        ],
      }
    : { role: 'assistant', content: 'done' };
  const base = { id: 'chatcmpl-workbench', created: 0, model: 'sample', object: 'chat.completion.chunk' };
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  for (const [data, finish] of [
    [delta, null],
    [{}, edit ? 'tool_calls' : 'stop'],
  ])
    res.write(
      'data: ' + JSON.stringify({ ...base, choices: [{ index: 0, delta: data, finish_reason: finish }] }) + '\n\n',
    );
  res.end('data: [DONE]\n\n');
});
beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected local scripted model');
  const config = join(await mkdtemp(join(tmpdir(), 'aw-workbench-')), 'opencode.json');
  await writeFile(
    config,
    JSON.stringify({
      provider: {
        [model.providerId]: {
          npm: '@ai-sdk/openai-compatible',
          options: { apiKey: 'unused', baseURL: 'http://127.0.0.1:' + address.port + '/v1' },
          models: { sample: { name: 'Sample', tool_call: true } },
        },
      },
    }),
  );
  t = await createTestApp({
    realOpencode: true,
    env: {
      ...process.env,
      OPENCODE_CONFIG: config,
      AW_API_TOKEN: 'synthetic-api',
      VITE_AW_API_TOKEN: 'synthetic-renderer',
      AW_MCP_TOKEN: 'synthetic-exec',
      AW_ASSISTANT_MCP_TOKEN: 'synthetic-assistant',
      AW_PTY_USER: 'fixture',
    },
  });
  await t.app.start(t.port);
});
afterAll(async () => {
  await t.close();
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
});
it('@opencode 分支截止点与原生撤销的文件行为', async () => {
  const repo = await createTestRepo({ files: { 'sample.txt': 'base\n', 'other.txt': 'old\n' } });
  const directory = repo.path;
  const api = t.app.services.opencode;
  const sdk = t.app.services.runtime.sdk();
  const agent = OPENCODE_ASSISTANT_AGENT;
  const sessionId = await api.createSession({
    directory,
    title: 'synthetic',
    agent,
    permission: [{ permission: 'bash', pattern: '*', action: 'allow' }],
  });
  const session = { sessionID: sessionId, directory };
  const file = join(directory, 'sample.txt');
  const other = join(directory, 'other.txt');
  await writeFile(file, 'staged\n');
  await repo.git('add', 'sample.txt');
  await writeFile(file, 'unstaged\n');
  const ask = async (id: string, text: string) => {
    const messageId = createMessageId(Date.now());
    const run = api.promptAssistant({ sessionId: id, directory, agent, model, text, messageId });
    await run.accepted;
    const { error, reply } = await run.completed;
    expect(error).toBeUndefined();
    expect(reply).toMatchObject({ parentMessageId: messageId, parts: [{ text: 'done' }] });
    return messageId;
  };
  await ask(sessionId, 'KEEP_CONTEXT');
  const cutoff = await ask(sessionId, 'WRITE_SYNTHETIC');
  expect(await readFile(file, 'utf8')).toBe('assistant\n');
  const fork = await api.forkSession({ sessionId, directory, messageId: cutoff });
  await ask(fork, 'AFTER_FORK');
  expect(requests.at(-1)).toContain('KEEP_CONTEXT');
  expect(requests.at(-1)).not.toContain('WRITE_SYNTHETIC');
  const snapshot = async () => [
    await readFile(file, 'utf8'),
    await repo.git('show', ':sample.txt'),
    await readFile(other, 'utf8'),
  ];
  await writeFile(file, 'external\n');
  await writeFile(other, 'external-other\n');
  const revoked = await sdk.session.revert({ ...session, messageID: cutoff }, { throwOnError: true });
  expect(revoked.data.revert).toBeDefined();
  expect(await snapshot()).toEqual(['unstaged\n', 'staged', 'external-other\n']);
  await writeFile(other, 'after-undo\n');
  await sdk.session.unrevert(session, { throwOnError: true });
  expect(await snapshot()).toEqual(['external\n', 'staged', 'external-other\n']);
});

it('@opencode 命令展开在实际工作区，保留对话、模型、Agent 与附加文本', async () => {
  const { path: directory } = await createTestRepo({ files: { 'tmp.txt': 'PROJECT_VALUE' } });
  const api = t.app.services.opencode;
  const agent = OPENCODE_ASSISTANT_AGENT;
  const sessionId = await api.createSession({ directory, title: 'command', agent, permission: [] });
  const messageId = createMessageId(Date.now());
  const run = api.promptAssistant({
    sessionId,
    directory,
    agent,
    model,
    text: 'TEXT_CONTEXT !`echo UNSAFE_EXPAND`',
    system: 'APP_CONTEXT',
    command: await expandAssistantCommand(directory, 'Say !`cat tmp.txt`', new AbortController().signal, process.env),
    messageId,
  });
  await run.accepted;
  const { error, reply } = await run.completed;
  expect(error).toBeUndefined();
  expect(reply).toMatchObject({ parentMessageId: messageId, parts: [{ text: 'done' }] });
  expect(requests.at(-1)).toContain('Say PROJECT_VALUE');
  expect(requests.at(-1)).toContain('APP_CONTEXT');
  expect(requests.at(-1)).toContain('TEXT_CONTEXT !`echo UNSAFE_EXPAND`');
  const messages = await api.sessionMessages({ sessionId, directory });
  expect(messages[0]?.info).toMatchObject({
    id: messageId,
    agent,
    model: { providerID: model.providerId, modelID: model.modelId },
  });
});

it('@opencode PTY 中文、交互中断、调整尺寸、重连、隔离与退出', async () => {
  const { path: directory } = await createTestRepo({ files: { '子 目录/readme': 'fixture' } });
  const terminals = createTerminals(
    t.app.services.opencode,
    () => ({ id: 'ws' }),
    () => directory,
  );
  const a = await terminals.create('one');
  const b = await terminals.create('two');
  const first = { id: 'one', terminalId: a.id };
  const second = { id: 'two', terminalId: b.id };
  expect(terminals.count('ws')).toBe(2);
  expect(() => terminals.output({ ...first, id: 'two' })).toThrow();
  const capture = (ref: typeof first) => {
    const stream = terminals.output(ref);
    let data = '';
    stream.setEncoding('utf8');
    stream.on('data', (chunk: string) => {
      data += chunk;
    });
    return { stream, read: () => data };
  };
  const left = capture(first);
  const right = capture(second);
  try {
    await terminals.update({ ...first, title: '测试', size: { rows: 33, cols: 94 } });
    expect(terminals.list('one')[0]?.title).toBe('测试');
    await terminals.write({
      ...first,
      data: "printf '%s%s\\n' 你 好; pwd; test -z \"$OPENCODE_CONFIG_CONTENT$OPENCODE_SERVER_PASSWORD$AW_API_TOKEN$VITE_AW_API_TOKEN$AW_MCP_TOKEN$AW_ASSISTANT_MCP_TOKEN\" && test $AW_PTY_USER = fixture && printf '%s%s\\n' CONFIG_ CLEAN; stty size; sleep 60\r",
    });
    await terminals.write({ ...second, data: "printf '%s%s\\n' 独 立\r" });
    await expect.poll(left.read).toContain('33 94');
    expect(left.read()).toContain(directory);
    expect(left.read()).toContain('CONFIG_CLEAN');
    await expect.poll(right.read).toContain('独立');
    expect(right.read()).not.toContain('你好');
    left.stream.destroy();
    const after = capture(first);
    await terminals.write({ ...first, data: '\x03' });
    await terminals.write({ ...first, data: "printf '%s%s\\n' 已 中断\r" });
    await expect.poll(after.read).toContain('已中断');
    expect(after.read()).toContain('你好');
    expect(after.read()).not.toContain('独立');
    await terminals.write({ ...first, data: "cd '子 目录' && printf '%s%s\\n' 目录 已切换\r" });
    await expect.poll(after.read).toContain('目录已切换');
    const native = await t.app.services.runtime.sdk().pty.list({ directory }, { throwOnError: true });
    expect(native.data.find((p) => p.title === '测试')?.cwd).toBe(directory);
    expect((await terminals.inspect('one', a.id))[0]?.currentDirectory).toBe(join(directory, '子 目录'));
    expect((await terminals.inspect('two', b.id))[0]?.currentDirectory).toBe(directory);
    await terminals.write({ ...second, data: "nohup sleep 60 >/dev/null 2>&1 & printf 'CHILD:%s\\n' $!\r" });
    const pid = () => Number(right.read().match(/CHILD:(\d+)/u)?.[1]);
    await expect.poll(pid).toBeGreaterThan(0);
    await terminals.close(second);
    expect(terminals.count('ws')).toBe(1);
    await expect
      .poll(() => {
        try {
          process.kill(pid(), 0);
          return true;
        } catch {
          return false;
        }
      })
      .toBe(false);
    const active = async () =>
      (await t.app.services.runtime.sdk().pty.list({ directory }, { throwOnError: true })).data;
    expect((await active()).map((p) => p.title)).toEqual(['测试']);
    await terminals.write({ ...first, data: "printf '%s%s\\n' 相邻 仍可输入\r" });
    await expect.poll(after.read).toContain('相邻仍可输入');
    await terminals.write({ ...first, data: 'exit 13\r' });
    await expect.poll(() => a.running).toBe(false);
    expect(a.exitCode).toBe(13);
    expect(terminals.count('ws')).toBe(0);
    await expect.poll(active).toHaveLength(0);
  } finally {
    await terminals.dispose();
  }
});
