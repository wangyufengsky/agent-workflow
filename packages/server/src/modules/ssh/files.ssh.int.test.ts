import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  ATTACHMENT_READ_MAX_CHARS,
  addLocalFileOp,
  browseSshOp,
  cancelAssistantCallOp,
  confirmAssistantCallOp,
  createConversationOp,
  DevelopmentRole,
  DevelopmentWorkspaceKind,
  disconnectSshServerOp,
  ErrorCode,
  ExcelVisibility,
  listSshServersOp,
  openDevelopmentConversationOp,
  PermissionMode,
  ServerEventType,
  SshState,
  SshWriteMode,
  setExcelVisibilityOp,
  sshFileResultSchema,
  sshFrameSchema,
  stopSshActivityOp,
  TranscriptEntryKind,
  transferSshOp,
} from '@aw/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { startSsh } from '../../../test/helpers/ssh.ts';
import { sshChat } from '../../../test/helpers/ssh-chat.ts';
import { addProject } from '../../../test/helpers/tasks.ts';

let t: TestApp;
let remote: Awaited<ReturnType<typeof startSsh>>;
beforeEach(async () => {
  t = await createTestApp();
});
afterEach(async () => {
  await t.close();
  await remote?.stop();
});
async function setup(mode: PermissionMode = PermissionMode.Full, sftp: boolean | 'direct' = true) {
  remote = await startSsh({ sftp });
  const chat = await sshChat(t, remote, mode);
  async function attach(name: string, bytes: string | Buffer, id = chat.id) {
    const path = join(t.dataDir, name);
    await writeFile(path, bytes);
    const { body } = await t.call(addLocalFileOp, { path });
    await chat.ask(script().text('收到'), id, [body.id]);
    return { path, id: body.id };
  }
  async function approve() {
    const card = await chat.pending();
    const { body } = await t.call(confirmAssistantCallOp, { id: card.id });
    await t.fake.settled();
    return body.result;
  }
  return { ...chat, attach, approve };
}

it('用附件 ID 上传执行时的原件，分段浏览，下载原始报告只生成一张带来源的卡，重名另存', async () => {
  const { run, attach, server, id, pending, approve } = await setup(PermissionMode.Ask);
  expect(server.safeReplace).toBe(true);
  const token = randomUUID();
  const pkg = await attach("交易 ' 服务.jar", 'first');
  const path = "产品 ' 发布.jar";
  const content = Buffer.concat([Buffer.from([255, 0]), Buffer.from(token)]);
  await writeFile(pkg.path, content);
  await run('ssh_upload', { attachment_id: pkg.id, path });
  const cards = t.app.services.ssh.conversations.list(id);
  expect(cards.activities).toHaveLength(0);
  expect((await pending()).input).toMatchObject({
    target: { source: { name: "交易 ' 服务.jar", localFile: true }, safeReplace: true },
  });
  const request = { result: await approve() };
  expect(request.result).toMatchObject({
    ok: true,
    output: { state: 'completed', file: { bytes: content.length, totalBytes: content.length, mode: 'create' } },
  });
  const full = join(remote.config.initialDirectory, path);
  expect(await remote.exec('base64', full)).toEqual(content.toString('base64') + '\n');
  expect(await run('ssh_list_files', { path: '.' })).toMatchObject({
    page: { kind: 'directory', items: [{ name: path, size: content.length }] },
  });
  expect(await run('ssh_read_file', { path })).toMatchObject({ page: { kind: 'binary' } });
  await remote.exec(
    'sh',
    '-c',
    `head -c ${ATTACHMENT_READ_MAX_CHARS - 1} /dev/zero | tr '\\000' A > /tmp/test.log; echo '💡回执${token}' >> /tmp/test.log`,
  );
  const next = ATTACHMENT_READ_MAX_CHARS - 1;
  expect(await run('ssh_read_file', { path: '/tmp/test.log' })).toMatchObject({
    page: { kind: 'text', text: 'A'.repeat(next), next },
  });
  expect(await run('ssh_read_file', { path: '/tmp/test.log', cursor: next })).toMatchObject({
    page: { kind: 'text', text: `💡回执${token}\n`, next: null },
  });
  for (const name of ['报告.txt', '报告 (2).txt']) {
    const download = await run('ssh_download', { path: '/tmp/test.log', name: '报告.txt' });
    expect(download).toMatchObject({ file: { local: name, completed: 1 }, state: 'completed' });
    expect(await readFile(t.app.services.assistant.fileOf(id, name), 'utf8')).toBe(
      'A'.repeat(next) + `💡回执${token}\n`,
    );
    const entries = t.app.services.assistant
      .transcript(id, 0)
      .entries.filter((e) => e.kind === TranscriptEntryKind.Attachment && e.data.path === name);
    expect(entries).toMatchObject([{ data: { remote: { serverId: server.id, path: '/tmp/test.log' } } }]);
  }
});

