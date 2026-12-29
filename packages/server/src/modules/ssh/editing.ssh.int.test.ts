import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  ATTACHMENT_READ_MAX_CHARS,
  browseSshOp,
  cancelAssistantCallOp,
  confirmAssistantCallOp,
  DevelopmentRole,
  DevelopmentWorkspaceKind,
  ErrorCode,
  getWorkspaceChangesOp,
  openDevelopmentConversationOp,
  PermissionMode,
  ServerEventType,
  type SshFilePage,
  saveSshTextOp,
  sshFileResultSchema,
} from '@aw/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { startSsh } from '../../../test/helpers/ssh.ts';
import { sshChat } from '../../../test/helpers/ssh-chat.ts';
import { addProject } from '../../../test/helpers/tasks.ts';

let t: TestApp;
type Remote = Awaited<ReturnType<typeof startSsh>>;
const instances: Remote[] = [];
const path = '/home/aw/service.conf';
beforeEach(async () => {
  t = await createTestApp();
});
afterEach(async () => {
  await t.close();
  await Promise.all(instances.splice(0).map((s) => s.stop()));
});
async function store(s: Remote, text: string) {
  await s.exec('sh', '-c', 'printf "%s" "$1" > "$2"; chown aw "$2"; chmod 660 "$2"', 'write', text, path);
}
async function setup(mode: PermissionMode = PermissionMode.Full, sftp: true | 'direct' = true) {
  const s = await startSsh({ sftp });
  instances.push(s);
  if (instances.length > 1) {
    s.config.environment = 'UAT';
    s.config.notes = '核对 UAT 手册 /docs/service.md';
  }
  await store(s, 'level=old\n');
  const c = await sshChat(t, s, mode);
  const read = (id?: string) =>
    c.run('ssh_read_file', { path }, id).then((r) => textPage(sshFileResultSchema.parse(r).page));
  const confirm = async () => {
    const { body } = await t.call(confirmAssistantCallOp, { id: (await c.pending()).id });
    await t.fake.settled();
    if (!body.result?.ok) throw new Error('Missing file receipt');
    return sshFileResultSchema.parse(body.result.output);
  };
  return { ...c, s, read, confirm, contents: () => s.exec('cat', path) };
}
function textPage(page?: SshFilePage) {
  if (page?.kind !== 'text' || !page.version) throw Error('Expected versioned text');
  return { ...page, version: page.version };
}
const proposed = (version: string) => ({ path, version, oldText: 'level=old', newText: 'level=new' });

it('同名不同环境各自读取，跨目标、跨路径、移除再选的旧版本不能写，写入只落原目标', async () => {
  const a = await setup(),
    b = await setup();
  await b.select(true, a.id);
  expect(await a.run('ssh_list_servers', {})).toMatchObject({
    items: [
      { serverId: a.ref.serverId, environment: 'SIT' },
      { serverId: b.ref.serverId, environment: 'UAT', notes: b.s.config.notes },
    ],
  });
  const first = await a.read(),
    second = await b.read(a.id);
  expect(first.text).toEqual(second.text);
  expect(first.version).not.toBe(second.version);
  expect(await b.run('ssh_edit_file', proposed(first.version), a.id)).toMatchObject({ code: ErrorCode.SshFileVersion });
  expect(await a.run('ssh_edit_file', { ...proposed(first.version), path: '/tmp/else' })).toMatchObject({
    code: ErrorCode.SshFileVersion,
  });
  expect(await b.run('ssh_edit_file', proposed(second.version))).toMatchObject({ code: ErrorCode.SshFileVersion });
  const saved = sshFileResultSchema.parse(await b.run('ssh_edit_file', proposed(second.version), a.id));
  expect(saved).toMatchObject({
    state: 'completed',
    server: { environment: 'UAT' },
    file: { mode: 'replace', completed: 1 },
    page: { text: 'level=new\n', size: 10 },
  });
  expect(textPage(saved.page).version).not.toBe(second.version);
  expect(await b.contents()).toBe('level=new\n');
  expect(await b.s.exec('stat', '-c', '%a', path)).toBe('660\n');
  expect(await a.contents()).toBe('level=old\n');
  await a.select(false);
  expect(await a.run('ssh_edit_file', proposed(first.version))).toMatchObject({ code: ErrorCode.SshTargetRequired });
  expect((await b.read(a.id)).text).toBe('level=new\n');
  await a.select(true);
  expect(await a.run('ssh_edit_file', proposed(first.version))).toMatchObject({ code: ErrorCode.SshFileVersion });
});

it.each([PermissionMode.Ask, PermissionMode.Assisted])(
  '%s 核对审批前后同长度同时间的实质变化，拒绝不落盘，重新形成差异后才可改',
  async (mode) => {
    const { s, read, run, pending, contents, confirm } = await setup(mode);
    const { version } = await read();
    const proposedEdit = proposed(version);
    await run('ssh_edit_file', proposedEdit);
    const card = await pending();
    expect(card.input).toMatchObject({ ...proposedEdit, target: { environment: 'SIT', safeReplace: true } });
    await t.call(cancelAssistantCallOp, { id: card.id });
    expect(await contents()).toBe('level=old\n');
    await run('ssh_edit_file', proposedEdit);
    const time = (await s.exec('stat', '-c', '%Y', path)).trim();
    await store(s, 'level=uat\n');
    await s.exec('touch', '-d', '@' + time, path);
    const conflict = await confirm();
    expect(conflict).toMatchObject({
      state: 'failed',
      file: { conflict: true, completed: 0 },
      page: { text: 'level=uat\n' },
    });
    expect(await contents()).toBe('level=uat\n');
    const current = textPage(conflict.page);
    expect(current.version).not.toBe(version);
    await run('ssh_edit_file', { ...proposed(current.version), oldText: 'level=uat' });
    expect(await confirm()).toMatchObject({ state: 'completed', file: { completed: 1 } });
    expect(await contents()).toBe('level=new\n');
  },
);

