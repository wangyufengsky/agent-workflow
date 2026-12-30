import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import {
  closeSshTerminalOp,
  connectSshServerOp,
  disconnectSshServerOp,
  ErrorCode,
  listSshServersOp,
  listSshTerminalsOp,
  openSshTerminalOp,
  removeSshServerOp,
  SshAuthKind,
  saveSshServerOp,
  sshHostKeySchema,
  testSshServerOp,
  updateSshTerminalOp,
  writeSshTerminalOp,
} from '@aw/shared';
import { expect, it } from 'vitest';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { startSsh } from '../../../test/helpers/ssh.ts';
import { addProject } from '../../../test/helpers/tasks.ts';

const run = promisify(execFile);
const emptyAgent = { ...process.env, SSH_AUTH_SOCK: '' };
async function observe(t: TestApp, id: string, terminalId: string, match: string) {
  const reader = t.app.services.ssh.terminals.output({ id, terminalId });
  let text = '';
  for await (const chunk of reader.setEncoding('utf8')) {
    text += chunk;
    if (text.includes(match)) return text;
  }
  throw new Error('Shell ended before requested output');
}

it('核实主机后才认证，测试连接释放，两个真实 PTY 独立输入、尺寸与关闭，退出不持久化临时密码', async () => {
  const target = await startSsh();
  const { config, password: secret } = target;
  let t = await createTestApp({ env: emptyAgent });
  try {
    const { project } = await addProject(t);
    config.projectIds = [project.id];
    const {
      body: { id },
    } = await t.call(saveSshServerOp, { config });
    const first = await t.call(testSshServerOp, { id, config, secret: 'ignored-before-verification' });
    const { error } = first.raw.json();
    expect(error).toMatchObject({
      code: ErrorCode.SshHostUnverified,
      details: {
        host: config.host,
        port: config.port,
        algorithm: 'ssh-ed25519',
        fingerprint: await target.fingerprint(),
      },
    });
    const trustedHost = sshHostKeySchema.parse(error.details);
    const check = await t.call(testSshServerOp, { id, config, secret, trustedHost });
    expect(check.body).toEqual({ shell: true, sftp: true, hostKey: trustedHost });
    expect((await t.call(listSshServersOp, {})).body.items).toMatchObject([
      { id, connectionId: null, projectIds: [project.id] },
    ]);
    const { body: connected } = await t.call(connectSshServerOp, { id, secret, trustedHost });
    expect(connected).toMatchObject({ sftp: true, hostKey: trustedHost, hasCredential: false, conversations: 0 });
    const open = async () => ({ id, terminalId: (await t.call(openSshTerminalOp, { id })).body.id });
    const firstPty = await open(),
      second = await open();
    expect(firstPty).not.toEqual(second);
    await t.call(updateSshTerminalOp, { ...firstPty, size: { rows: 37, cols: 101 }, title: '检查目录' });
    const visible = observe(t, id, firstPty.terminalId, '37 101');
    await t.call(writeSshTerminalOp, { ...firstPty, data: 'pwd; stty size\r' });
    expect(await visible).toContain(config.initialDirectory);
    expect((await t.call(listSshTerminalsOp, { id })).body.items).toMatchObject([
      { title: '检查目录' },
      { title: 'Shell 2' },
    ]);
    expect((await t.call(closeSshTerminalOp, firstPty)).status).toBe(204);
    const marker = `private-${randomUUID()}`;
    await t.call(writeSshTerminalOp, { ...second, data: `printf '%s%s\\n' 'ok-' '${marker}'\r` });
    expect(await observe(t, id, second.terminalId, `ok-${marker}`)).not.toContain('37 101');
    expect(JSON.stringify(t.logs)).not.toContain(marker);
    expect(JSON.stringify(t.logs)).not.toContain(secret);
    const changed = await t.call(saveSshServerOp, { id, config: { ...config, name: '新别名' } });
    expect(changed.body.connectionId).toBe(connected.connectionId);
    expect((await t.call(disconnectSshServerOp, { id })).status).toBe(204);
    const again = await t.call(connectSshServerOp, { id, secret });
    expect(again.body.connectionId).toBeTruthy();
    expect(again.body.connectionId).not.toBe(connected.connectionId);
    const { dataDir } = t;
    await t.close();
    t = await createTestApp({ dataDir, env: emptyAgent });
    expect((await t.call(listSshServersOp, {})).body.items).toMatchObject([
      { name: '新别名', hostKey: trustedHost, connectionId: null, hasCredential: false },
    ]);
    expect((await t.call(connectSshServerOp, { id })).raw.json().error.code).toBe(ErrorCode.SshAuthenticationFailed);
    await target.exec(
      'sh',
      '-ec',
      "mv /tmp/hostkey /tmp/oldkey; ssh-keygen -q -t ed25519 -N '' -f /tmp/hostkey; kill -HUP 1",
    );
    const rotated = await t.call(connectSshServerOp, { id, secret });
    expect(rotated.raw.json().error).toMatchObject({
      code: ErrorCode.SshHostUnverified,
      details: { previous: trustedHost.fingerprint, fingerprint: await target.fingerprint() },
    });
  } finally {
    await t.close();
    await target.stop();
  }
});

