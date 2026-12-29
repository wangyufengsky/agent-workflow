import {
  AssistantConfirmationStatus,
  AssistantPage,
  connectSshServerOp,
  createConversationOp,
  listConfirmationsOp,
  PermissionMode,
  saveSshServerOp,
  selectSshServerOp,
  sendAssistantMessageOp,
  setConversationPermissionModeOp,
} from '@aw/shared';
import { expect } from 'vitest';
import { script } from '../fakes/fake-opencode.ts';
import type { TestApp } from './app.ts';
import type { startSsh } from './ssh.ts';

export async function sshChat(
  t: TestApp,
  remote: Awaited<ReturnType<typeof startSsh>>,
  mode: PermissionMode = PermissionMode.Full,
) {
  const { config, password: secret } = remote;
  const {
    body: { id: serverId },
  } = await t.call(saveSshServerOp, { config });
  const trustedHost = { algorithm: 'ssh-ed25519', fingerprint: (await remote.fingerprint()) as string };
  const { body: server } = await t.call(connectSshServerOp, { id: serverId, secret, trustedHost });
  expect(server.connectionId).toBeTruthy();
  const {
    body: { id },
  } = await t.call(createConversationOp, {});
  await t.call(setConversationPermissionModeOp, { id, permissionMode: mode });
  const ref = { conversationId: id, serverId };
  const select = (selected: boolean, conversationId = id) =>
    t.call(selectSshServerOp, { conversationId, serverId, selected });
  expect((await select(true)).body.items).toMatchObject([{ id: serverId }]);
  const ask = async (behavior: ReturnType<typeof script>, conversationId = id, attachmentIds?: string[]) => {
    const index = t.fake.toolCalls.length;
    t.fake.enqueue(behavior);
    expect(
      (
        await t.call(sendAssistantMessageOp, {
          id: conversationId,
          text: '检查发布',
          ...(attachmentIds && { attachmentIds }),
          context: { page: AssistantPage.Home, params: {} },
        })
      ).status,
    ).toBe(200);
    await t.fake.settled();
    return t.fake.toolCalls.slice(index);
  };
  const run = async (name: string, input: Record<string, unknown>, conversationId = id) => {
    const calls = await ask(
      script().callDeferredTool(name, name === 'ssh_list_servers' ? input : { serverId, ...input }),
      conversationId,
    );
    expect(calls).toHaveLength(1);
    return calls[0]?.result;
  };
  const pending = async () => {
    const cards = (await t.call(listConfirmationsOp, { id })).body.items.filter(
      (c) => c.status === AssistantConfirmationStatus.Pending,
    );
    expect(cards).toHaveLength(1);
    if (!cards[0]) throw new Error('Expected an SSH approval');
    return cards[0];
  };
  return { id, server, ref, select, ask, run, pending, exec: (command: string) => run('ssh_exec', { command }) };
}
