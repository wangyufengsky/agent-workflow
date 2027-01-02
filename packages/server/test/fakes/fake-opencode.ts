import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  AppError,
  AssistantToolName,
  assistantTodoSchema,
  ErrorCode,
  ExternalMcpStatus,
  MCP_APP_CALL,
  MCP_ASSISTANT_SERVER_NAME,
  MCP_ASSISTANT_TOOL_PREFIX,
  MCP_CALL_ARG,
  MCP_SERVER_NAME,
  MCP_SESSION_ARG,
  MCP_TOOL_PREFIX,
  type PermissionDecision,
} from '@aw/shared';
import type { Messages } from '@aw/shared/context';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { z } from 'zod';
import { systemClock } from '../../src/core/clock.ts';
import {
  type CreateSessionInput,
  OpencodeEventType as E,
  type McpServerState,
  type OpencodeClient,
  type OpencodeError,
  type OpencodeEvent,
  type OpencodeModel,
  type PromptInput,
  ToolCallStatus,
  type WorkspaceIntegrations,
} from '../../src/modules/opencode/index.ts';

/** Which of our MCP endpoints a tool call goes to: the execution MCP or the assistant MCP (D25). */
export type FakeMcpServer = 'exec' | 'assistant';
export type McpEndpoint = { url: string; token: string };

/** One thing the fake model does during its turn. */
export type FakeStep =
  | { type: 'edit'; file: string; content: string }
  | { type: 'text'; text: string }
  /** The model's reasoning, streamed like text (25 §2.1). */
  | { type: 'think'; text: string }
  /** A native tool call that only reads (`read`, `grep`, a bash command …): reported, nothing happens. */
  | { type: 'tool'; tool: string; input: Record<string, unknown>; output: string; error?: string | undefined }
  | { type: 'callTool'; server: FakeMcpServer; name: string; args: Record<string, unknown> }
  | { type: 'permission'; permission: string; patterns: string[]; input?: Record<string, unknown> | undefined }
  | { type: 'hang' }
  /** The model service fails: opencode reports a retry per message, then waits until `recoverModel()`. */
  | { type: 'retry'; messages: string[] }
  /** The model service sends nothing for opencode's chunk timeout: opencode reports the stall and resends (D217). */
  | { type: 'stall' }
  | { type: 'compacted' }
  /** The tokens (and cost) the turn reports as used when it ends, instead of 100 input, 20 output and no cost. */
  | { type: 'usage'; input: number; output: number; cost: number }
  /** `idle: false`: opencode reports the error without a following idle event. */
  | { type: 'error'; name: string; message: string; idle: boolean; endTurn?: boolean };

