import { existsSync } from 'node:fs';
import { mkdir, rename, rmdir } from 'node:fs/promises';
import { join } from 'node:path';
import {
  ASSISTANT_CONVERSATIONS_DIR,
  ASSISTANT_DIR,
  AssistantPage,
  createConversationOp,
  deleteConversationOp,
  PermissionDecision,
  replyAssistantPermissionOp,
  ServerEventType,
  sendAssistantMessageOp,
  TranscriptEntryKind,
} from '@aw/shared';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';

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

async function waitForPermission() {
  const updated = waitForEvent(
    app.app.events,
    ServerEventType.AssistantUpdated,
    (event) => event.id === id && event.pendingPermissions.length > 0,
  );
  await app.call(sendAssistantMessageOp, { id, text: '读取', context: { page: AssistantPage.Home, params: {} } });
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

it('请求处理完后对话已删除，迟到的答复不能重建历史', async () => {
  app.fake.enqueue(script().requestPermission('bash', ['echo synthetic']).text('已处理'));
  const permissionId = await waitForPermission();
  const resume = Promise.withResolvers<void>();
  const reply = app.fake.replyPermission.bind(app.fake);
  vi.spyOn(app.fake, 'replyPermission').mockImplementationOnce(async (input) => {
    await reply(input);
    await resume.promise;
  });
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
  const resume = Promise.withResolvers<void>();
  const reply = app.fake.replyPermission.bind(app.fake);
  vi.spyOn(app.fake, 'replyPermission').mockImplementationOnce(async (input) => {
    await reply(input);
    await resume.promise;
  });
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
