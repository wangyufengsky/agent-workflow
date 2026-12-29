import { randomUUID } from 'node:crypto';
import {
  confirmAssistantCallOp,
  controlSharedSshOp,
  createConversationOp,
  disconnectSshServerOp,
  ErrorCode,
  inputSharedSshOp,
  listSshTerminalsOp,
  openSshTerminalOp,
  PermissionMode,
  ServerEventType,
  SshWriter,
  sshPtyResultSchema,
  updateSharedSshOp,
  writeSshTerminalOp,
} from '@aw/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { startSsh } from '../../../test/helpers/ssh.ts';
import { sshChat } from '../../../test/helpers/ssh-chat.ts';

let t: TestApp;
let remote: Awaited<ReturnType<typeof startSsh>>;
beforeEach(async () => {
  t = await createTestApp();
  remote = await startSsh();
});
afterEach(async () => {
  await t.close();
  await remote.stop();
});
async function setup(mode: PermissionMode = PermissionMode.Full) {
  const chat = await sshChat(t, remote, mode);
  const approve = async () => {
    const card = await chat.pending();
    const { body } = await t.call(confirmAssistantCallOp, { id: card.id });
    await t.fake.settled();
    return body.result;
  };
  const opened = await chat.run('ssh_terminal_open', {});
  const confirmed = mode === PermissionMode.Full ? null : await approve();
  const { terminalId } = sshPtyResultSchema.parse(confirmed?.ok ? confirmed.output : opened);
  const ref = { ...chat.ref, terminalId };
  const write = (data: string) => chat.run('ssh_terminal_write', { terminalId, data });
  const control = async (action: 'take' | 'return' | 'close', revision: number) => {
    expect((await t.call(controlSharedSshOp, { ...ref, action, revision })).status).toBe(204);
  };
  let cursor = 0;
  const until = async (marker: string) => {
    let output = '';
    await expect
      .poll(
        async () => {
          const result = sshPtyResultSchema.parse(
            await chat.run('ssh_terminal_read', { terminalId, cursor, waitMs: 500 }),
          );
          expect(result.truncated).toBe(false);
          if (result.next === undefined) throw new Error('Missing cursor');
          cursor = result.next;
          output += result.output;
          return output;
        },
        { timeout: 8000 },
      )
      .toContain(marker);
    return output;
  };
  return { ...chat, approve, terminalId, ref, control, write, until };
}

it('真实 PTY 只回显一次，接管只切换写入权，交回后同一 Shell、目录、输出位置连续', async () => {
  const { ref, terminalId, run, write, control, until, id } = await setup();
  expect(await run('ssh_terminal_open', {})).toMatchObject({ terminalId, writer: SshWriter.Assistant });
  expect((await t.call(inputSharedSshOp, { ...ref, revision: 0, data: 'before' })).status).toBe(409);
  expect((await t.call(updateSharedSshOp, { ...ref, size: { rows: 29, cols: 90 } })).status).toBe(200);
  const token = randomUUID();
  expect(
    await write(`export CHECK='${token}'; echo $$ >/tmp/pid; stty size; pwd; printf 'done-%s\\n' first\r`),
  ).toMatchObject({ running: true });
  const first = await until('done-first');
  expect(first).toContain(remote.config.initialDirectory);
  expect(first).toContain('29 90');
  expect(first.split(token)).toHaveLength(2);
  await control('take', 0);
  expect(await run('ssh_list_servers', {})).toMatchObject({
    items: [{ shared: { terminalId, writer: SshWriter.User } }],
  });
  expect(await write('touch /tmp/forbidden\r')).toMatchObject({ code: ErrorCode.SshTerminalTaken });
  expect(await run('ssh_terminal_close', { terminalId })).toMatchObject({ code: ErrorCode.SshTerminalTaken });
  const value = randomUUID();
  const events: string[] = [];
  const unsubscribe = t.app.events.subscribe((event) => events.push(JSON.stringify(event)));
  try {
    const entry = await t.call(inputSharedSshOp, {
      ...ref,
      revision: 1,
      data: `cd /tmp; echo $$ >/tmp/owner; printf 'manual-%s\\n' '${value}'\r`,
    });
    expect(entry.status).toBe(204);
    await control('return', 1);
    const after = await until('manual-' + value);
    expect(after).not.toContain('export CHECK=');
    expect(after).not.toContain('forbidden');
    expect((await t.call(inputSharedSshOp, { ...ref, revision: 1, data: 'stale' })).status).toBe(409);
    await write('pwd >/tmp/location; echo $$ >/tmp/returned; echo "continued-$CHECK"\r');
    expect(await until('continued-' + token)).not.toContain('manual-' + value);
    expect(await remote.exec('cat', '/tmp/location')).toBe('/tmp\n');
    const pid = await remote.exec('cat', '/tmp/pid');
    expect(await remote.exec('cat', '/tmp/owner', '/tmp/returned')).toBe(pid + pid);
    expect(await remote.exec('find', '/tmp', '-name', 'forbidden')).toBe('');
    expect(events.join('\n')).not.toContain(value);
    expect(events.some((e) => e.includes(ServerEventType.SshActivity))).toBe(true);
    expect(t.app.services.ssh.conversations.list(id).terminals).toMatchObject([
      { id: terminalId, writer: 'assistant', revision: 2 },
    ]);
  } finally {
    unsubscribe();
  }
  expect(await run('ssh_terminal_close', { terminalId })).toMatchObject({ running: false });
  expect(await write('stale')).toMatchObject({ code: ErrorCode.AssistantTerminalClosed });
});