it('带口令的私钥走凭据服务，主密码解锁后可复用，未开放 SFTP 仍有终端', async () => {
  const keyPath = join(await mkdtemp(join(tmpdir(), 'keys-')), '加密 私钥');
  const secret = randomUUID();
  await run('ssh-keygen', ['-t', 'ed25519', '-q', '-N', secret, '-f', keyPath]);
  const target = await startSsh({ publicKey: await readFile(`${keyPath}.pub`, 'utf8'), sftp: false });
  const config = { ...target.config, authKind: SshAuthKind.PrivateKey, keyPath, initialDirectory: '' };
  const master = randomUUID();
  let t = await createTestApp({ env: emptyAgent });
  try {
    await t.app.services.credentials.setupMasterPassword(master);
    const saved = await t.call(saveSshServerOp, { config, secret });
    expect(saved.raw.body).not.toContain(secret);
    expect(saved.body.hasCredential).toBe(true);
    const { id } = saved.body;
    const trust = await t.call(connectSshServerOp, { id });
    const trustedHost = sshHostKeySchema.parse(trust.raw.json().error.details);
    expect((await t.call(connectSshServerOp, { id, trustedHost })).body).toMatchObject({
      sftp: false,
      hostKey: trustedHost,
    });
    const { dataDir } = t;
    await t.close();
    t = await createTestApp({ env: emptyAgent, dataDir });
    await t.app.services.credentials.unlock(master);
    expect((await t.call(connectSshServerOp, { id })).body.sftp).toBe(false);
    const { body: term } = await t.call(openSshTerminalOp, { id });
    await t.call(writeSshTerminalOp, { id, terminalId: term.id, data: 'pwd\r' });
    expect(await observe(t, id, term.id, '/home/aw')).toContain('/home/aw');
    const changed = await t.call(saveSshServerOp, { id, config: { ...config, username: 'other' } });
    expect(changed.body).toMatchObject({ connectionId: null, hasCredential: false, hostKey: null });
    expect((await t.call(removeSshServerOp, { id })).status).toBe(204);
    expect((await t.call(listSshServersOp, {})).body.items).toEqual([]);
  } finally {
    await t.close();
    await target.stop();
  }
});

