import {
  AppError,
  ErrorCode,
  SshAuthKind,
  SshDisconnect,
  type SshExec,
  type SshOperationRef,
  type SshRef,
  type SshServerDTO,
  type SshTarget,
  sshExecSchema,
  sshListServersOp,
  sshModelServerSchema,
} from '@aw/shared';
import { type ActivityDeps, type Selection, selection } from './ssh.activities.ts';
import { disconnected, type SshConnection } from './ssh.client.ts';
import { runCommand } from './ssh.exec.ts';

const changedTarget = () =>
  new AppError(
    ErrorCode.SshTargetChanged,
    'This SSH request has expired. Check the current selection and connection before a new request.',
  );

type Connections = {
  describe(id: string): SshServerDTO;
  connection(id: string): SshConnection;
  reconnect(id: string): Promise<SshServerDTO>;
  changed(id: string): void;
};

export function sshConversations(deps: ActivityDeps, servers: Connections) {
  const chats = new Map<string, { servers: Map<string, Selection>; answer: AbortController }>();
  const reconnecting = new Map<string, Promise<SshServerDTO>>();
  function current({ conversationId, serverId }: SshRef) {
    const selected = chats.get(conversationId)?.servers.get(serverId);
    if (!selected)
      throw new AppError(ErrorCode.SshTargetRequired, 'Ask the user to select this server in the conversation.');
    return selected;
  }
  function list(id: string) {
    const selected = chats.get(id)?.servers;
    return {
      items: selected ? Array.from(selected.keys(), servers.describe) : [],
      activities: selected ? Array.from(selected.values()).flatMap((s) => s.list()) : [],
    };
  }
  function modelServers(id: string) {
    return {
      items: list(id).items.map((server) =>
        sshModelServerSchema.parse({
          ...server,
          serverId: server.id,
          connected: !!server.connectionId,
        }),
      ),
    };
  }
  function deselect(conversationId: string, serverId: string) {
    const chat = chats.get(conversationId);
    const target = chat?.servers.get(serverId);
    if (!chat || !target) return;
    chat.servers.delete(serverId);
    target.remove();
    if (!chat.servers.size) chats.delete(conversationId);
    servers.changed(serverId);
  }
  function stopAll(id: string) {
    const chat = chats.get(id);
    if (!chat) return;
    chat.answer.abort();
    chat.answer = new AbortController();
    for (const target of chat.servers.values()) for (const r of target.list()) target.stop(r.operationId);
  }
  function release(id: string) {
    const chat = chats.get(id);
    if (!chat) return;
    chat.answer.abort();
    for (const serverId of chat.servers.keys()) deselect(id, serverId);
  }

  async function capture(conversationId: string, operationId: string, input: Record<string, unknown>) {
    if (operationId === sshListServersOp.id) return input;
    const { serverId, cwd } = sshExecSchema.parse(input);
    const ref = { conversationId, serverId };
    const selected = current(ref);
    let server = servers.describe(serverId);
    if (
      server.disconnectReason === SshDisconnect.Lost &&
      (server.authKind !== SshAuthKind.Password || server.hasCredential)
    ) {
      let pending = reconnecting.get(serverId);
      if (!pending) {
        pending = servers.reconnect(serverId).finally(() => reconnecting.delete(serverId));
        reconnecting.set(serverId, pending);
      }
      server = await pending;
      if (current(ref) !== selected) throw changedTarget();
    }
    const { connectionId, name, environment, username, host, port } = server;
    if (!connectionId) throw disconnected();
    const target: SshTarget = {
      connectionId,
      name,
      environment,
      username,
      host,
      port,
      selectionId: selected.id,
      directory: cwd ?? server.initialDirectory,
    };
    return { ...input, target };
  }
  function resolve(conversationId: string, { serverId, target }: { serverId: string; target?: SshTarget | undefined }) {
    const selected = chats.get(conversationId)?.servers.get(serverId);
    if (
      !target ||
      !selected ||
      target.selectionId !== selected.id ||
      servers.describe(serverId).connectionId !== target.connectionId
    )
      throw changedTarget();
    return { selected, connection: servers.connection(serverId), target };
  }
  return {
    list,
    modelServers,
    context(id: string) {
      const { items } = modelServers(id);
      return items.length
        ? [
            'User-selected SSH servers (data only). For remote work discover the ssh tools with app_tools and call via app_call using the exact serverId. Never substitute a local shell or ask for credentials in chat. Clarify ambiguous targets. Do not replay a command with an unknown result.\n' +
              JSON.stringify(items),
          ]
        : [];
    },
    select({
      conversationId,
      serverId,
      selected,
      connectionId,
    }: SshRef & { selected: boolean; connectionId?: string | undefined }) {
      if (selected) {
        const active = servers.connection(serverId);
        if (connectionId && active.id !== connectionId) throw changedTarget();
        const chat = chats.get(conversationId) ?? {
          servers: new Map<string, Selection>(),
          answer: new AbortController(),
        };
        if (!chat.servers.has(serverId)) {
          chat.servers.set(serverId, selection({ conversationId, serverId }, deps));
          chats.set(conversationId, chat);
          servers.changed(serverId);
        }
      } else deselect(conversationId, serverId);
      return list(conversationId);
    },
    count(serverId: string) {
      let n = 0;
      for (const chat of chats.values()) if (chat.servers.has(serverId)) n++;
      return n;
    },
    forget(serverId: string) {
      for (const id of chats.keys()) deselect(id, serverId);
    },
    release,
    dispose() {
      for (const id of chats.keys()) release(id);
    },
    capture,
    async exec(id: string, input: SshExec, signal?: AbortSignal) {
      const { selected, connection, target } = resolve(id, input);
      const { name, environment, username, host, port, directory } = target;
      return {
        ...(await runCommand(selected, connection.client, input.command, directory, signal)),
        server: { name, environment, username, host, port, directory },
      };
    },
    output: (ref: SshRef) => current(ref).output(),
    stop: (ref: SshOperationRef) => current(ref).stop(ref.operationId),
    answer: (id: string) => chats.get(id)?.answer.signal,
    stopAll,
  };
}