it.each([true, 'direct'] as const)(
  '个人编辑保留完整长文本和换行，冲突只返回新稿，保存后重读且不通过全局事件广播内容 %s',
  async (sftp) => {
    const { s, server, contents } = await setup(PermissionMode.Full, sftp);
    const ref = { id: server.id, connectionId: server.connectionId ?? '', path };
    const original = '\uFEFF# 配置\r\n' + '压'.repeat(5000) + '\r\n';
    await store(s, original);
    const first = await t.call(browseSshOp, { ...ref, directory: false, fullText: true });
    const base = textPage(first.body);
    expect(base.text).toBe(original);
    const draft = original + randomUUID();
    const events: string[] = [];
    const off = t.app.events.subscribe((e) => events.push(JSON.stringify(e)));
    try {
      await store(s, original + 'changed');
      const stale = await t.call(saveSshTextOp, { ...ref, version: base.version, text: draft });
      expect(stale.body).toMatchObject({ state: 'failed', file: { conflict: true } });
      expect(await contents()).toBe(original + 'changed');
      const fresh = textPage(stale.body.page);
      expect(fresh.text).toBe(original + 'changed');
      const actual = await t.call(saveSshTextOp, { ...ref, text: draft, version: fresh.version });
      expect(actual.body).toMatchObject({
        state: 'completed',
        file: { mode: sftp === true ? 'replace' : 'overwrite' },
        page: { text: draft },
      });
      expect(await contents()).toBe(draft);
      expect(events.join('')).not.toContain(draft.slice(-36));
      expect(events.some((e) => e.includes(ServerEventType.SshActivity))).toBe(false);
      expect(
        (await t.call(saveSshTextOp, { ...ref, connectionId: 'stale', version: base.version, text: draft })).status,
      ).toBe(409);
    } finally {
      off();
    }
  },
);

it('分页编辑只替换唯一原文，不截短文件，空文件可写，二进制和非唯一匹配保留原文', async () => {
  const { s, run, read, contents } = await setup();
  const prefix = 'a'.repeat(ATTACHMENT_READ_MAX_CHARS);
  await store(s, prefix + '我的值\r\n');
  const first = sshFileResultSchema.parse(await run('ssh_read_file', { path })).page;
  expect(first).toMatchObject({ kind: 'text', next: prefix.length });
  expect(first).not.toHaveProperty('version');
  const last = textPage(
    sshFileResultSchema.parse(await run('ssh_read_file', { path, forEdit: true, cursor: first?.next })).page,
  );
  expect(
    await run('ssh_edit_file', { path, version: last.version, oldText: '我的值', newText: '$& 新值' }),
  ).toMatchObject({ state: 'completed', page: { text: prefix, next: prefix.length } });
  expect(await contents()).toBe(prefix + '$& 新值\r\n');
  await store(s, 'abc abc\n');
  const { version } = await read();
  expect(await run('ssh_edit_file', { path, version, oldText: 'abc', newText: 'no' })).toMatchObject({
    state: 'failed',
  });
  expect(await contents()).toBe('abc abc\n');
  await store(s, '');
  expect(
    await run('ssh_edit_file', { path, version: (await read()).version, oldText: '', newText: '新增' }),
  ).toMatchObject({ state: 'completed' });
  expect(await contents()).toBe('新增');
  await s.exec('sh', '-c', `printf '\\000' > ${path}`);
  expect(await run('ssh_read_file', { path, forEdit: true })).toMatchObject({ page: { kind: 'binary' } });
  expect(await run('ssh_edit_file', proposed(version))).toMatchObject({ code: ErrorCode.SshFileVersion });
});

it('开发会话的只读角色不能远程写入，Build 修改后本地同名文件和 Git 变更视图不受影响', async () => {
  const { select, read, run, contents } = await setup();
  const { project } = await addProject(t);
  for (const agentId of [DevelopmentRole.Readonly, DevelopmentRole.Build]) {
    const { body: c } = await t.call(openDevelopmentConversationOp, {
      projectId: project.id,
      kind: DevelopmentWorkspaceKind.Direct,
      agentId,
      permissionMode: PermissionMode.Full,
    });
    await select(true, c.id);
    if (!c.workspace) throw new Error('Expected workspace');
    await writeFile(join(c.workspace.directory, 'service.conf'), 'local-only');
    const changes = async () =>
      (await t.call(getWorkspaceChangesOp, { id: c.id, workspaceId: c.workspace?.id })).body.files;
    const before = await changes();
    expect(before.some((x) => x.path === 'service.conf')).toBe(true);
    const result = await run('ssh_edit_file', proposed((await read(c.id)).version), c.id);
    if (agentId === DevelopmentRole.Readonly) expect(result).toMatchObject({ code: ErrorCode.McpToolNotAllowed });
    else expect(result).toMatchObject({ state: 'completed' });
    expect(await contents()).toBe(agentId === DevelopmentRole.Readonly ? 'level=old\n' : 'level=new\n');
    expect(await changes()).toEqual(before);
  }
});
