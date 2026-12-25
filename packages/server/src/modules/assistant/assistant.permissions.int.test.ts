import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, rmdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  AppError,
  ASSISTANT_CONVERSATIONS_DIR,
  ASSISTANT_DIR,
  ASSISTANT_FILES_DIR,
  AssistantPage,
  abortAssistantOp,
  createConversationOp,
  DevelopmentRole,
  DevelopmentWorkspaceKind,
  deleteConversationOp,
  ErrorCode,
  GitCheckoutKind,
  gitStatusOp,
  openDevelopmentConversationOp,
  PermissionDecision,
  PermissionMode,
  replyAssistantPermissionOp,
  ServerEventType,
  sendAssistantMessageOp,
  TranscriptEntryKind,
} from '@aw/shared';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { addProject } from '../../../test/helpers/tasks.ts';

let app: TestApp;
let id: string;
beforeEach(async () => {
  app = await createTestApp();
  id = (await app.call(createConversationOp, {})).body.id;
});
afterEach(async () => {
  await app.close();
});

async function ask(command: string, reply?: PermissionDecision) {
  app.fake.enqueue(script().requestPermission('bash', [command], { command }).text('已处理'));
  const updated = waitForEvent(
    app.app.events,
    ServerEventType.AssistantUpdated,
    (event) => event.id === id && (!event.busy || !!event.pendingPermissions.length),
  );
  await app.call(sendAssistantMessageOp, { id, text: command, context: { page: AssistantPage.Home, params: {} } });
  const [pending] = (await updated).pendingPermissions;
  if (reply) {
    if (!pending?.bashGrant) throw new Error('Expected a scoped Bash request');
    const response = await app.call(replyAssistantPermissionOp, { id, permissionId: pending.permissionId, reply });
    expect(response.status).toBe(200);
  } else expect(pending).toBeUndefined();
  await app.fake.settled();
  return pending;
}

it('用户权限和自动答复分别写入一次，重启后保留决定和范围，历史不触发授权', async () => {
  const first = await ask('echo synthetic', PermissionDecision.Reject);
  const second = await ask('echo synthetic', PermissionDecision.Once);
  const third = await ask('echo synthetic', PermissionDecision.Always);
  await ask('echo synthetic');
  const fourth = await ask('echo different', PermissionDecision.Reject);
  expect(app.fake.permissionReplies.map((entry) => entry.reply)).toEqual(['reject', 'once', 'once', 'once', 'reject']);
  const { dataDir } = app;
  await app.close();
  app = await createTestApp({ dataDir });
  expect(app.app.services.assistant.get(id).pendingPermissions).toEqual([]);
  expect(app.fake.permissionReplies).toEqual([]);
  const replies = app.app.services.assistant
    .history(id)
    .entries.filter((entry) => entry.kind === TranscriptEntryKind.PermissionReply);
  expect(replies.map((entry) => entry.data)).toMatchObject([
    { permissionId: first?.permissionId, reply: 'reject', automatic: false },
    { permissionId: second?.permissionId, reply: 'once', automatic: false },
    {
      permissionId: third?.permissionId,
      reply: 'always',
      automatic: false,
      command: 'echo synthetic',
      directory: third?.bashGrant?.directory,
    },
    { reply: 'once', automatic: true },
    { permissionId: fourth?.permissionId, reply: 'reject', automatic: false },
  ]);
});

async function waitForPermission(conversationId = id) {
  const updated = waitForEvent(
    app.app.events,
    ServerEventType.AssistantUpdated,
    (event) => event.id === conversationId && event.pendingPermissions.length > 0,
  );
  await app.call(sendAssistantMessageOp, {
    id: conversationId,
    text: '读取',
    context: { page: AssistantPage.Home, params: {} },
  });
  const [pending] = (await updated).pendingPermissions;
  if (!pending) throw new Error('Expected a pending permission');
  return pending.permissionId;
}

