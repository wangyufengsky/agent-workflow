import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { connect as tcpConnect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import {
  connectSshServerOp,
  disconnectSshServerOp,
  discoverSshConfigOp,
  ErrorCode,
  importSshConfigOp,
  listSshServersOp,
  openSshTerminalOp,
  removeSshServerOp,
  SshAuthKind,
  saveSshServerOp,
  sshHostKeySchema,
  testSshServerOp,
  writeSshTerminalOp,
} from '@aw/shared';
import ssh2, { type Server } from 'ssh2';
import { afterEach, expect, it } from 'vitest';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';

const execFileAsync = promisify(execFile);
const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanup.length) {
    const fn = cleanup.pop();
    if (fn) await fn();
  }
});

async function makeHostKey(dir: string, name: string) {
  const file = join(dir, name);
  await execFileAsync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', file]);
  return readFile(file);
}

async function listen(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') return reject(new Error('Expected TCP port'));
      resolve(addr.port);
    });
  });
}

async function startInProcessBastion(key: Buffer, user: string, password: string) {
  let forwards = 0;
  const server = new ssh2.Server({ hostKeys: [key] }, (client) => {
    client.on('error', () => {});
    client.on('authentication', (ctx) => {
      if (ctx.method === 'password' && ctx.username === user && ctx.password === password) ctx.accept();
      else ctx.reject();
    });
    client.on('ready', () => {
      client.on('tcpip', (accept, reject, info) => {
        if (info.destIP !== '127.0.0.1') {
          reject();
          return;
        }
        forwards++;
        const channel = accept();
        const socket = tcpConnect(info.destPort, info.destIP);
        socket.on('error', () => channel.destroy());
        channel.on('error', () => socket.destroy());
        socket.pipe(channel);
        channel.pipe(socket);
      });
    });
  });
  const port = await listen(server);
  cleanup.push(() => new Promise((resolve) => server.close(() => resolve())));
  return { port, getForwards: () => forwards };
}

async function startInProcessTarget(key: Buffer, user: string, password: string) {
  const server = new ssh2.Server({ hostKeys: [key] }, (client) => {
    client.on('error', () => {});
    client.on('authentication', (ctx) => {
      if (ctx.method === 'password' && ctx.username === user && ctx.password === password) ctx.accept();
      else ctx.reject();
    });
    client.on('ready', () => {
      client.on('session', (accept) => {
        const session = accept();
        session.on('pty', (acceptPty) => acceptPty());
        session.on('shell', (acceptShell) => {
          const stream = acceptShell();
          stream.write('TARGET_READY\r\n');
          stream.on('data', (chunk: Buffer) => {
            if (chunk.toString('utf8').includes('ping')) stream.write('PONG_VIA_BASTION\r\n');
          });
        });
      });
    });
  });
  const port = await listen(server);
  cleanup.push(() => new Promise((resolve) => server.close(() => resolve())));
  return { port };
}

async function observe(t: TestApp, id: string, terminalId: string, match: string) {
  const reader = t.app.services.ssh.terminals.output({ id, terminalId });
  let text = '';
  for await (const chunk of reader.setEncoding('utf8')) {
    text += chunk;
    if (text.includes(match)) return text;
  }
  throw new Error('Shell ended before requested output');
}