it.each([PermissionMode.Ask, PermissionMode.Assisted, PermissionMode.Full])(
  '%s 服务端未公告安全替换时只按原界面请求一次，直接覆盖',
  async (mode) => {
    const { server, attach, run, pending, approve } = await setup(mode, 'direct');
    expect(server.safeReplace).toBe(false);
    const item = await attach('快照.txt', 'original snap');
    await writeFile(item.path, 'changed on disk');
    const path = '/tmp/test';
    await remote.exec('sh', '-c', 'echo OLD >/tmp/test && chown aw /tmp/test');
    const send = () => run('ssh_upload', { path, attachment_id: item.id });
    if (mode !== PermissionMode.Full) {
      await send();
      const request = await pending();
      expect(request.input).toMatchObject({ target: { safeReplace: false, source: { localFile: false } } });
      await t.call(cancelAssistantCallOp, { id: request.id });
      await t.fake.settled();
      expect(await remote.exec('cat', path)).toBe('OLD\n');
    }
    const result = await send();
    const confirmed = mode !== PermissionMode.Full ? await approve() : null;
    const receipt = confirmed?.ok ? confirmed.output : result;
    expect(receipt).toMatchObject({ state: 'completed', file: { mode: SshWriteMode.Overwrite } });
    expect(await remote.exec('cat', path)).toBe('original snap');
  },
);

it('移动引用后原文件不动，安全替换失败不回退，跨会话和受限工作簿均无法上传', async () => {
  const { attach, run, select, ask } = await setup();
  const pkg = await attach('安装包.jar', 'A');
  const path = '/tmp/old';
  await remote.exec(
    'sh',
    '-c',
    'echo OLD > /tmp/old; mkdir /tmp/locked; echo ORIGINAL >/tmp/locked/file; chown aw /tmp/locked/file',
  );
  await rename(pkg.path, pkg.path + '.moved');
  expect(await run('ssh_upload', { path, attachment_id: pkg.id })).toMatchObject({
    code: ErrorCode.AttachmentSourceInvalid,
  });
  expect(await remote.exec('cat', path)).toBe('OLD\n');
  await rename(pkg.path + '.moved', pkg.path);
  const failed = await run('ssh_upload', { path: '/tmp/locked/file', attachment_id: pkg.id });
  expect(failed).toMatchObject({ state: 'failed', error: expect.any(String), file: { mode: SshWriteMode.Replace } });
  expect(await remote.exec('cat', '/tmp/locked/file')).toBe('ORIGINAL\n');
  // sticky 目录允许暂存，目标可写但属于另一用户。最后一步改名失败，不能回退成截断写。
  await remote.exec('chmod', '666', path);
  expect(await run('ssh_upload', { path, attachment_id: pkg.id })).toMatchObject({
    state: SshState.Failed,
    error: expect.any(String),
    file: { mode: SshWriteMode.Replace, bytes: 1, completed: 0 },
  });
  expect(await remote.exec('find', '/tmp', '-name', '*.part')).toBe('');
  expect(await remote.exec('cat', path)).toBe('OLD\n');
  const other = (await t.call(createConversationOp, {})).body;
  await select(true, other.id);
  expect(await run('ssh_upload', { path, attachment_id: pkg.id }, other.id)).toMatchObject({
    code: ErrorCode.AttachmentNotFound,
  });
  const local = join(t.dataDir, '销售.xlsx');
  await writeFile(
    local,
    await readFile(new URL('../../../test/fixtures/office/sales.libreoffice.xlsx', import.meta.url)),
  );
  const book = (await t.call(addLocalFileOp, { path: local })).body;
  expect((await t.call(setExcelVisibilityOp, { id: book.id, visibility: ExcelVisibility.Structure })).status).toBe(200);
  await ask(script().text('收到'), other.id, [book.id]);
  expect(await run('ssh_upload', { path, attachment_id: book.id }, other.id)).toMatchObject({
    code: ErrorCode.McpToolNotAllowed,
  });
  expect(await remote.exec('cat', path)).toBe('OLD\n');
});