/** Script builder (07 §4): `script().edit('a.ts', '…').callTool('submit_result', {…})`. The turn ends idle. */
export function script() {
  const steps: FakeStep[] = [];
  const add = (step: FakeStep) => {
    steps.push(step);
    return builder;
  };
  const builder = {
    steps,
    /** Writes the file in the session directory and reports a `write` tool call. */
    edit: (file: string, content: string) => add({ type: 'edit', file, content }),
    /** Reports a native read-only tool call (the knowledge researcher's `read`, `grep` …), 18 §2.1. */
    tool: (tool: string, input: Record<string, unknown>, output = '') => add({ type: 'tool', tool, input, output }),
    /** Streams assistant text in small deltas. */
    text: (text: string) => add({ type: 'text', text }),
    /** Streams reasoning in small deltas. */
    think: (text: string) => add({ type: 'think', text }),
    /** Calls one of our MCP tools over HTTP, with the session id injected as the bridge plugin would. */
    callTool: (name: string, args: Record<string, unknown> = {}) =>
      add({ type: 'callTool', server: 'exec', name, args }),
    /** Calls an assistant MCP tool (15 §3), likewise with the session id injected. */
    callAppTool: (name: string, args: Record<string, unknown> = {}) =>
      add({ type: 'callTool', server: 'assistant', name, args }),
    /** 明确走按需路径，仍透过 MCP 服务端校验与投影。 */
    callDeferredTool: (name: string, args: Record<string, unknown> = {}) =>
      add({ type: 'callTool', server: 'assistant', name: MCP_APP_CALL, args: { name, args } }),
    /** `ask_user` (M3-08) through MCP. */
    ask: (args: { question: string; blocking: boolean; options?: string[]; default_assumption?: string }) =>
      add({ type: 'callTool', server: 'exec', name: 'ask_user', args }),
    /** Asks for a permission and waits until the backend replies. */
    requestPermission: (permission: string, patterns: string[], input?: Record<string, unknown>) =>
      add({ type: 'permission', permission, patterns, ...(input ? { input } : {}) }),
    /** The tokens the turn reports when it ends (quality and usage, 19), and its cost in dollars. */
    usage: (input: number, output: number, cost = 0) => add({ type: 'usage', input, output, cost }),
    /** Keeps working (never idle) until the session is aborted. */
    hang: () => add({ type: 'hang' }),
    /**
     * The model service cannot be reached: opencode retries the request (one `retry` status per message, `busy` before
     * each request, as 1.19.0 does) and goes on once the test calls `recoverModel()`.
     */
    retry: (...messages: string[]) => add({ type: 'retry', messages }),
    /** The reply stalls; opencode would resend the request, so the turn waits until the session is aborted. */
    stall: () => add({ type: 'stall' }),
    compacted: () => add({ type: 'compacted' }),
    /** Reports a session error. An overflow can be followed by compaction in the same turn. */
    error: (name: string, message: string, { idle = true, endTurn = true } = {}) =>
      add({ type: 'error', name, message, idle, endTurn }),
  };
  return builder;
}
export type FakeScript = ReturnType<typeof script>;

export type FakeSession = CreateSessionInput & { id: string };

/**
 * Which session a queued script is for: every given field must be contained in the session's (substring match).
 * Directories are compared with `/` separators, so `/<project>/<taskKey>` also matches Windows paths.
 */
export type ScriptMatch = { title?: string; agent?: string; directory?: string };

const slashed = (path: string) => path.replaceAll('\\', '/');

const matches = (session: FakeSession, match: ScriptMatch | undefined) =>
  match === undefined ||
  ((match.title === undefined || session.title.includes(match.title)) &&
    (match.agent === undefined || session.agent.includes(match.agent)) &&
    (match.directory === undefined || slashed(session.directory).includes(slashed(match.directory))));
export type ToolCallRecord = {
  sessionId: string;
  name: string;
  requestedName?: string;
  isError: boolean;
  result: unknown;
};

const DELTA_CHARS = 8;

/**
 * Stands in for opencode in integration and browser E2E tests (07 §4): implements OpencodeClient and plays one
 * script per prompt (first queued, first used; no script = the model ends its turn without doing anything).
 */