it('connects target server through ProxyJump bastion, rejects cycles/in-use removal, and closes jump tunnel', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aw-proxyjump-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const bastionKey = await makeHostKey(dir, 'bastion');
  const targetKey = await makeHostKey(dir, 'target');
  const bastion = await startInProcessBastion(bastionKey, 'jumpuser', 'jump-pass');
  const target = await startInProcessTarget(targetKey, 'appuser', 'app-pass');

  const home = join(dir, 'home');
  await mkdir(join(home, '.ssh'), { recursive: true });
  await writeFile(
    join(home, '.ssh', 'config'),
    `
Host bastion
  HostName 127.0.0.1
  Port ${bastion.port}
  User jumpuser

Host app
  HostName 127.0.0.1
  Port ${target.port}
  User appuser
  ProxyJump bastion
`,
  );

  const t = await createTestApp({ env: { ...process.env, HOME: home, USERPROFILE: home, SSH_AUTH_SOCK: '' } });
  cleanup.push(() => t.close());
  await t.app.services.credentials.setupMasterPassword('test-master-pass');

  const discovered = (await t.call(discoverSshConfigOp, {})).body;
  expect(discovered.exists).toBe(true);
  expect(discovered.items.map((item) => item.alias)).toEqual(['bastion', 'app']);

  // Importing only the target without selecting or previously saving its ProxyJump host must fail explicitly.
  const unresolvedImport = await t.call(importSshConfigOp, { aliases: ['app'], environment: 'SIT', projectIds: [] });
  expect(unresolvedImport.status).toBe(409);
  expect(unresolvedImport.raw.json().error).toMatchObject({ code: ErrorCode.SshJumpInvalid });

  const imported = (
    await t.call(importSshConfigOp, { aliases: ['app', 'bastion'], environment: 'SIT', projectIds: [] })
  ).body.items;
  const savedBastion = imported.find((s) => s.name === 'bastion');
  const savedApp = imported.find((s) => s.name === 'app');
  if (!savedBastion || !savedApp) throw new Error('Expected both imported servers');
  expect(savedApp.jumpServerId).toBe(savedBastion.id);

  // Removing an in-use jump host must fail explicitly.
  const deniedRemove = await t.call(removeSshServerOp, { id: savedBastion.id });
  expect(deniedRemove.status).toBe(409);
  expect(deniedRemove.raw.json().error).toMatchObject({ code: ErrorCode.SshJumpInvalid });

  // Self-reference and cycle must fail explicitly.
  const selfCycle = await t.call(saveSshServerOp, {
    id: savedBastion.id,
    config: {
      name: savedBastion.name,
      environment: savedBastion.environment,
      host: savedBastion.host,
      port: savedBastion.port,
      username: savedBastion.username,
      authKind: savedBastion.authKind,
      keyPath: savedBastion.keyPath,
      initialDirectory: '',
      projectIds: [],
      notes: '',
      jumpServerId: savedApp.id,
    },
  });
  expect(selfCycle.status).toBe(409);
  expect(selfCycle.raw.json().error).toMatchObject({ code: ErrorCode.SshJumpInvalid });

  // Connecting target before verifying bastion reports SSH_JUMP_INVALID pointing to the jump host.
  const unverifiedHop = await t.call(testSshServerOp, {
    id: savedApp.id,
    config: {
      name: savedApp.name,
      environment: savedApp.environment,
      host: savedApp.host,
      port: savedApp.port,
      username: savedApp.username,
      authKind: SshAuthKind.Password,
      keyPath: '',
      initialDirectory: '',
      projectIds: [],
      notes: '',
      jumpServerId: savedBastion.id,
    },
    secret: 'app-pass',
  });
  expect(unverifiedHop.status).toBe(409);
  expect(unverifiedHop.raw.json().error).toMatchObject({
    code: ErrorCode.SshJumpInvalid,
    details: { jumpServerId: savedBastion.id, jumpName: 'bastion', cause: ErrorCode.SshAuthenticationFailed },
  });

  // Verify bastion host key & remember credential.
  const bastionProbe = await t.call(connectSshServerOp, {
    id: savedBastion.id,
    secret: 'jump-pass',
    remember: true,
  });
  const bastionHostKey = sshHostKeySchema.parse(bastionProbe.raw.json().error.details);
  const bastionConnected = await t.call(connectSshServerOp, {
    id: savedBastion.id,
    secret: 'jump-pass',
    remember: true,
    trustedHost: bastionHostKey,
  });
  expect(bastionConnected.status).toBe(200);

  // Connect target through bastion.
  const targetProbe = await t.call(connectSshServerOp, { id: savedApp.id, secret: 'app-pass' });
  const targetHostKey = sshHostKeySchema.parse(targetProbe.raw.json().error.details);
  const targetConnected = await t.call(connectSshServerOp, {
    id: savedApp.id,
    secret: 'app-pass',
    trustedHost: targetHostKey,
  });
  expect(targetConnected.status).toBe(200);
  expect(bastion.getForwards()).toBeGreaterThanOrEqual(1);

  const term = (await t.call(openSshTerminalOp, { id: savedApp.id })).body;
  const waited = observe(t, savedApp.id, term.id, 'PONG_VIA_BASTION');
  await t.call(writeSshTerminalOp, { id: savedApp.id, terminalId: term.id, data: 'ping\r' });
  expect(await waited).toContain('PONG_VIA_BASTION');

  await t.call(disconnectSshServerOp, { id: savedApp.id });
  const after = (await t.call(listSshServersOp, {})).body.items.find((s) => s.id === savedApp.id);
  expect(after?.connectionId).toBeNull();
});