it('SFTP 不可用时没有文件操作，仍能运行命令', async () => {
  const { exec, run } = await setup(PermissionMode.Full, false);
  expect(await run('ssh_list_files', { path: '.' })).toMatchObject({ code: ErrorCode.SshSftpUnavailable });
  expect(await exec('echo available')).toMatchObject({ stdout: 'available\n' });
});
it('指定日志软链可以打开，批量下载跳过越界链接和循环，个人目录双向传输不进入会话', async () => {
  const { run, server, id } = await setup();
  await remote.exec(
    'sh',
    '-ec',
    `mkdir -p /tmp/logs/v1/empty; echo 日志 >/tmp/logs/v1/运行.txt; ln -s v1 /tmp/logs/current; ln -s . /tmp/logs/v1/loop; ln -s /tmp /tmp/logs/v1/other`,
  );
  const path = '/tmp/logs/current';
  expect(await run('ssh_list_files', { path })).toMatchObject({
    page: { kind: 'directory', items: expect.arrayContaining([expect.objectContaining({ name: '运行.txt' })]) },
  });
  const receipt = sshFileResultSchema.parse(await run('ssh_download', { path }));
  expect(receipt).toMatchObject({
    state: 'completed',
    file: { completed: 1, skipped: expect.arrayContaining(['loop', 'other']) },
  });
  const assistant = t.app.services.assistant;
  expect(await readFile(assistant.fileOf(id, join('current', '运行.txt')), 'utf8')).toBe('日志\n');
  expect(assistant.files(id)).toHaveLength(1);
  const ref = { id: server.id, connectionId: server.connectionId ?? '' };
  expect((await t.call(browseSshOp, { ...ref, path, directory: true })).body).toMatchObject({ kind: 'directory' });
  const localPath = join(t.dataDir, '本机');
  await mkdir(localPath);
  await writeFile(join(localPath, 'a.txt'), '文件');
  await symlink('.', join(localPath, 'loop'));
  await symlink('..', join(localPath, 'other'));
  const remoteDir = '我的目录';
  const uploaded = await t.call(transferSshOp, { ...ref, kind: 'upload', path: remoteDir, localPath });
  expect(uploaded.body).toMatchObject({
    state: 'completed',
    file: { completed: 1, skipped: expect.arrayContaining(['loop', 'other']) },
  });
  expect(await remote.exec('cat', join(remote.config.initialDirectory, remoteDir, 'a.txt'))).toBe('文件');
  const copy = await t.call(transferSshOp, { ...ref, kind: 'download', path: remoteDir, localPath });
  expect(copy.body).toMatchObject({ state: 'completed', file: { completed: 1 } });
  expect(await readFile(join(localPath, remoteDir, 'a.txt'), 'utf8')).toBe('文件');
  expect(t.app.services.ssh.conversations.list(id).activities).toHaveLength(2);
});

