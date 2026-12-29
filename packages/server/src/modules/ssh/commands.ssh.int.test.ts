import { randomUUID } from 'node:crypto';
import {
  abortAssistantOp,
  cancelAssistantCallOp,
  confirmAssistantCallOp,
  connectSshServerOp,
  createConversationOp,
  DevelopmentRole,
  DevelopmentWorkspaceKind,
  disconnectSshServerOp,
  ErrorCode,
  listSelectedSshOp,
  listSshServersOp,
  MCP_APP_TOOLS,
  openDevelopmentConversationOp,
  openSshTerminalOp,
  PermissionMode,
  SshState,
  saveSshServerOp,
  sshExecOp,
  sshFrameSchema,
  stopSshActivityOp,
  updateConversationOp,
} from '@aw/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { startSsh } from '../../../test/helpers/ssh.ts';
import { sshChat } from '../../../test/helpers/ssh-chat.ts';
import { addProject } from '../../../test/helpers/tasks.ts';

let t: TestApp;
let target: Awaited<ReturnType<typeof startSsh>>;
beforeEach(async () => {
  t = await createTestApp();
  target = await startSsh();
});
afterEach(async () => {
  await t.close();
  await target.stop();
});

it('使用按需工具，真实命令先发首段再等远端放行，分别回传两条流和失败退出码', async () => {
  const { ref, exec, ask, run } = await sshChat(t, target);
  const discover = await ask(
    script().callAppTool(MCP_APP_TOOLS, { action: 'describe', query: 'ssh' }).callDeferredTool('ssh_list_servers', {}),
  );
  expect(discover[0]?.result).toMatchObject({
    tools: expect.arrayContaining([expect.objectContaining({ name: 'ssh_exec' })]),
  });
  expect(JSON.stringify(discover[0]?.result)).not.toMatch(/"target"|connectionId|keyPath/);
  expect(discover[1]?.result).toMatchObject({
    items: [{ serverId: ref.serverId, name: target.config.name, connected: true }],
  });
  expect(JSON.stringify(discover[1]?.result)).not.toMatch(/keyPath|credential|connectionId/i);
  expect(t.app.services.ssh.conversations.list(ref.conversationId).activities).toEqual([]);
  const stream = t.app.services.ssh.conversations.output(ref);
  const command =
    'pwd\nprintf 已开始\nwhile [ ! -f /tmp/done ]; do sleep 0.1; done\necho 完成\necho 失败说明 >&2\nexit 17';
  const result = exec(command);
  let data = '';
  for await (const chunk of stream.setEncoding('utf8')) {
    data += chunk;
    if (data.includes('已开始') && data.includes('"type":"output"') && data.match(/"text":"[^"]*已开始/)) break;
  }
  const frames = data
    .trim()
    .split('\n')
    .map((line) => sshFrameSchema.parse(JSON.parse(line)));
  expect(frames[0]).toMatchObject({
    type: 'record',
    record: { directory: target.config.initialDirectory, command, state: SshState.Running },
  });
  expect(t.app.services.ssh.conversations.list(ref.conversationId).activities).toMatchObject([
    { state: SshState.Running },
  ]);
  await target.exec('touch', '/tmp/done');
  expect(await result).toMatchObject({
    exitCode: 17,
    state: SshState.Failed,
    stdout: target.config.initialDirectory + '\n已开始完成\n',
    stderr: '失败说明\n',
  });
  expect(await run('ssh_exec', { cwd: '/not-here', command: 'echo a\ntouch /tmp/bad' })).toMatchObject({
    state: SshState.Failed,
  });
  expect(await exec('test ! -e /tmp/bad && yes A | head -n 100000; echo 结尾')).toMatchObject({
    truncated: true,
    stdout: expect.stringMatching(/结尾\n$/),
    state: SshState.Completed,
  });
  expect((await t.call(sshExecOp, { serverId: ref.serverId, command })).status).toBe(403);
});
it.each([PermissionMode.Ask, PermissionMode.Assisted])(
  '%s 逐次确认，拒绝不执行，旧连接卡或旧选择失效，重新请求可执行',
  async (mode) => {
    const { id, ref, server, exec, select, pending } = await sshChat(t, target, mode);
    const cmd = 'echo checked >> /tmp/result';
    const request = async () => {
      await exec(cmd);
      return pending();
    };
    const rejected = await request();
    expect(rejected.input).toMatchObject({
      command: cmd,
      target: { directory: target.config.initialDirectory, username: 'aw', connectionId: server.connectionId },
    });
    expect((await t.call(confirmAssistantCallOp, { id: rejected.id, alwaysAllow: true })).status).toBe(400);
    await t.call(cancelAssistantCallOp, { id: rejected.id });
    await t.fake.settled();
    const stale = await request();
    await t.call(disconnectSshServerOp, { id: ref.serverId });
    expect(await exec(cmd)).toMatchObject({ code: ErrorCode.SshDisconnected });
    expect((await t.call(listSelectedSshOp, { conversationId: id })).body.items).toMatchObject([
      { connectionId: null, conversations: 1 },
    ]);
    await t.call(connectSshServerOp, { id: ref.serverId, secret: target.password });
    const confirm = async (card: { id: string }) => {
      const { body } = await t.call(confirmAssistantCallOp, { id: card.id });
      await t.fake.settled();
      return body.result;
    };
    expect(await confirm(stale)).toMatchObject({ ok: false, error: { code: ErrorCode.SshTargetChanged } });
    const removed = await request();
    await select(false);
    await select(true);
    expect(await confirm(removed)).toMatchObject({ ok: false, error: { code: ErrorCode.SshTargetChanged } });
    expect((await t.call(listSelectedSshOp, { conversationId: id })).body.activities).toEqual([]);
    expect(await confirm(await request())).toMatchObject({ ok: true, output: { exitCode: 0 } });
    expect(await target.exec('cat', '/tmp/result')).toEqual('checked\n');
  },
);
it('对话、角色和私人终端互不继承，移除与归档释放授权，改认证身份清空选择', async () => {
  const { id, ref, run, ask, select } = await sshChat(t, target);
  const { project } = await addProject(t);
  const readonly = (
    await t.call(openDevelopmentConversationOp, {
      projectId: project.id,
      kind: DevelopmentWorkspaceKind.Direct,
      agentId: DevelopmentRole.Readonly,
      permissionMode: PermissionMode.Full,
    })
  ).body;
  const other = (await t.call(createConversationOp, {})).body;
  expect(await run('ssh_exec', { command: 'pwd' }, other.id)).toMatchObject({ code: ErrorCode.SshTargetRequired });
  await select(true, readonly.id);
  await select(true, id);
  await t.call(openSshTerminalOp, { id: ref.serverId });
  await t.call(openSshTerminalOp, { id: ref.serverId });
  const counts = async () => (await t.call(listSshServersOp, {})).body.items[0]?.conversations;
  expect(await counts()).toBe(2);
  const calls = await ask(
    script()
      .callDeferredTool('ssh_list_servers', {})
      .callDeferredTool('ssh_exec', { serverId: ref.serverId, command: 'pwd' }),
    readonly.id,
  );
  expect(calls).toMatchObject([
    { result: { items: [{ serverId: ref.serverId }] } },
    { result: { code: ErrorCode.McpToolNotAllowed } },
  ]);
  await select(false);
  expect(await counts()).toBe(1);
  expect(await run('ssh_exec', { command: 'pwd' })).toMatchObject({ code: ErrorCode.SshTargetRequired });
  await t.call(updateConversationOp, { id: readonly.id, archived: true });
  expect(await counts()).toBe(0);
  await select(true);
  await t.call(saveSshServerOp, { id: ref.serverId, config: { ...target.config, username: 'other' } });
  expect(await counts()).toBe(0);
});
it('中止一个通道不影响其他请求，断开后不把失联当成功，重连不重发', async () => {
  const { ref, exec } = await sshChat(t, target);
  const waitForStart = async () => {
    for await (const chunk of t.app.services.ssh.conversations.output(ref).setEncoding('utf8'))
      if (/"text":"[^"]*running/.test(chunk)) return;
    throw new Error('expected initial output');
  };
  const command = 'echo running; exec sleep 60';
  const visible = waitForStart();
  const result = exec(command);
  await visible;
  const active = t.app.services.ssh.conversations.list(ref.conversationId).activities[0];
  if (!active) throw new Error('missing activity');
  expect((await t.call(stopSshActivityOp, active)).status).toBe(204);
  expect(await result).toMatchObject({ state: expect.stringMatching(/^(stopped|unknown)$/) });
  expect(await exec('echo ok')).toMatchObject({ exitCode: 0 });
  const next = waitForStart();
  const lost = exec('echo once >> /tmp/test; ' + command);
  await next;
  await t.call(disconnectSshServerOp, { id: ref.serverId });
  expect(await lost).toMatchObject({ state: SshState.Unknown });
  await t.call(connectSshServerOp, { id: ref.serverId, secret: target.password });
  expect(await exec('cat /tmp/test')).toMatchObject({ stdout: 'once\n' });
});
it('用户停止整个回答后，进行中的审批执行也不自动续跑', async () => {
  const { ref, exec, pending } = await sshChat(t, target, PermissionMode.Ask);
  await exec('echo 等待停止; exec sleep 60');
  const before = t.fake.prompts.length;
  const request = t.call(confirmAssistantCallOp, { id: (await pending()).id });
  for await (const chunk of t.app.services.ssh.conversations.output(ref).setEncoding('utf8'))
    if (chunk.includes('"type":"output"')) break;
  await t.call(abortAssistantOp, { id: ref.conversationId });
  await request;
  await t.fake.settled();
  expect(t.fake.prompts).toHaveLength(before);
});
it('认证连接意外关闭后保留选择，下次调用按需重连，主动断开不会自行恢复', async () => {
  await t.app.services.credentials.setupMasterPassword(randomUUID());
  const { ref, exec, server } = await sshChat(t, target);
  const id = ref.serverId;
  await t.call(disconnectSshServerOp, { id });
  const before = (await t.call(connectSshServerOp, { id, secret: target.password, remember: true })).body;
  expect(before.hasCredential).toBe(true);
  expect(before.connectionId).not.toBe(server.connectionId);
  await target.exec('pkill', '-KILL', 'sshd-session');
  const state = () => t.app.services.ssh.conversations.list(ref.conversationId).items[0];
  await expect.poll(() => state()?.disconnectReason).toBe('lost');
  expect(await exec('echo 新连接')).toMatchObject({ exitCode: 0, stdout: '新连接\n' });
  expect(state()?.connectionId).not.toBe(before.connectionId);
  await t.call(disconnectSshServerOp, { id });
  expect(await exec('pwd')).toMatchObject({ code: ErrorCode.SshDisconnected });
  expect(state()).toMatchObject({ connectionId: null, disconnectReason: 'user', conversations: 1 });
  await target.exec(
    'sh',
    '-ec',
    "mv /tmp/hostkey /tmp/oldkey; ssh-keygen -q -t ed25519 -N '' -f /tmp/hostkey; kill -HUP 1",
  );
  expect((await t.call(connectSshServerOp, { id })).raw.json().error.code).toBe(ErrorCode.SshHostUnverified);
  expect(state()).toBeUndefined();
});
it.each([PermissionMode.Full, PermissionMode.Ask])('%s 事件不广播命令、回执和确认正文', async (mode) => {
  const { exec, pending } = await sshChat(t, target, mode);
  const input = randomUUID();
  const output = randomUUID();
  await target.exec('sh', '-c', `echo '${output}' > /tmp/receipt`);
  const events: string[] = [];
  const unsubscribe = t.app.events.subscribe((e) => {
    events.push(JSON.stringify(e));
  });
  try {
    const result = await exec(`echo '${input}'; cat /tmp/receipt`);
    if (mode === PermissionMode.Ask) {
      const { body } = await t.call(confirmAssistantCallOp, { id: (await pending()).id });
      expect(JSON.stringify(body.result)).toContain(output);
      await t.fake.settled();
    } else expect(JSON.stringify(result)).toContain(output);
    const stream = events.join('\n');
    expect(stream).not.toContain(input);
    expect(stream).not.toContain(output);
    expect(stream).toContain('"refresh":true');
  } finally {
    unsubscribe();
  }
});