it('原生已答复后即使记录写入失败，也不能再次答复或虚构结果', async () => {
  app.fake.enqueue(script().requestPermission('bash', ['echo synthetic']).hang());
  const input = { id, permissionId: await waitForPermission(), reply: PermissionDecision.Reject };
  const file = join(app.dataDir, ASSISTANT_DIR, ASSISTANT_CONVERSATIONS_DIR, `${id}.jsonl`);
  const saved = `${file}.bak`;
  await rename(file, saved);
  await mkdir(file);
  try {
    const response = await app.call(replyAssistantPermissionOp, input);
    expect(response.status).toBe(200);
    expect(response.body.pendingPermissions).toEqual([]);
  } finally {
    await rmdir(file);
    await rename(saved, file);
  }
  expect((await app.call(replyAssistantPermissionOp, input)).status).toBe(404);
  expect(app.fake.permissionReplies.map((entry) => entry.reply)).toEqual(['reject']);
  const entries = app.app.services.assistant.history(id).entries;
  expect(entries.filter((entry) => entry.kind === TranscriptEntryKind.Permission)).toHaveLength(1);
  expect(entries.filter((entry) => entry.kind === TranscriptEntryKind.PermissionReply)).toHaveLength(0);
  expect(app.logs.some((entry) => entry.msg === 'could not append permission reply')).toBe(true);
});

function delayReply() {
  const resume = Promise.withResolvers<void>();
  const reply = app.fake.replyPermission.bind(app.fake);
  vi.spyOn(app.fake, 'replyPermission').mockImplementationOnce(async (input) => {
    await reply(input);
    await resume.promise;
  });
  return resume;
}

async function editable(kind: DevelopmentWorkspaceKind) {
  const { repo, project } = await addProject(app);
  const {
    body: { id, workspace },
  } = await app.call(openDevelopmentConversationOp, {
    kind,
    projectId: project.id,
    agentId: DevelopmentRole.Build,
    permissionMode: PermissionMode.Ask,
  });
  if (!workspace) throw new Error('Missing workspace');
  const git = (...args: string[]) => repo.git('-C', workspace.directory, ...args);
  const edit = () => script().requestPermission('edit', ['demo.txt'], { filePath: 'demo.txt' });
  const request = async () => {
    app.fake.enqueue(edit());
    return waitForPermission(id);
  };
  const approve = (permissionId: string) =>
    app.call(replyAssistantPermissionOp, { id, permissionId, reply: PermissionDecision.Always });
  return { id, git, workspace, project, edit, request, approve };
}

it('原生编辑等待批准时即使直接目录只切了分支，也要拒绝旧授权并重新询问', async () => {
  const { id, git, request, approve } = await editable(DevelopmentWorkspaceKind.Direct);
  const permissionId = await request();
  await git('switch', '-c', 'unrelated');
  const response = await approve(permissionId);
  expect(app.fake.permissionReplies).toEqual([{ permissionId, reply: PermissionDecision.Reject }]);
  expect(response.raw.json()).toMatchObject({ error: { code: ErrorCode.AssistantWorkspaceUnavailable } });
  await app.fake.settled();
  expect(app.app.services.assistant.get(id).pendingPermissions).toEqual([]);
  expect(
    app.app.services.assistant.history(id).entries.filter((e) => e.kind === TranscriptEntryKind.PermissionReply),
  ).toMatchObject([{ data: { permissionId, reply: 'reject' } }]);
  await git('switch', '-');
  expect((await approve(await request())).status).toBe(200);
  await app.fake.settled();
});

it('原生编辑等待批准时同名目录被替换，不把授权交给新目录', async () => {
  const {
    workspace: { directory },
    request,
    approve,
  } = await editable(DevelopmentWorkspaceKind.Isolated);
  const permissionId = await request();
  const original = `${directory}-original`;
  await rename(directory, original);
  await mkdir(directory);
  try {
    await writeFile(join(directory, 'demo.txt'), '用户文件');
    const response = await approve(permissionId);
    expect(app.fake.permissionReplies).toEqual([{ permissionId, reply: 'reject' }]);
    expect(response.raw.json()).toMatchObject({ error: { code: ErrorCode.AssistantWorkspaceUnavailable } });
    expect(await readFile(join(directory, 'demo.txt'), 'utf8')).toBe('用户文件');
  } finally {
    await rename(directory, `${directory}-replacement`);
    await rename(original, directory);
  }
});