it('开发工作区上传使用真实检出，只能写入已授权的工作区，其他对话和只读角色不越权', async () => {
  const { run, select } = await setup();
  const { project } = await addProject(t);
  const open = async (agentId: DevelopmentRole) => {
    const { body: c } = await t.call(openDevelopmentConversationOp, {
      projectId: project.id,
      kind: DevelopmentWorkspaceKind.Direct,
      agentId,
      permissionMode: PermissionMode.Full,
    });
    await select(true, c.id);
    if (!c.workspace) throw new Error('Expected workspace');
    return { id: c.id, workspaceId: c.workspace.id, dir: c.workspace.directory };
  };
  const read = await open(DevelopmentRole.Readonly);
  const path = '/tmp/package';
  await remote.exec('sh', '-c', 'echo X >/tmp/package; chown aw /tmp/package');
  expect(await run('ssh_download', { workspaceId: read.workspaceId, path, name: 'output.txt' }, read.id)).toMatchObject(
    { code: ErrorCode.McpToolNotAllowed },
  );
  expect(await run('ssh_download', { path }, read.id)).toMatchObject({ state: 'completed' });
  const c = await open(DevelopmentRole.Build);
  await writeFile(join(c.dir, '程序.jar'), 'app');
  const workspace = { workspaceId: c.workspaceId, path: '程序.jar' };
  expect(await run('ssh_upload', { workspace, path }, c.id)).toMatchObject({
    state: 'completed',
    file: { mode: 'replace' },
  });
  expect(await remote.exec('cat', path)).toBe('app');
  expect(await run('ssh_upload', { workspace, path })).toMatchObject({ code: ErrorCode.AssistantWorkspaceUnavailable });
  expect(await run('ssh_upload', { workspace: { ...workspace, path: '../other' }, path }, c.id)).toMatchObject({
    code: ErrorCode.AttachmentSourceInvalid,
  });
  expect(await run('ssh_download', { workspaceId: c.workspaceId, name: 'out.txt', path }, c.id)).toMatchObject({
    state: 'completed',
  });
  expect(await readFile(join(c.dir, 'out.txt'), 'utf8')).toBe('app');
});