it('Agent 缺失提示可换认证方式，独立测试 Agent 仅持有本次临时密钥', async () => {
  const key = join(await mkdtemp(join(tmpdir(), 'agent-')), 'test');
  await run('ssh-keygen', ['-t', 'ed25519', '-q', '-N', '', '-f', key]);
  const target = await startSsh({ publicKey: await readFile(`${key}.pub`, 'utf8') });
  const config = { ...target.config, authKind: SshAuthKind.Agent };
  let t = await createTestApp({ env: emptyAgent });
  const agent = (await run('ssh-agent', ['-s'], { env: emptyAgent })).stdout;
  const socket = agent.match(/SSH_AUTH_SOCK=([^;]+)/u)?.[1];
  const pid = agent.match(/SSH_AGENT_PID=(\d+)/u)?.[1];
  if (!socket || !pid) throw new Error('Missing temporary agent');
  const env = { ...process.env, SSH_AUTH_SOCK: socket, SSH_AGENT_PID: pid };
  try {
    expect((await t.call(testSshServerOp, { config })).raw.json().error.code).toBe(ErrorCode.SshAgentUnavailable);
    await t.close();
    await run('ssh-add', [key], { env });
    t = await createTestApp({ env });
    expect((await t.call(listSshServersOp, {})).body.agentAvailable).toBe(true);
    const challenge = await t.call(testSshServerOp, { config });
    const trustedHost = sshHostKeySchema.parse(challenge.raw.json().error.details);
    expect((await t.call(testSshServerOp, { config, trustedHost })).body).toMatchObject({ shell: true, sftp: true });
  } finally {
    await t.close();
    await run('ssh-agent', ['-k'], { env });
    await target.stop();
  }
});

it('只信任 known_hosts 中地址、端口和公钥都匹配的记录，支持散列地址，已记住的指纹优先', async () => {
  const home = await mkdtemp(join(tmpdir(), 'aw ssh-home-'));
  const file = join(home, '.ssh', 'known_hosts');
  await mkdir(join(home, '.ssh'));
  const t = await createTestApp({ env: { ...emptyAgent, HOME: home, USERPROFILE: home } });
  const target = await startSsh();
  const { config, password: secret } = target;
  try {
    const {
      body: { id },
    } = await t.call(saveSshServerOp, { config });
    const connect = () => t.call(connectSshServerOp, { id, secret });
    const key = await target.exec('cat', '/tmp/hostkey.pub');
    const address = `[${config.host}]:${config.port}`;
    await writeFile(file, `${config.host} ${key}`);
    expect((await connect()).raw.json().error.code).toBe(ErrorCode.SshHostUnverified);
    await writeFile(file, `${address} ${key}`);
    await run('ssh-keygen', ['-H', '-f', file]);
    const original = await readFile(file, 'utf8');
    expect(original).not.toContain(config.host);
    const fingerprint = await target.fingerprint();
    expect((await connect()).body).toMatchObject({ hostKey: { fingerprint }, connectionId: expect.any(String) });
    expect(await readFile(file, 'utf8')).toBe(original);
    await t.call(disconnectSshServerOp, { id });
    await target.exec(
      'sh',
      '-ec',
      "mv /tmp/hostkey /tmp/oldkey; ssh-keygen -q -t ed25519 -N '' -f /tmp/hostkey; kill -HUP 1",
    );
    const current = await target.exec('cat', '/tmp/hostkey.pub');
    await writeFile(file, `${address} ${current}`);
    expect((await connect()).raw.json().error).toMatchObject({
      code: ErrorCode.SshHostUnverified,
      details: { previous: fingerprint, fingerprint: await target.fingerprint() },
    });
    const test = () => t.call(testSshServerOp, { config, secret });
    await writeFile(file, `${address} ${key}`);
    expect((await test()).raw.json().error.details.previous).toBe(fingerprint);
    await writeFile(file, `@cert-authority ${address} ${current}`);
    expect((await test()).raw.json().error.code).toBe(ErrorCode.SshHostUnverified);
    await writeFile(file, `${address} ${current}@revoked ${address} ${current}`);
    expect((await test()).raw.json().error.code).toBe(ErrorCode.SshHostRevoked);
  } finally {
    await t.close();
    await target.stop();
  }
});