it('普通会话等待原生 Bash 审批时同名产物目录被替换，旧请求失效', async () => {
  const command = 'echo synthetic';
  app.fake.enqueue(script().requestPermission('bash', [command], { command }));
  const permissionId = await waitForPermission();
  const directory = app.app.services.assistant.filesDir(id);
  await rename(directory, `${directory}-original`);
  await mkdir(directory);
  const response = await app.call(replyAssistantPermissionOp, { id, permissionId, reply: PermissionDecision.Once });
  expect(app.fake.permissionReplies).toEqual([{ permissionId, reply: 'reject' }]);
  expect(response.raw.json()).toMatchObject({ error: { code: ErrorCode.AssistantWorkspaceUnavailable } });
});

it('原生编辑允许同分支普通修改，隔离工作树切离登记分支后仍可查状态，不能继承自动授权', async () => {
  const { id, workspace, project, git, edit, request, approve } = await editable(DevelopmentWorkspaceKind.Isolated);
  const permissionId = await request();
  await writeFile(join(workspace.directory, 'demo.txt'), '用户草稿');
  expect((await approve(permissionId)).status).toBe(200);
  await app.fake.settled();
  await git('switch', '-c', 'unrelated');
  const checkout = { kind: GitCheckoutKind.Workspace, workspaceId: workspace.id };
  expect((await app.call(gitStatusOp, { id: project.id, checkout })).body).toMatchObject({ branch: 'unrelated' });
  app.fake.enqueue(edit());
  expect(
    (await app.call(sendAssistantMessageOp, { id, text: '修改', context: { page: AssistantPage.Home, params: {} } }))
      .status,
  ).toBe(200);
  await app.fake.settled();
  expect(app.fake.permissionReplies.map((r) => r.reply)).toEqual(['once', 'reject']);
});

it('Bash 单次答复已送出而持久授权尚未保存，切换分支不能补发总是允许', async () => {
  const { id, git, approve } = await editable(DevelopmentWorkspaceKind.Direct);
  const command = 'echo synthetic';
  const request = async () => {
    app.fake.enqueue(script().requestPermission('bash', [command], { command }));
    return waitForPermission(id);
  };
  const permissionId = await request();
  expect(app.app.services.assistant.get(id).pendingPermissions[0]?.bashGrant?.command).toBe(command);
  const resume = delayReply();
  const response = approve(permissionId);
  try {
    await app.fake.settled();
    await git('switch', '-c', 'unrelated');
  } finally {
    resume.resolve();
  }
  expect((await response).raw.json()).toMatchObject({ error: { code: ErrorCode.AssistantWorkspaceUnavailable } });
  expect(app.fake.permissionReplies).toEqual([{ permissionId, reply: 'once' }]);
  expect(
    app.app.services.assistant.history(id).entries.filter((e) => e.kind === TranscriptEntryKind.PermissionReply),
  ).toMatchObject([{ data: { permissionId, reply: 'once' } }]);
  await git('switch', '-');
  await app.call(replyAssistantPermissionOp, { id, permissionId: await request(), reply: PermissionDecision.Reject });
  await app.fake.settled();
});

it('请求处理完后对话已删除，迟到的答复不能重建历史', async () => {
  app.fake.enqueue(script().requestPermission('bash', ['echo synthetic']).text('已处理'));
  const permissionId = await waitForPermission();
  const resume = delayReply();
  const response = app.call(replyAssistantPermissionOp, { id, permissionId, reply: PermissionDecision.Reject });
  try {
    await app.fake.settled();
    expect((await app.call(deleteConversationOp, { id })).status).toBe(204);
  } finally {
    resume.resolve();
  }
  expect((await response).status).toBe(404);
  expect(existsSync(join(app.dataDir, ASSISTANT_DIR, ASSISTANT_CONVERSATIONS_DIR, `${id}.jsonl`))).toBe(false);
});