it.each([true, 'direct'] as const)('中止上传和下载释放本次文件，核对原件和覆盖现场 %s', async (sftp) => {
  const { ref, run, attach, id } = await setup(PermissionMode.Full, sftp);
  const bytes = 16 * 1024 * 1024;
  const pkg = await attach('大包.jar', Buffer.alloc(bytes, 65));
  const path = '/tmp/target';
  await remote.exec(
    'sh',
    '-ec',
    `echo OLD >/tmp/target; chown aw /tmp/target; head -c ${bytes} /dev/zero >/tmp/report`,
  );
  async function cancel(name: string, args: Record<string, unknown>) {
    const stream = t.app.services.ssh.conversations.output(ref);
    const result = run(name, args);
    let rest = '';
    for await (const chunk of stream.setEncoding('utf8')) {
      const lines = (rest + chunk).split('\n');
      rest = lines.pop() ?? '';
      for (const line of lines) {
        const frame = sshFrameSchema.parse(JSON.parse(line));
        if (frame.type !== 'record' || !frame.record.file?.bytes || frame.record.state !== 'running') continue;
        expect(frame.record.file.bytes).toBeLessThan(bytes);
        expect((await t.call(listSshServersOp, {})).body.items[0]?.transfers).toBe(1);
        await t.call(stopSshActivityOp, { ...ref, operationId: frame.record.operationId });
        const receipt = sshFileResultSchema.parse(await result);
        expect(receipt.state).toBe(SshState.Stopped);
        expect(receipt.file.bytes).toBeLessThan(bytes);
        expect((await t.call(listSshServersOp, {})).body.items[0]?.transfers).toBe(0);
        return receipt.file;
      }
    }
    throw new Error('Missing live progress');
  }
  const stopped = await cancel('ssh_upload', { path, attachment_id: pkg.id });
  if (sftp === 'direct') {
    expect(stopped.incomplete).toBe(true);
    expect(await remote.exec('head', '-c', '4', path)).toBe('AAAA');
  } else {
    expect(await remote.exec('cat', path)).toBe('OLD\n');
    expect(await remote.exec('find', '/tmp', '-name', '*.part')).toBe('');
  }
  expect((await readFile(pkg.path)).length).toBe(bytes);
  await cancel('ssh_download', { path: '/tmp/report' });
  expect(t.app.services.assistant.files(id)).toHaveLength(0);
  expect((await readdir(t.dataDir)).filter((p) => p.endsWith('.part'))).toHaveLength(0);
});
it('传输已收到部分字节时断开，不提交下载也不重新请求', async () => {
  const { ref, run, id } = await setup();
  const path = '/tmp/report.bin';
  await remote.exec('sh', '-c', 'head -c 16777216 /dev/zero >/tmp/report.bin');
  const feed = t.app.services.ssh.conversations.output(ref);
  const result = run('ssh_download', { path });
  let rest = '';
  for await (const chunk of feed.setEncoding('utf8')) {
    const lines = (rest + chunk).split('\n');
    rest = lines.pop() ?? '';
    if (
      !lines.some((line) => {
        const frame = sshFrameSchema.parse(JSON.parse(line));
        return frame.type === 'record' && frame.record.state === SshState.Running && frame.record.file?.bytes;
      })
    )
      continue;
    await t.call(disconnectSshServerOp, { id: ref.serverId });
    break;
  }
  expect(await result).toMatchObject({ state: SshState.Unknown, file: { completed: 0 } });
  expect((await readdir(t.dataDir)).filter((name) => name.endsWith('.part'))).toEqual([]);
  expect(t.app.services.assistant.files(id)).toHaveLength(0);
  expect(t.app.services.ssh.conversations.list(id).activities).toHaveLength(1);
});
it('对话侧栏中的手动传输不产生 AI 跟随事件，停止回答不打断用户传输', async () => {
  const { id, server, ref } = await setup();
  const localPath = join(t.dataDir, '手动上传.jar');
  const bytes = 4 * 1024 * 1024;
  await writeFile(localPath, Buffer.alloc(bytes, 65));
  const path = '/tmp/manual';
  const conversations = t.app.services.ssh.conversations;
  const events: string[] = [];
  const unsubscribe = t.app.events.subscribe((evt) => events.push(evt.type));
  const stream = conversations.output(ref);
  try {
    const result = t.call(transferSshOp, {
      id: server.id,
      connectionId: server.connectionId ?? '',
      conversationId: id,
      path,
      localPath,
      kind: 'upload',
    });
    let rest = '';
    for await (const chunk of stream.setEncoding('utf8')) {
      const lines = (rest + chunk).split('\n');
      rest = lines.pop() ?? '';
      if (!lines.length) continue;
      expect(sshFrameSchema.parse(JSON.parse(lines[0] ?? ''))).toMatchObject({
        type: 'record',
        record: { manual: true, state: 'running' },
      });
      conversations.stopAll(id);
      break;
    }
    expect((await result).body).toMatchObject({ state: SshState.Completed, file: { bytes } });
    expect(events).not.toContain(ServerEventType.SshActivity);
    expect(await remote.exec('stat', '-c', '%s', path)).toBe(`${bytes}\n`);
  } finally {
    unsubscribe();
  }
});
it('初始目录留空时下载当前目录沿用远端登录目录名，重名另存', async () => {
  remote = await startSsh();
  const { id, run } = await sshChat(t, { ...remote, config: { ...remote.config, initialDirectory: '' } });
  await remote.exec('sh', '-ec', 'mkdir /home/aw/logs; echo SIT > /home/aw/report.txt');
  for (const [path, local] of [
    ['.', 'aw'],
    ['logs/..', 'aw (2)'],
  ] as const) {
    expect(await run('ssh_download', { path })).toMatchObject({
      state: SshState.Completed,
      file: { local, path: '/home/aw' },
    });
    expect(await readFile(t.app.services.assistant.fileOf(id, join(local, 'report.txt')), 'utf8')).toBe('SIT\n');
  }
});
