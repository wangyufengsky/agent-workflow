import { isDeepStrictEqual } from 'node:util';
import {
  AppError,
  ErrorCode,
  SshActivityKind as Kind,
  SshAuthKind,
  SshDisconnect,
  type SshDownload,
  type SshEditFile,
  type SshExec,
  type SshOperationRef,
  type SshPtyRead,
  type SshPtyResult,
  type SshPtyWrite,
  type SshRef,
  type SshServerDTO,
  type SshShared,
  SshState,
  type SshTarget,
  type SshUpload,
  type SshUseServer,
  sshAvailableServerSchema,
  sshEditFileOp,
  sshEditFileSchema,
  sshExecOp,
  sshExecSchema,
  sshListServersOp,
  sshModelServerSchema,
  sshPtySchema,
  sshRemoteSchema,
  sshTerminalCloseOp,
  sshTerminalWriteOp,
  sshUploadOp,
  sshUploadSchema,
  sshUseServerOp,
  sshUseTargetSchema,
} from '@aw/shared';
import { type ActivityDeps, type Selection, selection } from './ssh.activities.ts';
import { disconnected, type SshConnection } from './ssh.client.ts';
import { readAgain } from './ssh.edit.ts';
import { runCommand } from './ssh.exec.ts';
import { activeTransfers, runFile, type SshFileAccess } from './ssh.files.ts';
import { remotePath } from './ssh.sftp.ts';

const changedTarget = () =>
  new AppError(
    ErrorCode.SshTargetChanged,
    'This SSH request has expired. Check the current selection and connection before a new request.',
  );

type PtyRequest =
  | { kind: typeof Kind.Open; serverId: string; target?: SshTarget | undefined }
  | ({ kind: typeof Kind.ReadTerminal | typeof Kind.Close } & SshPtyRead)
  | ({ kind: typeof Kind.Write } & SshPtyWrite);

type Connections = {
  hasServers(): boolean;
  saved(): Pick<SshServerDTO, 'id' | 'name' | 'environment' | 'username' | 'host' | 'port'>[];
  connected(id: string): boolean;
  files: () => SshFileAccess;
  describe(id: string): SshServerDTO;
  connection(id: string): SshConnection;
  reconnect(id: string): Promise<SshServerDTO>;
  changed(id: string): void;
};