it('原生答复先于 HTTP 返回时，先记录本次决定再显示后续正文，HTTP 返回不重复记账', async () => {
  app.fake.enqueue(script().requestPermission('bash', ['echo sample']).text('操作结束'));
  const permissionId = await waitForPermission();
  const resume = delayReply();
  const response = app.call(replyAssistantPermissionOp, { id, permissionId, reply: PermissionDecision.Once });
  const entries = () => app.app.services.assistant.history(id).entries;
  try {
    await app.fake.settled();
    expect(entries().slice(-2)).toMatchObject([
      { kind: TranscriptEntryKind.PermissionReply, data: { permissionId, reply: 'once', automatic: false } },
      { kind: TranscriptEntryKind.Text, data: { text: '操作结束' } },
    ]);
  } finally {
    resume.resolve();
  }
  expect((await response).status).toBe(200);
  expect(entries().filter((e) => e.kind === TranscriptEntryKind.PermissionReply)).toHaveLength(1);
  expect(entries().at(-1)?.kind).toBe(TranscriptEntryKind.Text);
});

function nextDecision(permissionId: string) {
  return waitForEvent(
    app.app.events,
    ServerEventType.AssistantUpdated,
    (event) =>
      event.id === id && (!event.busy || event.pendingPermissions.some((p) => p.permissionId !== permissionId)),
  );
}

async function startGrant(permissionId: string) {
  const resume = delayReply();
  // 第二条申请必须先到。原复现等第二次判定结束才放行 HTTP，同范围现在要等授权保存，两者会互等。
  const arrived = waitForEvent(
    app.app.events,
    ServerEventType.AssistantTranscript,
    (event) => event.conversationId === id && event.entries.some((e) => e.kind === TranscriptEntryKind.Permission),
  );
  const next = nextDecision(permissionId);
  const response = app.call(replyAssistantPermissionOp, { id, permissionId, reply: PermissionDecision.Always });
  await arrived;
  return { resume, next, response };
}

async function rejectSecond(permissionId: string) {
  const response = await app.call(replyAssistantPermissionOp, { id, permissionId, reply: PermissionDecision.Reject });
  expect(response.status).toBe(200);
}

const command = 'echo synthetic';

// 另一会话仍可立即处理同一命令，无需等待首个会话。
async function checkOtherConversation() {
  const other = (await app.call(createConversationOp, {})).body.id;
  app.fake.enqueue(script().requestPermission('bash', [command], { command }));
  const unrelated = await waitForPermission(other);
  expect(app.app.services.assistant.get(other).pendingPermissions).toMatchObject([
    { permissionId: unrelated, bashGrant: { command } },
  ]);
  await app.call(abortAssistantOp, { id: other });
}

it('复审：允许当前会话后，同范围申请先于首次 HTTP 返回也不应二次询问', async () => {
  app.fake.enqueue(
    script()
      .requestPermission('bash', [command], { command })
      .requestPermission('bash', [command], { command })
      .text('已处理'),
  );
  const permissionId = await waitForPermission();
  const first = app.app.services.assistant.get(id).pendingPermissions[0];
  expect(first?.bashGrant?.command).toBe(command);
  const { resume, next, response } = await startGrant(permissionId);
  try {
    await checkOtherConversation();
  } finally {
    resume.resolve();
  }
  const result = await response;
  expect(result.status).toBe(200);
  expect(result.body.pendingPermissions).toEqual([]);
  const [second] = (await next).pendingPermissions;
  if (second) expect(second.bashGrant).toEqual(first?.bashGrant);
  expect(second).toBeUndefined();
  await app.fake.settled();
  expect(app.fake.permissionReplies.map((r) => r.reply)).toEqual(['once', 'once']);
  const decisions = () =>
    app.app.services.assistant.history(id).entries.filter((e) => e.kind === TranscriptEntryKind.PermissionReply);
  const saved = decisions();
  expect(saved.map((e) => e.data)).toMatchObject([
    { permissionId, reply: 'always', automatic: false, command, directory: first?.bashGrant?.directory },
    { reply: 'once', automatic: true },
  ]);
  const { dataDir } = app;
  await app.close();
  app = await createTestApp({ dataDir });
  expect(decisions()).toEqual(saved);
  expect(app.app.services.assistant.get(id).pendingPermissions).toEqual([]);
  expect(app.fake.permissionReplies).toEqual([]);
});