export function createFakeOpencode(clock = systemClock) {
  const listeners = new Set<(event: OpencodeEvent) => void>();
  const queue: Array<{ script: Pick<FakeScript, 'steps'>; match: ScriptMatch | undefined }> = [];
  /** Resolvers of `retry` steps, per session, released by recoverModel() or abort(). */
  const waitingForModel = new Map<string, Array<() => void>>();
  /** Resolvers of `hang` steps, per session, released by abort(). */
  const hanging = new Map<string, Array<() => void>>();
  const pendingPermissions = new Map<string, { sessionId: string; resolve: (reply: PermissionDecision) => void }>();
  /** Bumped by abort(): a turn stops when its session's generation changed (later prompts play normally). */
  const generation = new Map<string, number>();
  let connected = true;
  let holding = false;
  const heldSessions = new Set<() => void>();
  /** Set by failNextPrompt(): the next prompt request fails like an opencode HTTP error. */
  let failPrompt = false;
  let closed = false;
  /** Turns being played and MCP calls in flight, so tests can wait for them and close() can let them finish. */
  const turns = new Set<Promise<void>>();
  const toolRequests = new Set<Promise<unknown>>();
  let endpoints: Record<FakeMcpServer, McpEndpoint> | undefined;
  const mcpClients = new Map<FakeMcpServer, Promise<Client>>();
  let counter = 0;

  const sessions: FakeSession[] = [];
  const prompts: PromptInput[] = [];
  const toolCalls: ToolCallRecord[] = [];
  const permissionReplies: Array<{ permissionId: string; reply: PermissionDecision }> = [];
  const aborts: string[] = [];
  const models: OpencodeModel[] = [
    {
      providerId: 'opencode',
      modelId: 'fake-model',
      name: 'Fake Model',
      contextLimit: 128_000,
      inputBudget: 120_000,
      variants: ['low', 'deep'],
    },
    {
      providerId: 'opencode',
      modelId: 'fake-model-2',
      name: 'Fake Model 2',
      contextLimit: 128_000,
      inputBudget: 120_000,
      supportsImage: true,
    },
  ];
  const projectModels = new Map<string, OpencodeModel[]>();

  // The app's two servers are connected, as in opencode.
  const mcpServers: Record<string, McpServerState> = {
    [MCP_SERVER_NAME]: { status: ExternalMcpStatus.Connected },
    [MCP_ASSISTANT_SERVER_NAME]: { status: ExternalMcpStatus.Connected },
  };

  const nextId = (prefix: string) => `${prefix}_${++counter}`;
  const toolParts = new Map<string, Extract<OpencodeEvent, { type: typeof E.Tool }>>();
  const histories = new Map<string, Messages>();
  function rememberPrompt(input: PromptInput) {
    const sessionID = input.sessionId;
    const items = histories.get(sessionID) ?? [];
    const id = input.messageId ?? nextId('msg_user');
    const model = { providerID: input.model?.providerId ?? 'opencode', modelID: input.model?.modelId ?? 'fake-model' };
    items.push({
      info: { id, sessionID, role: 'user', agent: input.agent, model, time: { created: clock.now() } },
      parts: [
        { id: `prt_${id}`, type: 'text', text: input.text, sessionID, messageID: id },
        ...(input.images ?? []).map((image, index) => ({
          id: `prt_${id}_img_${index}`,
          type: 'file' as const,
          mime: image.mime,
          filename: image.filename,
          url: `data:${image.mime};base64,${image.data.toString('base64')}`,
          sessionID,
          messageID: id,
        })),
      ],
    });
    histories.set(sessionID, items);
  }
  function rememberPart(event: Extract<OpencodeEvent, { type: typeof E.Text | typeof E.Tool }>) {
    const { sessionId: sessionID, messageId: messageID, partId: id } = event;
    const items = histories.get(sessionID);
    if (!items) return;
    const user = items.at(-1)?.info;
    if (user?.role === 'user') {
      items.push({
        info: {
          id: messageID,
          role: 'assistant',
          sessionID,
          time: { created: clock.now() },
          parentID: user.id,
          agent: user.agent,
          mode: user.agent,
          ...user.model,
          path: { cwd: '.', root: '.' },
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        },
        parts: [],
      });
    }
    const parts = items.at(-1)?.parts;
    if (event.type === E.Text) parts?.push({ type: 'text', text: event.text, sessionID, messageID, id });
    else
      parts?.push({
        type: 'tool',
        id,
        messageID,
        sessionID,
        tool: event.tool,
        callID: event.callId,
        state: {
          status: 'completed',
          input: event.input,
          output: event.output ?? '',
          metadata: {},
          title: event.tool,
          time: { start: 0, end: 1 },
        },
      });
  }
  const emit = (event: OpencodeEvent) => {
    if (closed) return;
    if (event.type === E.Tool) toolParts.set(event.partId, event);
    if (
      (event.type === E.Tool && event.status === ToolCallStatus.Completed) ||
      (event.type === E.Text && event.done && event.kind === 'text')
    )
      rememberPart(event);
    for (const listener of listeners) listener(event);
  };

  function client(server: FakeMcpServer): Promise<Client> {
    if (endpoints === undefined) throw new Error('FakeOpencode.connectMcp() was not called');
    const { url, token } = endpoints[server];
    let connected = mcpClients.get(server);
    if (connected === undefined) {
      connected = (async () => {
        const c = new Client({ name: 'fake-opencode', version: '0.0.0' });
        const transport = new StreamableHTTPClientTransport(new URL(url), {
          requestInit: { headers: { Authorization: `Bearer ${token}` } },
        });
        // The SDK's own transport type does not satisfy its Transport interface under exactOptionalPropertyTypes.
        await c.connect(transport as Transport);
        return c;
      })();
      mcpClients.set(server, connected);
    }
    return connected;
  }

  const completions = new WeakMap<PromptInput, Promise<OpencodeError | undefined>>();

  async function play(
    session: FakeSession,
    steps: readonly FakeStep[],
    parentMessageId?: string,
  ): Promise<OpencodeError | undefined> {
    const sessionId = session.id;
    const turnGeneration = generation.get(sessionId) ?? 0;
    const messageId = nextId('msg_fake');
    if (parentMessageId !== undefined) emit({ type: E.Message, sessionId, messageId: parentMessageId, role: 'user' });
    // opencode 1.19.0 reports the session busy as each turn starts.
    emit({ type: E.Busy, sessionId });
    emit({
      type: E.Message,
      sessionId,
      messageId,
      role: 'assistant',
      ...(parentMessageId === undefined ? {} : { parentMessageId }),
    });
    let used = { input: 100, output: 20, cost: 0 };
    for (const step of steps) {
      if ((generation.get(sessionId) ?? 0) !== turnGeneration || closed)
        return { name: 'MessageAbortedError', data: { message: 'Aborted' } };
      const partId = nextId('prt_fake');
      const ids = { sessionId, messageId, partId };
      switch (step.type) {
        case 'edit': {
          const path = join(session.directory, step.file);
          const input = { filePath: path, content: step.content };
          emit({ type: E.Tool, ...ids, callId: partId, tool: 'write', status: ToolCallStatus.Running, input });
          await mkdir(dirname(path), { recursive: true });
          await writeFile(path, step.content);
          emit({
            type: E.Tool,
            ...ids,
            callId: partId,
            tool: 'write',
            status: ToolCallStatus.Completed,
            input,
            output: 'Wrote file successfully.',
          });
          break;
        }
        case 'tool': {
          const { tool, input, output, error } = step;
          const call = { type: E.Tool, ...ids, callId: partId, tool, input } as const;
          emit({ ...call, status: ToolCallStatus.Running });
          if (error !== undefined) {
            emit({ ...call, status: ToolCallStatus.Error, error });
            break;
          }
          if (tool === 'todowrite') todos.set(sessionId, assistantTodoSchema.array().parse(input.todos));
          emit({ ...call, status: ToolCallStatus.Completed, output });
          break;
        }
        case 'text':
        case 'think': {
          const kind = step.type === 'text' ? 'text' : 'reasoning';
          emit({ type: E.Text, ...ids, kind, text: '', done: false });
          for (let i = 0; i < step.text.length; i += DELTA_CHARS) {
            emit({ type: E.TextDelta, ...ids, delta: step.text.slice(i, i + DELTA_CHARS) });
          }
          emit({ type: E.Text, ...ids, kind, text: step.text, done: true });
          break;
        }
        case 'callTool': {
          const { server } = step;
          const tool = `${server === 'exec' ? MCP_TOOL_PREFIX : MCP_ASSISTANT_TOOL_PREFIX}${step.name}`;
          const input = {
            ...step.args,
            [MCP_SESSION_ARG]: sessionId,
            ...(step.name === AssistantToolName.DelegateWork ||
            step.name === AssistantToolName.SessionSpawn ||
            step.name === AssistantToolName.SessionSend ||
            step.name === MCP_APP_CALL
              ? { [MCP_CALL_ARG]: partId }
              : {}),
          };
          emit({ type: E.Tool, ...ids, callId: partId, tool, status: ToolCallStatus.Running, input });
          const request = client(server).then((c) => c.callTool({ name: step.name, arguments: input }));
          toolRequests.add(request);
          const result = await request.finally(() => toolRequests.delete(request));
          if (closed) return;
          const content = result.content as Array<{ type: string; text: string }>;
          const text = content.map((c) => c.text).join('');
          const isError = result.isError === true;
          // 只记录按需请求的短名，保留真实协议名和错误。业务是否被接受要看 MCP 回执和应用历史。
          const requestedName =
            server === 'assistant' && step.name === MCP_APP_CALL && typeof step.args.name === 'string'
              ? step.args.name
              : undefined;
          toolCalls.push({
            sessionId,
            name: step.name,
            ...(requestedName !== undefined && { requestedName }),
            isError,
            result: JSON.parse(text),
          });
          emit({
            type: E.Tool,
            ...ids,
            callId: partId,
            tool,
            status: isError ? ToolCallStatus.Error : ToolCallStatus.Completed,
            input,
            ...(isError ? { error: text } : { output: text }),
          });
          break;
        }
        case 'permission': {
          const permissionId = nextId('fake_per');
          const replied = new Promise<PermissionDecision>((resolve) =>
            pendingPermissions.set(permissionId, { sessionId, resolve }),
          );
          const { permission, patterns, input } = step;
          if (input)
            emit({ type: E.Tool, ...ids, callId: partId, tool: permission, input, status: ToolCallStatus.Running });
          emit({
            type: E.PermissionAsked,
            sessionId,
            directory: session.directory,
            permissionId,
            ...(input ? { callId: partId } : {}),
            messageId,
            permission,
            patterns,
          });
          await replied;
          if (input)
            emit({
              type: E.Tool,
              ...ids,
              callId: partId,
              tool: permission,
              input,
              status: ToolCallStatus.Completed,
              output: '',
            });
          break;
        }
        case 'usage':
          used = step;
          break;
        case 'hang':
          await new Promise<void>((resolve) => hanging.set(sessionId, [...(hanging.get(sessionId) ?? []), resolve]));
          break;
        case 'stall':
          emit({ type: E.Stalled, sessionId });
          await new Promise<void>((resolve) => hanging.set(sessionId, [...(hanging.get(sessionId) ?? []), resolve]));
          // Only an abort ends it. Besides abort()'s own idle, opencode may report the stopped turn's end again late.
          emit({ type: E.Idle, sessionId });
          return { name: 'MessageAbortedError', data: { message: 'Aborted' } };
        case 'retry':
          for (const message of step.messages) {
            emit({ type: E.Busy, sessionId });
            emit({ type: E.Retry, sessionId, message });
          }
          await new Promise<void>((resolve) =>
            waitingForModel.set(sessionId, [...(waitingForModel.get(sessionId) ?? []), resolve]),
          );
          if ((generation.get(sessionId) ?? 0) === turnGeneration) emit({ type: E.Busy, sessionId });
          break;
        case 'error':
          emit({ type: E.Error, sessionId, error: { name: step.name, data: { message: step.message } } });
          if (step.endTurn === false) break;
          if (step.idle) emit({ type: E.Idle, sessionId });
          return { name: step.name, data: { message: step.message } };
        case 'compacted':
          emit({ type: E.Compacted, sessionId });
          break;
      }
    }
    const reply = histories.get(sessionId)?.at(-1)?.info;
    if (reply?.role === 'assistant' && reply.id === messageId) {
      reply.time.completed = clock.now();
      reply.tokens.input = used.input;
      reply.tokens.output = used.output;
    }
    emit({
      type: E.StepFinished,
      sessionId,
      messageId,
      partId: nextId('step'),
      tokens: { input: used.input, output: used.output },
      cost: used.cost,
    });
    emit({ type: E.Idle, sessionId });
  }

  function sessionOf(id: string): FakeSession {
    const session = sessions.find((s) => s.id === id);
    if (session === undefined) throw new Error(`FakeOpencode has no session ${id}`);
    return session;
  }

  type Todos = Awaited<ReturnType<OpencodeClient['sessionTodos']>>;
  const todos = new Map<string, Todos>();
  const fake: OpencodeClient & {
    setTodos(id: string, items: Todos): void;
    sessions: FakeSession[];
    prompts: PromptInput[];
    toolCalls: ToolCallRecord[];
    permissionReplies: typeof permissionReplies;
    /** Session ids the backend aborted, in order. */
    aborts: string[];
    /** The global configuration's models. */
    models: OpencodeModel[];
    /** What a directory's own opencode configuration adds, by directory. */
    projectModels: Map<string, OpencodeModel[]>;
    /** What `mcpStatus` reports, by server name; a test adds the user's own servers. */
    mcpServers: Record<string, McpServerState>;
    integrations: WorkspaceIntegrations;
    /** Where `callTool` reaches the backend's execution MCP and `callAppTool` its assistant MCP. */
    connectMcp(endpoints: Record<FakeMcpServer, McpEndpoint>): void;
    /**
     * Queues a script for a later prompt: the first queued script whose `match` fits the prompted session plays
     * (no match = any session).
     */
    enqueue(s: Pick<FakeScript, 'steps'>, match?: ScriptMatch): void;
    /** Resolves once every turn started so far has played out (a turn waiting for a permission never does). */
    settled(): Promise<void>;
    /** The runtime disappears: `runtime_lost`, and requests fail until `reconnect()`. */
    crash(): void;
    /** `createSession` requests wait until the runtime goes away (`shutdown`), then fail as opencode's would. */
    holdSessions(): void;
    /** The next `prompt` request fails with OPENCODE_REQUEST_FAILED while the runtime stays connected. */
    failNextPrompt(): void;
    /** The model service is back: turns waiting in a `retry` step send their request again and go on. */
    recoverModel(): void;
    /** 重放真实捕获的事件，验证迟到报告和重复投递。 */
    replay(events: readonly OpencodeEvent[]): void;
    reconnect(): void;
    close(): Promise<void>;
  } = {
    sessions,
    prompts,
    toolCalls,
    permissionReplies,
    aborts,
    models,
    projectModels,
    connectMcp(next) {
      endpoints = next;
      // A restarted backend listens elsewhere: reconnect on the next call.
      mcpClients.clear();
      closed = false;
    },
    enqueue(s, match) {
      queue.push({ script: s, match });
    },
    async settled() {
      // 请求完成回调还可能继续投递 outbox；事件循环推进到这些回调完成后再检查新增轮次。
      do {
        await Promise.all(turns);
        await new Promise<void>((resolve) => setImmediate(resolve));
      } while (turns.size > 0);
    },
    recoverModel() {
      for (const release of [...waitingForModel.values()].flat()) release();
      waitingForModel.clear();
    },
    failNextPrompt() {
      failPrompt = true;
    },
    replay(events) {
      for (const event of events) emit(event);
    },
    crash() {
      connected = false;
      emit({ type: E.RuntimeLost });
    },
    holdSessions() {
      holding = true;
    },
    /**
     * The backend stops opencode on its way out (app quit): `runtime_lost`, then requests still in flight fail. The
     * backend handles those failures before it closes, as it does with the real process tree being ended.
     */
    async shutdown() {
      connected = false;
      emit({ type: E.RuntimeLost });
      holding = false;
      const held = [...heldSessions];
      heldSessions.clear();
      for (const release of held) release();
      await new Promise((resolve) => setImmediate(resolve));
    },
    reconnect() {
      connected = true;
    },
    /** Stops emitting events and lets MCP calls in flight finish before the backend goes away. */
    async close() {
      closed = true;
      // A backend started later (simulated restart) subscribes anew.
      listeners.clear();
      await Promise.allSettled(toolRequests);
      for (const c of mcpClients.values()) await (await c).close();
      mcpClients.clear();
    },
    isConnected: () => connected,
    async agentRules() {
      return [];
    },
    async sessionPolicy(input) {
      return { applied: await fake.sessionRules(input), metadata: {} };
    },
    async sessionRules({ sessionId }) {
      return sessionOf(sessionId).permission ?? [];
    },
    async setPermissions({ sessionId, permission, sync }) {
      if (sync && permission.length === 0) return;
      sessionOf(sessionId).permission = permission;
    },
    setTodos(id, items) {
      todos.set(id, items);
    },
    async sessionTodos({ sessionId }) {
      return todos.get(sessionId) ?? [];
    },
    async forkSession({ sessionId, directory }) {
      return fake.createSession({ ...sessionOf(sessionId), directory });
    },
    async createTerminal({ onExit }) {
      return {
        async currentDirectory() {
          return undefined;
        },
        write(data) {
          // Ctrl+D on an empty shell exits the process but keeps its tab until the user closes it.
          if (data === '\x04') onExit(0);
        },
        async update() {},
        async close() {
          onExit(null);
        },
      };
    },
    async createSession(input) {
      if (holding) await new Promise<void>((resolve) => heldSessions.add(resolve));
      if (!connected) throw new Error('FakeOpencode is not connected');
      const session = { ...input, id: nextId('fake_ses') };
      sessions.push(session);
      return session.id;
    },
    async prompt(input) {
      if (!connected) throw new Error('FakeOpencode is not connected');
      if (failPrompt) {
        failPrompt = false;
        throw new AppError(ErrorCode.OpencodeRequestFailed, 'opencode session.promptAsync failed', {
          responseReceived: true,
        });
      }
      const session = sessionOf(input.sessionId);
      prompts.push(input);
      rememberPrompt(input);
      const index = queue.findIndex((q) => matches(session, q.match));
      const steps = index === -1 ? [] : (queue.splice(index, 1)[0]?.script.steps ?? []);
      // Like prompt_async: return at once, the turn plays out as events.
      const completion = new Promise<void>((resolve) => setImmediate(resolve)).then(() =>
        play(session, steps, input.messageId),
      );
      completions.set(input, completion);
      const turn = completion.then(() => undefined);
      turns.add(turn);
      void turn.finally(() => turns.delete(turn));
    },
    async runCommand() {},
    promptAssistant(input) {
      const accepted = Promise.withResolvers<void>();
      const started = Promise.withResolvers<void>();
      let running = false;
      const lost = Promise.withResolvers<never>();
      const unsubscribe = fake.subscribe((event) => {
        if (event.type === E.RuntimeLost) lost.reject(new Error('opencode runtime lost'));
        if (event.type === E.Message && event.sessionId === input.sessionId && event.messageId === input.messageId)
          accepted.resolve();
        if (
          event.type === E.Message &&
          event.sessionId === input.sessionId &&
          event.parentMessageId === input.messageId
        ) {
          running = true;
          started.resolve();
        }
      });
      const completed = Promise.race([fake.prompt(input).then(() => completions.get(input)), lost.promise])
        .then(
          (error) => {
            accepted.resolve();
            return { error };
          },
          (error: unknown) => {
            accepted.reject(error);
            throw error;
          },
        )
        .finally(unsubscribe);
      return { accepted: accepted.promise, started: started.promise, isRunning: async () => running, completed };
    },
    async summarize() {
      throw new Error('This test did not configure native compaction');
    },
    async promptDocument({ sessionId, signal }) {
      signal?.throwIfAborted();
      const session = sessionOf(sessionId);
      const index = queue.findIndex((q) => q.match !== undefined && matches(session, q.match));
      const steps = index < 0 ? undefined : queue.splice(index, 1)[0]?.script.steps;
      if (!steps?.length || !steps.every((step) => step.type === 'text'))
        throw new Error('This test did not configure a document processor response');
      return steps.map((step) => step.text).join('');
    },
    async promptImage() {
      throw new Error('This test did not configure an image reader response');
    },
    async defaultToolModel(directory) {
      const first = (await fake.listModels(directory)).available[0];
      return first && first.providerId + '/' + first.modelId;
    },
    async nativeCommands(): ReturnType<OpencodeClient['nativeCommands']> {
      return [];
    },
    async nativeSkills() {
      return [];
    },
    async nativeToolIds(): Promise<string[]> {
      return [];
    },
    async nativeTools(): ReturnType<OpencodeClient['nativeTools']> {
      return [];
    },
    async nativeToolSizes() {
      return [];
    },
    async sessionMessages({ sessionId }) {
      return histories.get(sessionId) ?? [];
    },
    async readToolOutput({ sessionId, directory, messageId, partId }) {
      const part = toolParts.get(partId);
      if (
        sessionOf(sessionId).directory === directory &&
        part?.sessionId === sessionId &&
        part.messageId === messageId &&
        part.status === ToolCallStatus.Completed
      )
        return part.output;
      return undefined;
    },
    async deleteSession({ sessionId }) {
      const index = sessions.findIndex((s) => s.id === sessionId);
      if (index >= 0) {
        sessions.splice(index, 1);
        emit({ type: E.Deleted, sessionId });
      }
    },
    async abort({ sessionId }) {
      aborts.push(sessionId);
      // An HTTP request to opencode: events already on their way arrive first, like the usage of the step that just
      // called a tool (opencode 1.19.0 sends step-finish right after the tool result, test/fixtures).
      await Promise.resolve();
      generation.set(sessionId, (generation.get(sessionId) ?? 0) + 1);
      for (const release of [...(hanging.get(sessionId) ?? []), ...(waitingForModel.get(sessionId) ?? [])]) release();
      hanging.delete(sessionId);
      waitingForModel.delete(sessionId);
      for (const [id, pending] of pendingPermissions) {
        if (pending.sessionId !== sessionId) continue;
        pendingPermissions.delete(id);
        pending.resolve('reject');
      }
      emit({ type: E.Error, sessionId, error: { name: 'MessageAbortedError', data: { message: 'Aborted' } } });
      emit({ type: E.Idle, sessionId });
    },
    async replyPermission({ permissionId, reply }) {
      const resolve = pendingPermissions.get(permissionId);
      if (resolve === undefined) throw new Error(`FakeOpencode has no pending permission ${permissionId}`);
      permissionReplies.push({ permissionId, reply });
      pendingPermissions.delete(permissionId);
      emit({ type: E.PermissionReplied, sessionId: resolve.sessionId, permissionId, reply });
      resolve.resolve(reply);
    },
    async listModels(directory) {
      return { available: [...models, ...(directory === undefined ? [] : (projectModels.get(directory) ?? []))] };
    },
    async prepareDelegationModel({ model }) {
      return model;
    },
    mcpServers,
    integrations: { mcp: {}, globalNames: [], lsp: undefined, languages: [] },
    async workspaceIntegrations(directory) {
      const file = join(directory, 'opencode.json');
      if (!existsSync(file)) return fake.integrations;
      // 浏览器验收的临时项目也可配置真实 stdio 语言服务，仅解析受信任目录的诊断配置。
      const config = z
        .object({
          lsp: z
            .record(z.string(), z.object({ command: z.array(z.string()), extensions: z.array(z.string()) }))
            .optional(),
        })
        .parse(JSON.parse(await readFile(file, 'utf8')));
      return { ...fake.integrations, lsp: config.lsp };
    },
    async setMcpConnection(_directory, name, connect) {
      mcpServers[name] = { status: connect ? ExternalMcpStatus.Connected : ExternalMcpStatus.Disabled };
    },
    async mcpStatus() {
      if (!connected) throw new AppError(ErrorCode.OpencodeNotReady, 'FakeOpencode is not connected');
      return mcpServers;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return fake;
}
export type FakeOpencode = ReturnType<typeof createFakeOpencode>;
