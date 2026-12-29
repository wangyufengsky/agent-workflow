import { AssistantPage, PermissionMode, type SshServerDTO } from '@aw/shared';
import { type APIRequestContext, expect } from '@playwright/test';
import { startSsh } from '../packages/server/test/helpers/ssh.ts';
import { API_BASE, AUTH } from './env.ts';

export async function sshWorkbench(
  request: APIRequestContext,
  ownConversation: (id: string) => void,
  permissionMode: PermissionMode = PermissionMode.Full,
  sftp: boolean | 'direct' = true,
  environment?: string,
) {
  const remote = await startSsh({ sftp });
  async function post(path: string, data: unknown = {}) {
    const result = await request.post(API_BASE + path, { headers: AUTH, data });
    await expect(result).toBeOK();
    return result;
  }
  const { config } = remote;
  if (environment) config.environment = environment;
  const server: SshServerDTO = await (await post('/ssh/servers', { config })).json();
  const base = `/ssh/servers/${server.id}`;
  const chat = async () => {
    const { id } = (await (await post('/assistant/conversations', { permissionMode })).json()) as { id: string };
    ownConversation(id);
    return id;
  };
  const dispose = async () => {
    try {
      await request.delete(API_BASE + base, { headers: AUTH });
    } finally {
      await remote.stop();
    }
  };
  try {
    const connection = await post(base + '/connect', {
      secret: remote.password,
      trustedHost: { algorithm: 'ssh-ed25519', fingerprint: await remote.fingerprint() },
    });
    const id = await chat();
    return {
      remote,
      serverId: server.id,
      connectionId: ((await connection.json()) as SshServerDTO).connectionId,
      base,
      id,
      chat,
      dispose,
      post,
      reconnect: () => post(base + '/connect', { secret: remote.password }),
      select: (conversationId = id) =>
        post(`/ssh/conversations/${conversationId}/servers/${server.id}`, { selected: true }),
      send: (text: string, conversationId = id) =>
        post(`/assistant/conversations/${conversationId}/messages`, {
          text,
          context: { page: AssistantPage.Home, params: {} },
        }),
    };
  } catch (error) {
    await dispose();
    throw error;
  }
}