it.each([
  ['单次', PermissionDecision.Once, { command }],
  ['拒绝', PermissionDecision.Reject, { command }],
  ['命令变化', PermissionDecision.Always, { command: 'echo another' }],
  ['指纹变化', PermissionDecision.Always, { command, timeout: 1000 }],
  ['目录变化', PermissionDecision.Always, { command, workdir: 'sub' }],
] as const)('%s时后续申请单独处理，不等待首次 HTTP 也不复用授权', async (_, reply, input) => {
  app.fake.enqueue(
    script().requestPermission('bash', [command], { command }).requestPermission('bash', [input.command], input),
  );
  const permissionId = await waitForPermission();
  const first = app.app.services.assistant.get(id).pendingPermissions[0]?.bashGrant;
  if (!first) throw new Error('Expected a scoped Bash request');
  if ('workdir' in input) await mkdir(join(first.directory, input.workdir));
  const resume = delayReply();
  const next = nextDecision(permissionId);
  const response = app.call(replyAssistantPermissionOp, { id, permissionId, reply });
  try {
    const [second] = (await next).pendingPermissions;
    expect(second?.bashGrant?.command).toBe(input.command);
    if (reply === PermissionDecision.Always) expect(second?.bashGrant).not.toEqual(first);
    else expect(second?.bashGrant).toEqual(first);
  } finally {
    resume.resolve();
  }
  const [pending] = (await response).body.pendingPermissions;
  if (!pending) throw new Error('Expected another permission');
  await rejectSecond(pending.permissionId);
  await app.fake.settled();
  expect(app.fake.permissionReplies.map((r) => r.reply)).toEqual([
    reply === PermissionDecision.Reject ? 'reject' : 'once',
    'reject',
  ]);
});

it.each([
  ['webfetch', false],
  ['webfetch', true],
  ['bash', true],
] as const)('%s 仅复用已保存的授权，首次 HTTP 失败仍可处理下一次申请（失败 %s）', async (permission, failed) => {
  const input = permission === 'bash' ? { command } : undefined;
  const patterns = permission === 'bash' ? [command] : ['https://example.invalid/'];
  app.fake.enqueue(
    script().requestPermission(permission, patterns, input).requestPermission(permission, patterns, input),
  );
  const { resume, next, response } = await startGrant(await waitForPermission());
  if (failed) resume.reject(new AppError(ErrorCode.OpencodeRequestFailed, 'Test reply failed'));
  else resume.resolve();
  expect((await response).status).toBe(failed ? 502 : 200);
  const [second] = (await next).pendingPermissions;
  if (failed) {
    if (!second) throw new Error('Expected another permission');
    await rejectSecond(second.permissionId);
  } else expect(second).toBeUndefined();
  await app.fake.settled();
  expect(app.fake.permissionReplies.map((r) => r.reply)).toEqual(['once', failed ? 'reject' : 'once']);
  const decisions = app.app.services.assistant
    .history(id)
    .entries.filter((entry) => entry.kind === TranscriptEntryKind.PermissionReply);
  expect(decisions.map((d) => d.data.reply)).toEqual(failed ? ['reject'] : ['always', 'once']);
});

it('后续申请已到但 HTTP 尚未成功时，脚本改动使旧授权失效', async () => {
  const dir = join(app.dataDir, ASSISTANT_DIR, ASSISTANT_FILES_DIR, id);
  await mkdir(dir, { recursive: true });
  const file = join(dir, 'check.js');
  await writeFile(file, 'console.log(1)');
  const cmd = 'node check.js';
  app.fake.enqueue(
    script().requestPermission('bash', [cmd], { command: cmd }).requestPermission('bash', [cmd], { command: cmd }),
  );
  const permissionId = await waitForPermission();
  const first = app.app.services.assistant.get(id).pendingPermissions[0]?.bashGrant;
  if (!first) throw new Error('Expected a scoped Bash request');
  const { resume, next, response } = await startGrant(permissionId);
  try {
    await checkOtherConversation();
    await writeFile(file, 'console.log(2)');
  } finally {
    resume.resolve();
  }
  expect((await response).status).toBe(200);
  const [second] = (await next).pendingPermissions;
  if (!second?.bashGrant) throw new Error('Expected a new scoped Bash request');
  expect(second.bashGrant.fingerprint).not.toBe(first.fingerprint);
  await rejectSecond(second.permissionId);
  await app.fake.settled();
  expect(app.fake.permissionReplies.map((r) => r.reply)).toEqual(['once', 'reject']);
});