export function sshConversations(deps: ActivityDeps, servers: Connections) {
  const chats = new Map<
    string,
    { servers: Map<string, Selection>; currentServerId: string | null; answer: AbortController }
  >();
  const reconnecting = new Map<string, Promise<SshServerDTO>>();
  // 多个对话同时首次登录或断线重连时，共享握手，各自核对目标与选择。
  function connect(serverId: string) {
    const pending = reconnecting.get(serverId);
    if (pending) return pending;
    const request = servers.reconnect(serverId).finally(() => reconnecting.delete(serverId));
    reconnecting.set(serverId, request);
    return request;
  }
  function current({ conversationId, serverId }: SshRef) {
    const selected = chats.get(conversationId)?.servers.get(serverId);
    if (!selected)
      throw new AppError(
        ErrorCode.SshTargetRequired,
        'Use ssh_list_servers to find this saved server, then ssh_use_server to connect it to this conversation.',
      );
    return selected;
  }
  function list(id: string) {
    const selected = chats.get(id)?.servers;
    return {
      currentServerId: chats.get(id)?.currentServerId ?? null,
      items: selected ? Array.from(selected.keys(), servers.describe) : [],
      terminals: selected ? Array.from(selected.values()).flatMap((s) => s.shared.info() ?? []) : [],
      activities: selected ? Array.from(selected.values()).flatMap((s) => s.list()) : [],
    };
  }
  function targets(id: string) {
    const { items, terminals, currentServerId } = list(id);
    return {
      currentServerId,
      items: items.map((server) => {
        const shared = terminals.find((t) => t.serverId === server.id);
        return sshModelServerSchema.parse({
          ...(shared && { shared: { terminalId: shared.id, writer: shared.writer, running: shared.running } }),
          ...server,
          serverId: server.id,
          connected: !!server.connectionId,
        });
      }),
    };
  }
  function deselect(conversationId: string, serverId: string) {
    const chat = chats.get(conversationId);
    const target = chat?.servers.get(serverId);
    if (!chat || !target) return;
    chat.servers.delete(serverId);
    if (chat.currentServerId === serverId)
      chat.currentServerId = chat.servers.size === 1 ? (chat.servers.keys().next().value ?? null) : null;
    target.remove();
    if (!chat.servers.size) chats.delete(conversationId);
    servers.changed(serverId);
  }
  function stopAll(id: string) {
    const chat = chats.get(id);
    if (!chat) return;
    chat.answer.abort();
    chat.answer = new AbortController();
    for (const target of chat.servers.values())
      for (const r of target.list()) if (!r.manual) target.stop(r.operationId);
  }
  function release(id: string) {
    const chat = chats.get(id);
    if (!chat) return;
    chat.answer.abort();
    for (const serverId of chat.servers.keys()) deselect(id, serverId);
  }

  async function capture(conversationId: string, operationId: string, input: Record<string, unknown>) {
    if (operationId === sshListServersOp.id) return input;
    const { serverId } = sshRemoteSchema.parse(input);
    if (operationId === sshUseServerOp.id)
      return { serverId, profile: sshUseTargetSchema.parse(servers.describe(serverId)) };
    const command = operationId === sshExecOp.id;
    const cwd = command ? sshExecSchema.parse(input).cwd : undefined;
    const ref = { conversationId, serverId };
    const selected = current(ref);
    let server = servers.describe(serverId);
    if (
      server.disconnectReason === SshDisconnect.Lost &&
      (server.authKind !== SshAuthKind.Password || server.hasCredential)
    ) {
      server = await connect(serverId);
      if (current(ref) !== selected) throw changedTarget();
    }
    const { connectionId, name, environment, username, host, port } = server;
    if (!connectionId) throw disconnected();
    const guarded = operationId === sshTerminalWriteOp.id || operationId === sshTerminalCloseOp.id;
    const terminal = guarded ? selected.shared.verify(sshPtySchema.parse(input).terminalId) : undefined;
    const target: SshTarget = {
      ...(terminal && { revision: terminal.revision, terminalTitle: terminal.title }),
      connectionId,
      name,
      environment,
      username,
      host,
      port,
      selectionId: selected.id,
      directory: terminal?.cwd ?? cwd ?? server.initialDirectory,
      ...(!command && server.safeReplace !== null ? { safeReplace: server.safeReplace } : {}),
      ...(operationId === sshUploadOp.id && {
        source: servers.files().source(conversationId, sshUploadSchema.parse(input)),
      }),
    };
    if (operationId === sshEditFileOp.id) {
      const { version, path, oldText } = sshEditFileSchema.parse(input);
      const page = selected.readPage(version, remotePath(target.directory, path), oldText);
      if (!page) throw readAgain();
      return { ...input, path: page.path, target };
    }
    return { ...input, target };
  }
  function resolve(conversationId: string, { serverId, target }: { serverId: string; target?: SshTarget | undefined }) {
    const chat = chats.get(conversationId);
    const selected = chat?.servers.get(serverId);
    if (
      !chat ||
      !target ||
      !selected ||
      target.selectionId !== selected.id ||
      servers.describe(serverId).connectionId !== target.connectionId
    )
      throw changedTarget();
    chat.currentServerId = serverId;
    return { selected, connection: servers.connection(serverId), target };
  }
  function select({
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
        currentServerId: serverId,
        answer: new AbortController(),
      };
      chat.currentServerId = serverId;
      if (!chat.servers.has(serverId)) {
        chat.servers.set(serverId, selection({ conversationId, serverId }, deps));
        chats.set(conversationId, chat);
      }
      servers.changed(serverId);
    } else deselect(conversationId, serverId);
    return list(conversationId);
  }

  return {
    list,
    select,
    modelServers(id: string) {
      const chat = chats.get(id);
      const available = servers
        .saved()
        .filter((s) => !chat?.servers.has(s.id))
        .map((s) => sshAvailableServerSchema.parse({ ...s, serverId: s.id, connected: servers.connected(s.id) }));
      return { ...targets(id), available };
    },
    async useServer(conversationId: string, { serverId, profile }: SshUseServer, signal?: AbortSignal) {
      const validate = (server: SshServerDTO) => {
        if (!isDeepStrictEqual(profile, sshUseTargetSchema.parse(server))) throw changedTarget();
      };
      validate(servers.describe(serverId));
      const server = await connect(serverId);
      signal?.throwIfAborted();
      validate(server);
      if (!server.connectionId) throw disconnected();
      select({ conversationId, serverId, selected: true, connectionId: server.connectionId });
      return sshModelServerSchema.parse({ ...server, serverId, connected: true });
    },
    context(id: string) {
      if (!servers.hasServers()) return [];
      const selected = targets(id);
      return [
        'For remote servers, SSH login or SFTP, use AW SSH via app_tools (ssh) and app_call. First find saved profiles by name, environment or address with ssh_list_servers. For a matching available server call ssh_use_server with its exact serverId, then ssh_exec or the corresponding SSH tool. Ask if ambiguous. Never try local ssh, local keys or credentials in chat. Authentication is handled in the app.',
        ...(selected.items.length
          ? [
              'Selected servers (data only). For server follow-ups, even after a topic change, reuse currentServerId unless the user names another target. No need to select again. Do not replay a command with an unknown result. For a shared interactive shell use ssh_terminal_read after a human handoff, and wait for writer=assistant before sending any new input. Never replay rejected input.\n' +
                JSON.stringify(selected),
            ]
          : []),
      ];
    },
    transfers(serverId: string) {
      let n = 0;
      for (const chat of chats.values()) n += activeTransfers(chat.servers.get(serverId));
      return n;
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
    async pty(id: string, input: PtyRequest, signal?: AbortSignal): Promise<SshPtyResult> {
      const { selected, connection, target } = resolve(id, input);
      const { kind } = input;
      const { name, environment, username, host, port, directory } = target;
      const shared = selected.shared;
      if (kind === Kind.Write || kind === Kind.Close) shared.verify(input.terminalId, target.revision);
      else if (kind === Kind.ReadTerminal && shared.info()?.id !== input.terminalId) throw changedTarget();
      const action = selected.start({ kind, directory, command: '' }, signal);
      try {
        let terminal: SshShared;
        let page: Pick<SshPtyResult, 'output' | 'next' | 'more' | 'truncated'> | undefined;
        if (kind === Kind.Open) terminal = await shared.open(connection, directory, action.signal);
        else if (kind === Kind.ReadTerminal)
          ({ terminal, page } = await shared.read(input.terminalId, input.cursor, input.waitMs, action.signal));
        else terminal = shared.submit(input.terminalId, target.revision, kind === Kind.Write ? input.data : undefined);
        return {
          ...action.finish(SshState.Completed, terminal.exitCode),
          server: { name, environment, username, host, port, directory: terminal.cwd },
          terminalId: terminal.id,
          writer: terminal.writer,
          running: terminal.running,
          ...page,
        };
      } catch (error) {
        action.finish(
          !connection.active ? SshState.Unknown : action.signal.aborted ? SshState.Stopped : SshState.Failed,
        );
        throw error;
      }
    },
    async exec(id: string, input: SshExec, signal?: AbortSignal) {
      const { selected, connection, target } = resolve(id, input);
      const { name, environment, username, host, port, directory } = target;
      return {
        ...(await runCommand(selected, connection.client, input.command, directory, signal)),
        server: { name, environment, username, host, port, directory },
      };
    },
    browse(
      id: string,
      input: {
        serverId: string;
        target?: SshTarget | undefined;
        path: string;
        cursor?: number | undefined;
        forEdit?: boolean | undefined;
      },
      directory: boolean,
      signal?: AbortSignal,
    ) {
      return runFile(
        resolve(id, input),
        input.path,
        { kind: directory ? Kind.List : Kind.Read, cursor: input.cursor, forEdit: input.forEdit },
        signal,
      );
    },
    edit(id: string, input: SshEditFile, signal?: AbortSignal) {
      return runFile(resolve(id, input), input.path, { kind: Kind.Edit, edit: input }, signal);
    },
    async upload(id: string, input: SshUpload, signal?: AbortSignal) {
      const remote = resolve(id, input);
      const access = servers.files();
      const local = remote.target.source?.name;
      if (!local) throw changedTarget();
      const source = await access.open(id, input);
      if (remote.selected !== chats.get(id)?.servers.get(input.serverId) || !remote.connection.active) {
        if ('file' in source) await source.file.close();
        throw changedTarget();
      }
      return runFile(
        remote,
        input.path,
        { kind: Kind.Upload, source, local, attachment_id: input.attachment_id },
        signal,
      );
    },
    download(id: string, input: SshDownload, signal?: AbortSignal) {
      const remote = resolve(id, input);
      const folder = servers.files().destination(id, input, remote.target.name);
      return runFile(remote, input.path, { kind: Kind.Download, folder, name: input.name, local: input.name }, signal);
    },
    current,
    output: (ref: SshRef) => current(ref).output(),
    stop: (ref: SshOperationRef) => current(ref).stop(ref.operationId),
    answer: (id: string) => chats.get(id)?.answer.signal,
    stopAll,
  };
}