it.each([PermissionMode.Ask, PermissionMode.Assisted])(
  '%s 接管再交回后旧的写入确认失效，仅新确认生效',
  async (mode) => {
    const { write, control, pending, approve, until } = await setup(mode);
    await write('echo STALE >> /tmp/receipt\r');
    expect((await pending()).input).toMatchObject({ target: { revision: 0 } });
    await control('take', 0);
    await control('return', 1);
    expect(await approve()).toMatchObject({ ok: false, error: { code: ErrorCode.SshTerminalTaken } });
    await write('echo NEW >> /tmp/receipt; printf "OK%s\\n" NEW\r');
    expect(await approve()).toMatchObject({ ok: true, output: { running: true } });
    await until('OKNEW');
    expect(await remote.exec('cat', '/tmp/receipt')).toBe('NEW\n');
  },
);
it('个人、另一对话和已移除的共享终端相互隔离，断线不复用旧通道', async () => {
  const { select, ref, terminalId, run, write, id } = await setup();
  const server = { id: ref.serverId };
  const own = (await t.call(openSshTerminalOp, server)).body;
  expect((await t.call(listSshTerminalsOp, server)).body.items).toEqual([own]);
  expect((await t.call(writeSshTerminalOp, { ...server, terminalId, data: 'wrong' })).status).toBe(409);
  expect(await run('ssh_terminal_read', { terminalId: own.id })).toMatchObject({ code: ErrorCode.SshTargetChanged });
  const other = (await t.call(createConversationOp, {})).body.id;
  await select(true, other);
  expect(await run('ssh_terminal_read', { terminalId }, other)).toMatchObject({ code: ErrorCode.SshTargetChanged });
  await select(false);
  expect(t.app.services.ssh.conversations.list(id).terminals).toEqual([]);
  expect((await t.call(writeSshTerminalOp, { ...server, terminalId: own.id, data: 'echo private\r' })).status).toBe(
    204,
  );
  await select(true);
  expect(await write('stale')).toMatchObject({ code: ErrorCode.AssistantTerminalClosed });
  const reopened = sshPtyResultSchema.parse(await run('ssh_terminal_open', {}));
  expect(reopened.terminalId).not.toBe(terminalId);
  await t.call(disconnectSshServerOp, server);
  await expect.poll(() => t.app.services.ssh.conversations.list(id).terminals[0]?.running).toBe(false);
  expect(await run('ssh_terminal_write', { terminalId: reopened.terminalId, data: 'wrong' })).toMatchObject({
    code: ErrorCode.SshDisconnected,
  });
});
it('关闭远端回显时不补画输入，增量工具仍能收到程序的真实结果', async () => {
  const { write, until } = await setup();
  await write('stty -echo; printf "echo-%s\\n" off\r');
  await until('echo-off');
  const secret = randomUUID();
  await write(`export MARK=${secret}; printf 'set-%s\\n' "\${#MARK}"\r`);
  const output = await until('set-36');
  expect(output).not.toContain(secret);
  expect(output).not.toContain('export MARK');
});

it('远程滚屏超过缓冲后标明截断，翻页保持非 BMP 字符完整并能等到下一段', async () => {
  const { write, run, id, ref, terminalId, until } = await setup();
  await until('$ ');
  const read = async (cursor?: number, waitMs?: number) =>
    sshPtyResultSchema.parse(await run('ssh_terminal_read', { terminalId, cursor, waitMs }));
  // 一次写入，等真实 PTY 的结束标记再取快照。负载较高时输出可能分成数千块。
  expect(await write('awk \'BEGIN {for (i=0;i<50000;i++) printf "配🧭"; print "end-" 123}\'\r')).toMatchObject({
    running: true,
  });
  const live = t.app.services.ssh.conversations.current(ref).shared.output(terminalId);
  let end = '';
  for await (const chunk of live.setEncoding('utf8')) {
    end = (end + chunk).slice(-256);
    if (end.includes('end-123')) break;
  }
  expect(end).toContain('end-123');
  expect((await read()).output).toContain('end-123');
  expect(t.app.services.ssh.conversations.list(id).terminals[0]?.truncated).toBe(true);
  let page = await read(0);
  expect(page).toMatchObject({ truncated: true, more: true });
  let output = page.output ?? '';
  while (page.more) {
    const before = page.next;
    page = await read(before);
    expect(page.next).toBeGreaterThan(before ?? 0);
    expect(page.truncated).toBe(false);
    expect(page.output).toBe((page.output ?? '').toWellFormed());
    output += page.output;
  }
  expect(output).toMatch(/^(🧭)?(配🧭)+end-123/);
  const from = page.next;
  await write("printf 'second-%s\\n' ready\r");
  await expect.poll(async () => (await read(from, 500)).output).toContain('second-ready');
});
