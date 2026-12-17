import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  AppError,
  ErrorCode,
  type ExternalMcpStatus,
  type ModelEffort,
  OPENCODE_AGENT_NAME,
  OPENCODE_APPROVER_AGENT,
  OPENCODE_DATABASE_INVESTIGATOR_AGENT,
  OPENCODE_DOCUMENT_AGENT,
  OPENCODE_IMAGE_AGENT,
  type PermissionDecision,
  type PermissionRule,
} from '@aw/shared';
import { modelInputBudget } from '@aw/shared/context';
import type { Config, LspStatus } from '@opencode-ai/sdk/v2';
import { z } from 'zod';
import type { Logger } from '../../core/logger.ts';
import { designNativeRestrictions } from './opencode.config.ts';
import {
  describeOpencodeError,
  type OpencodeError,
  type OpencodeEvent,
  OpencodeEventType,
  parseGlobalEvent,
} from './opencode.events.ts';
import { terminalClient } from './opencode.pty.ts';
import type { OpencodeRuntime } from './opencode.runtime.ts';

/** Error responses are thrown (and translated by `request`) instead of returned. */
const THROW = { throwOnError: true } as const;
const requestOptions = (signal?: AbortSignal) => (signal === undefined ? THROW : { ...THROW, signal });

const responseCauseSchema = z.object({ status: z.number() });
const permissionNotFoundCauseSchema = z.object({
  status: z.literal(404),
  body: z.object({ _tag: z.literal('PermissionNotFoundError'), requestID: z.string(), message: z.string() }),
});

const sessionNotFoundCauseSchema = z.object({
  status: z.literal(404),
  body: z.object({ name: z.literal('NotFoundError'), data: z.object({ message: z.string() }) }),
});

export type AssistantPrompt = {
  accepted: Promise<void>;
  /** 本轮 assistant.parentID marker；原生 Runner 此时已经注册。 */
  started: Promise<void>;
  /** SSE 丢失时查原生状态；独占会话的 busy/retry 才能证明已启动。 */
  isRunning(): Promise<boolean>;
  completed: Promise<{
    error: OpencodeError | undefined;
    visibleText?: string;
    steps?: Array<{
      messageId: string;
      parentMessageId: string;
      partId: string;
      cost?: number;
      tokens: { input: number; output: number };
    }>;
  }>;
};

export type ModelRef = { providerId: string; modelId: string };
type SessionRequest = { sessionId: string; directory: string; signal?: AbortSignal };

type ImagePromptInput = {
  efforts?: readonly ModelEffort[];
  sessionId: string;
  directory: string;
  model: ModelRef;
  question: string;
  image: { mime: string; data: Buffer };
  signal: AbortSignal;
};
export type CreateSessionInput = {
  directory: string;
  title: string;
  agent: string;
  permission: PermissionRule[];
  signal?: AbortSignal;
};
export type PromptInput = {
  efforts?: readonly ModelEffort[];
  sessionId: string;
  directory: string;
  agent: string;
  /** 用原生消息 id 关联本轮事件。 */
  messageId?: string;
  model?: ModelRef;
  /** Appended to the agent prompt for this message (role prompt, 12 §2). */
  system?: string;
  command?: string;
  /** 用户原话在混合消息中的 UTF-16 半开区间。附件、引用和自动更新只作材料。 */
  userRange?: { start: number; end: number };
  text: string;
};

/**
 * The only way other modules talk to opencode (06 §2.3); `FakeOpencode` implements it for tests.
 * Only what the app uses is wrapped (M2-04).
 */
// 凭据和启动参数仅供服务端读取目录与运行显式诊断，不进入工作台 DTO。
export type WorkspaceIntegrations = {
  mcp: NonNullable<Config['mcp']>;
  globalNames: string[];
  lsp: Config['lsp'];
  languages: LspStatus[];
};
export type OpencodeClient = {
  workspaceIntegrations(directory: string): Promise<WorkspaceIntegrations>;
  setMcpConnection(directory: string, name: string, connect: boolean): Promise<void>;
  /** Whether requests can be served now (the hosted runtime is ready). */
  isConnected(): boolean;
  /** Returns the new session id. */
  createSession(input: CreateSessionInput): Promise<string>;
  forkSession(input: SessionRequest & { messageId?: string }): Promise<string>;
  sessionTodos(input: SessionRequest): Promise<Array<{ content: string; status: string; priority: string }>>;
  createTerminal: ReturnType<typeof terminalClient>;
  sessionMessage(
    input: SessionRequest & { messageId: string },
  ): Promise<import('@aw/shared/context').Messages[number] | undefined>;
  readToolOutput(
    input: SessionRequest & {
      messageId: string;
      partId: string;
      allowSource?: (tool: string, input: unknown) => boolean;
    },
  ): Promise<string | undefined>;
  nativeToolBytes(directory: string, model: ModelRef): Promise<number>;
  sessionMessages(input: SessionRequest & { limit?: number }): Promise<import('@aw/shared/context').Messages>;
  summarizeSession(input: SessionRequest & { model: ModelRef }): Promise<void>;
  agentRules(directory: string, agent: string, signal?: AbortSignal): Promise<PermissionRule[] | undefined>;
  sessionRules(input: SessionRequest): Promise<PermissionRule[]>;
  setPermissions(input: SessionRequest & { permission: PermissionRule[] }): Promise<void>;
  /** Sends a message and returns at once (`prompt_async`); progress arrives as events. */
  prompt(input: PromptInput): Promise<void>;
  runCommand(
    input: SessionRequest & Pick<PromptInput, 'agent' | 'model' | 'text' | 'messageId' | 'efforts'>,
  ): Promise<void>;
  /** 助手按请求关联完成；接受与结束分开，消息不必等模型整轮结束才清空草稿。 */
  promptAssistant(input: PromptInput & { messageId: string }): AssistantPrompt;
  promptDocument(
    input: SessionRequest &
      Pick<PromptInput, 'system' | 'model' | 'text' | 'efforts'> & {
        agent?: string;
        onUsage?(
          tokens: { input: number; output: number; cache?: { read: number; write: number } },
          cost: number,
          finish?: string,
        ): void;
      },
  ): Promise<string>;
  promptImage(input: ImagePromptInput): Promise<string>;
  abort(input: SessionRequest): Promise<void>;
  /** Already missing sessions count as deleted, so interrupted cleanup can be retried. */
  deleteSession(input: SessionRequest): Promise<void>;
  replyPermission(input: { permissionId: string; directory: string; reply: PermissionDecision }): Promise<void>;
  /**
   * Models of the providers the user has connected, and the configured default `provider/model`, as opencode sees
   * them from `directory`: a project's own opencode configuration adds its providers there (D162). Without one, the
   * global configuration only.
   */
  listModels(directory?: string, signal?: AbortSignal): Promise<{ available: OpencodeModel[]; defaultModel?: string }>;
  /** 在独立目录恢复父会话实际使用的模型，复制的配置仅包含模型提供商。 */
  prepareDelegationModel(input: {
    signal?: AbortSignal;
    privateSession?: boolean;
    requireGlobalProvider?: boolean;
    sourceDirectory: string;
    sourceSessionId: string | null;
    targetDirectory: string;
    model: string | null;
  }): Promise<string | null>;
  /** Every MCP server of the configuration `directory` sees, by name: the app's own and the user's (28 §4). */
  mcpStatus(directory: string): Promise<Record<string, McpServerState>>;
  subscribe(listener: (event: OpencodeEvent) => void): () => void;
  /**
   * The backend shuts down (app quit): opencode goes with it. Its sessions are lost like in a crash (`runtime_lost`,
   * attempts interrupted, not failed) before the process tree is ended (09 §4, D73).
   */
  shutdown(): Promise<void>;
};

/** A model opencode offers; `contextLimit` is null when its provider declares none (opencode reports 0). */
export type OpencodeModel = {
  providerId: string;
  modelId: string;
  name: string;
  contextLimit: number | null;
  inputBudget?: number;
  supportsImage?: boolean;
  variants?: string[];
};

/** `provider/model` → parts; the model id itself may contain `/`. */
/** opencode's report of one MCP server; `error` only when it failed or needs a client registration. */
export type McpServerState = { status: ExternalMcpStatus; error?: string };

export function parseModelRef(value: string): ModelRef {
  const slash = value.indexOf('/');
  if (slash <= 0 || slash === value.length - 1) {
    throw new AppError(ErrorCode.ValidationFailed, `Model must be provider/model, got ${value}`);
  }
  return { providerId: value.slice(0, slash), modelId: value.slice(slash + 1) };
}

/** OpencodeClient over the SDK of the hosted runtime. */
export function createRuntimeClient(
  runtime: OpencodeRuntime,
  log: Logger,
  protection?: { enabled(): boolean; ready(directory: string): boolean },
): OpencodeClient {
  const listeners = new Set<(event: OpencodeEvent) => void>();
  /**
   * Each subscriber handles each event on its own (D70): a defect in handling one event is logged with its stack and
   * the event, and the other subscribers and the following events go on. Thrown into the stream loop it would end
   * the subscription and leave every session without events.
   */
  const emit = (event: OpencodeEvent) => {
    for (const listener of listeners) {
      try {
        listener(event);
      } catch (err) {
        const sessionId = 'sessionId' in event ? event.sessionId : undefined;
        log.error({ err, event: event.type, sessionId }, 'opencode event handler failed');
      }
    }
  };

  runtime.onEvent((raw) => {
    let event: OpencodeEvent | undefined;
    try {
      event = parseGlobalEvent(raw);
    } catch (err) {
      // An event of a type we consume no longer matches opencode 1.19.0; skip it but make the mismatch visible.
      log.error({ err }, 'unexpected opencode event shape');
      return;
    }
    if (event !== undefined) emit(event);
  });
  runtime.onLost(() => emit({ type: OpencodeEventType.RuntimeLost }));

  /** SDK failures (thrown error bodies or network errors) become OPENCODE_REQUEST_FAILED. */
  async function request<T>(operation: string, call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } catch (err) {
      if (err instanceof AppError) throw err;
      const status = err instanceof Error ? responseCauseSchema.safeParse(err.cause).data?.status : undefined;
      // 请求可能已落地。只有明确拒绝输入、认证失败或会话不存在，才能排除入站。
      const rejected =
        status === 400 ||
        status === 401 ||
        status === 403 ||
        (err instanceof Error && sessionNotFoundCauseSchema.safeParse(err.cause).success);
      throw new AppError(ErrorCode.OpencodeRequestFailed, `opencode ${operation} failed`, {
        operation,
        error: err instanceof Error ? err.message : err,
        responseReceived: status !== undefined,
        ...((operation === 'session.prompt' || operation === 'session.command') &&
          !rejected && { deliveryUncertain: true }),
        ...(err instanceof Error && sessionNotFoundCauseSchema.safeParse(err.cause).success
          ? { sessionMissing: true }
          : {}),
      });
    }
  }

  async function listModels(directory?: string, signal?: AbortSignal) {
    const sdk = runtime.sdk();
    const at = directory === undefined ? {} : { directory };
    const options = requestOptions(signal);
    const [{ data: providers }, { data: config }] = await Promise.all([
      request('config.providers', () => sdk.config.providers(at, options)),
      request('config.get', () => sdk.config.get(at, options)),
    ]);
    const available = providers.providers.flatMap((p) =>
      Object.values(p.models).map((m) => {
        const inputBudget = modelInputBudget(m.limit);
        return {
          providerId: p.id,
          modelId: m.id,
          name: m.name,
          contextLimit: m.limit.context > 0 ? m.limit.context : null,
          ...(inputBudget !== null && { inputBudget }),
          supportsImage: m.capabilities.input.image,
          variants: Object.keys(m.variants ?? {}),
        };
      }),
    );
    return config.model === undefined ? { available } : { available, defaultModel: config.model };
  }

  /** 目录可以覆盖全局模型配置；只向当前模型发送仍在其目录中声明的档位。 */
  async function selection(
    directory: string,
    model: ModelRef | undefined,
    efforts: readonly ModelEffort[] = [],
    signal?: AbortSignal,
  ): Promise<{ model?: { providerID: string; modelID: string }; variant?: string }> {
    // 所有同步/异步发送、斜杠指令、图像和无工具的内部处理器都经过 selection。
    // 新进程首次访问已持久化会话时，config.get 初始化该目录的插件。
    if (protection && !protection.ready(directory)) {
      const { data } = await request('config.get', () =>
        runtime.sdk().config.get({ directory }, requestOptions(signal)),
      );
      // 私有工作目录可能独立关闭原生能力。主界面开关不能代替实际配置。
      const detached = data.compaction?.auto === false && data.compaction?.prune === false;
      if ((detached || protection.enabled()) && !protection.ready(directory))
        throw new AppError(
          ErrorCode.AttemptContextBudget,
          'AW request protection unavailable. Restart the supported OpenCode runtime before retrying.',
        );
    }
    const base = model ? { model: { providerID: model.providerId, modelID: model.modelId } } : {};
    const explicit = model && model.providerId + '/' + model.modelId;
    if (!efforts.length || (explicit && !efforts.find((e) => e.model === explicit)?.variant)) return base;
    const catalog = await listModels(directory, signal);
    const key = explicit ?? catalog.defaultModel;
    const variant = efforts.find((e) => e.model === key)?.variant;
    const entry = catalog.available.find((m) => m.providerId + '/' + m.modelId === key);
    if (!entry || !variant || !entry.variants.includes(variant)) return base;
    return { model: { providerID: entry.providerId, modelID: entry.modelId }, variant };
  }

  async function runCommand(
    {
      sessionId,
      directory,
      agent,
      model,
      efforts,
      text,
      messageId,
      signal,
    }: Parameters<OpencodeClient['runCommand']>[0],
    context?: string,
  ) {
    const selected = await selection(directory, model, efforts, signal);
    const separator = text.search(/\s/);
    const { data } = await request('session.command', () =>
      runtime.sdk().session.command(
        {
          sessionID: sessionId,
          directory,
          agent,
          ...(selected.model ? { model: selected.model.providerID + '/' + selected.model.modelID } : {}),
          ...(selected.variant ? { variant: selected.variant } : {}),
          command: text.slice(1, separator === -1 ? undefined : separator),
          ...(messageId === undefined ? {} : { messageID: messageId }),
          ...(context
            ? {
                parts: [
                  {
                    type: 'file' as const,
                    mime: 'text/plain',
                    filename: 'context.txt',
                    url: 'data:text/plain;base64,' + Buffer.from(context).toString('base64'),
                  },
                ],
              }
            : {}),
          arguments: separator === -1 ? '' : text.slice(separator).trimStart(),
        },
        requestOptions(signal),
      ),
    );
    if (data.info.error !== undefined) {
      throw new AppError(ErrorCode.OpencodeRequestFailed, describeOpencodeError(data.info.error), {
        operation: 'session.command',
        responseReceived: true,
        deliveryUncertain: true,
      });
    }
  }
  return {
    isConnected: runtime.isReady,
    createTerminal: terminalClient(runtime, request, log),
    async sessionTodos({ sessionId, directory, signal }) {
      const { data } = await request('session.todo', () =>
        runtime.sdk().session.todo({ sessionID: sessionId, directory }, requestOptions(signal)),
      );
      return data;
    },
    async forkSession({ sessionId, directory, messageId, signal }) {
      const { data } = await request('session.fork', () =>
        runtime
          .sdk()
          .session.fork(
            { sessionID: sessionId, directory, ...(messageId ? { messageID: messageId } : {}) },
            requestOptions(signal),
          ),
      );
      return data.id;
    },
    shutdown: runtime.shutdown,
    async createSession({ directory, title, agent, permission, signal }) {
      if (
        agent === OPENCODE_APPROVER_AGENT ||
        agent === OPENCODE_IMAGE_AGENT ||
        agent === OPENCODE_DATABASE_INVESTIGATOR_AGENT
      ) {
        // 独立会话绑定原图，覆盖用户全局配置中的自动分享。
        await writeFile(join(directory, 'opencode.json'), JSON.stringify({ share: 'disabled', autoshare: false }));
      }
      if (agent === OPENCODE_AGENT_NAME.designer) {
        const { data: nativeIds } = await request('tool.ids', () =>
          runtime.sdk().tool.ids({ directory }, requestOptions(signal)),
        );
        permission = [...designNativeRestrictions(nativeIds), ...permission];
      }
      const { data } = await request('session.create', () =>
        runtime.sdk().session.create({ directory, title, agent, permission }, requestOptions(signal)),
      );
      return data.id;
    },
    async sessionMessage({ sessionId, directory, messageId, signal }) {
      return request('session.message', async () => {
        const { data } = await runtime
          .sdk()
          .session.message({ sessionID: sessionId, directory, messageID: messageId }, requestOptions(signal));
        return data.info.sessionID === sessionId && data.info.id === messageId ? data : undefined;
      });
    },
    async readToolOutput({ sessionId, directory, messageId, partId, signal, allowSource }) {
      return request('session.message', async () => {
        try {
          const { data } = await runtime
            .sdk()
            .session.message({ sessionID: sessionId, directory, messageID: messageId }, requestOptions(signal));
          if (data.info.sessionID !== sessionId || data.info.id !== messageId || data.info.role !== 'assistant')
            return undefined;
          const part = data.parts.find(
            (p) => p.id === partId && p.messageID === messageId && p.sessionID === sessionId,
          );
          if (
            part?.type === 'tool' &&
            part.state.status === 'completed' &&
            typeof part.state.output === 'string' &&
            (!allowSource || allowSource(part.tool, part.state.input)) &&
            !part.state.attachments?.length
          )
            return part.state.output;
        } catch (err) {
          if (err instanceof Error && sessionNotFoundCauseSchema.safeParse(err.cause).success) return undefined;
          throw err;
        }
        return undefined;
      });
    },
    async nativeToolBytes(directory, { providerId, modelId }) {
      const result = await request('tool.list', () =>
        runtime.sdk().tool.list({ directory, provider: providerId, model: modelId }, THROW),
      );
      return Buffer.byteLength(JSON.stringify(result.data));
    },
    async sessionMessages({ sessionId, directory, signal, limit }) {
      return (
        await request('session.messages', () =>
          runtime
            .sdk()
            .session.messages(
              { sessionID: sessionId, directory, ...(limit === undefined ? {} : { limit }) },
              requestOptions(signal),
            ),
        )
      ).data;
    },
    async summarizeSession({ sessionId, directory, model, signal }) {
      const params = { sessionID: sessionId, directory };
      const readTail = async () =>
        (
          await request('session.messages', () =>
            runtime.sdk().session.messages({ ...params, limit: 2 }, requestOptions(signal)),
          )
        ).data;
      const previous = new Set((await readTail()).map((m) => m.info.id));
      await request('session.summarize', () =>
        runtime
          .sdk()
          .session.summarize(
            { ...params, providerID: model.providerId, modelID: model.modelId, auto: false },
            requestOptions(signal),
          ),
      );
      // V1 的 HTTP true 也可能是摘要模型失败，须核对本次 compaction 标记对应的结果。
      const data = await readTail();
      const marker = data.findLast(
        (m) => !previous.has(m.info.id) && m.info.role === 'user' && m.parts.some((p) => p.type === 'compaction'),
      );
      if (
        !marker ||
        !data.some(
          (m) =>
            m.info.role === 'assistant' &&
            m.info.parentID === marker.info.id &&
            m.info.summary &&
            m.info.finish &&
            !m.info.error,
        )
      )
        throw new AppError(ErrorCode.AttemptContextBudget, 'Native compaction did not produce a completed summary');
    },
    async agentRules(directory, agent, signal) {
      const { data } = await request('app.agents', () =>
        runtime.sdk().app.agents({ directory }, requestOptions(signal)),
      );
      return data.find((a) => a.name === agent)?.permission;
    },
    async sessionRules({ sessionId, directory, signal }) {
      const { data } = await request('session.get', () =>
        runtime.sdk().session.get({ sessionID: sessionId, directory }, requestOptions(signal)),
      );
      return data.permission ?? [];
    },
    async setPermissions({ sessionId, directory, permission, signal }) {
      await request('session.update', () =>
        runtime.sdk().session.update({ sessionID: sessionId, directory, permission }, requestOptions(signal)),
      );
    },
    async prompt({ sessionId, directory, agent, model, efforts, system, text, messageId }) {
      await request('session.promptAsync', async () =>
        runtime.sdk().session.promptAsync(
          {
            sessionID: sessionId,
            directory,
            agent,
            ...(await selection(directory, model, efforts)),
            ...(system === undefined ? {} : { system }),
            parts: [{ type: 'text', text }],
            ...(messageId === undefined ? {} : { messageID: messageId }),
          },
          THROW,
        ),
      );
    },
    runCommand,
    promptAssistant({ command, userRange, sessionId, directory, agent, model, efforts, system, text, messageId }) {
      const accepted = Promise.withResolvers<void>();
      const started = Promise.withResolvers<void>();
      let running = false;
      const abort = new AbortController();
      const observe = (event: OpencodeEvent) => {
        if (event.type === OpencodeEventType.RuntimeLost) abort.abort(new Error('opencode runtime lost'));
        if (event.type === OpencodeEventType.Message && event.sessionId === sessionId && event.messageId === messageId)
          accepted.resolve();
        if (
          event.type === OpencodeEventType.Message &&
          event.sessionId === sessionId &&
          event.parentMessageId === messageId
        ) {
          running = true;
          started.resolve();
        }
      };
      listeners.add(observe);
      const result = command
        ? runCommand(
            {
              sessionId,
              directory,
              agent,
              ...(model ? { model } : {}),
              ...(efforts ? { efforts } : {}),
              text: '/aw-explicit Follow the attached command in the current conversation.',
              messageId,
              signal: abort.signal,
            },
            [system, command, text].filter(Boolean).join('\n\n'),
          ).then(() => ({ error: undefined }))
        : request('session.prompt', async () =>
            runtime.sdk().session.prompt(
              {
                sessionID: sessionId,
                messageID: messageId,
                directory,
                agent,
                ...(await selection(directory, model, efforts, abort.signal)),
                ...(system === undefined ? {} : { system }),
                parts: [{ type: 'text', text, ...(userRange && { metadata: { awUserRange: userRange } }) }],
              },
              { ...THROW, signal: abort.signal },
            ),
          ).then(({ data }) => {
            const info = data.info;
            if (info.role !== 'assistant' || info.parentID !== messageId || info.sessionID !== sessionId) {
              throw new AppError(ErrorCode.OpencodeRequestFailed, 'Response does not match this session input', {
                operation: 'session.prompt',
                responseReceived: true,
                deliveryUncertain: true,
              });
            }
            // 私有会话在 HTTP 完成后可立即清理，末步事件流未必先到。按原始 part ID 与 SSE 去重。
            const parts = data.parts.filter((p) => p.messageID === info.id && p.sessionID === sessionId);
            return {
              error: info.error,
              steps: parts.flatMap((p) =>
                p.type === 'step-finish'
                  ? [
                      {
                        messageId: p.messageID,
                        parentMessageId: messageId,
                        partId: p.id,
                        tokens: p.tokens,
                        cost: p.cost,
                      },
                    ]
                  : [],
              ),
              visibleText: parts
                .flatMap((p) => (p.type === 'text' && !p.synthetic && !p.ignored ? [p.text] : []))
                .join('\n'),
            };
          });
      const completed = result
        .then(
          (response) => {
            // SSE 暂时断开时，成功的 HTTP 结果本身也证明已接受，不无限等一个丢失的 marker。
            accepted.resolve();
            return response;
          },
          (error: unknown) => {
            accepted.reject(error);
            throw error;
          },
        )
        .finally(() => listeners.delete(observe));
      return {
        accepted: accepted.promise,
        started: started.promise,
        completed,
        async isRunning() {
          if (running) return true;
          const { data } = await request('session.status', () => runtime.sdk().session.status({ directory }, THROW));
          return data[sessionId]?.type === 'busy' || data[sessionId]?.type === 'retry';
        },
      };
    },
    async promptDocument({
      sessionId,
      directory,
      model,
      efforts,
      system,
      text,
      signal,
      agent = OPENCODE_DOCUMENT_AGENT,
      onUsage,
    }) {
      const { data } = await request('session.prompt', async () =>
        runtime.sdk().session.prompt(
          {
            sessionID: sessionId,
            directory,
            agent,
            ...(system === undefined ? {} : { system }),
            ...(await selection(directory, model, efforts, signal)),
            parts: [{ type: 'text', text }],
          },
          requestOptions(signal),
        ),
      );
      if ('error' in data.info && data.info.error !== undefined)
        throw new AppError(
          ErrorCode.OpencodeRequestFailed,
          agent === OPENCODE_DATABASE_INVESTIGATOR_AGENT
            ? 'The database investigator model returned an error'
            : 'The document model returned an error',
          { opencodeErrorName: data.info.error.name },
        );
      if (data.info.role === 'assistant') onUsage?.(data.info.tokens, data.info.cost, data.info.finish);
      return data.parts
        .flatMap((p) => (p.type === 'text' ? [p.text] : []))
        .join('\n')
        .trim();
    },
    async promptImage({ sessionId, directory, model, efforts, question, image, signal }) {
      const { data } = await request('session.prompt', async () =>
        runtime.sdk().session.prompt(
          {
            sessionID: sessionId,
            directory,
            agent: OPENCODE_IMAGE_AGENT,
            ...(await selection(directory, model, efforts, signal)),
            parts: [
              { type: 'text', text: question },
              { type: 'file', mime: image.mime, url: `data:${image.mime};base64,${image.data.toString('base64')}` },
            ],
          },
          { ...THROW, signal },
        ),
      );
      if ('error' in data.info && data.info.error !== undefined) {
        throw new AppError(ErrorCode.ImageAnalysisFailed, 'The image model returned an error');
      }
      return data.parts
        .flatMap((part) => (part.type === 'text' ? [part.text] : []))
        .join('\n')
        .trim();
    },
    async abort({ sessionId, directory, signal }) {
      await request('session.abort', () =>
        runtime.sdk().session.abort({ sessionID: sessionId, directory }, requestOptions(signal)),
      );
    },
    async deleteSession({ sessionId, directory, signal }) {
      await request('session.delete', async () => {
        try {
          await runtime.sdk().session.delete({ sessionID: sessionId, directory }, requestOptions(signal));
        } catch (err) {
          // 原生删除成功后，本地清理可能中断；只将 SDK 明确返回的会话不存在视为已完成。
          if (err instanceof Error && sessionNotFoundCauseSchema.safeParse(err.cause).success) return;
          throw err;
        }
      });
    },
    async replyPermission({ permissionId, directory, reply }) {
      await request('permission.reply', async () => {
        try {
          await runtime.sdk().permission.reply({ requestID: permissionId, directory, reply }, THROW);
        } catch (err) {
          const missing = err instanceof Error ? permissionNotFoundCauseSchema.safeParse(err.cause) : undefined;
          if (missing?.success && missing.data.body.requestID === permissionId) {
            throw new AppError(ErrorCode.PermissionRequestExpired, 'Permission request is no longer pending', {
              permissionId,
            });
          }
          throw err;
        }
      });
    },
    listModels,
    async prepareDelegationModel({
      sourceDirectory,
      sourceSessionId,
      targetDirectory,
      model,
      signal,
      privateSession,
      requireGlobalProvider,
    }) {
      const sdk = runtime.sdk();
      const { data: source } = await request('config.get', () =>
        sdk.config.get({ directory: sourceDirectory }, requestOptions(signal)),
      );
      let resolvedModel = model;
      if (resolvedModel === null && sourceSessionId !== null) {
        const { data } = await request('session.messages', () =>
          sdk.session.messages(
            { sessionID: sourceSessionId, directory: sourceDirectory, limit: 1 },
            requestOptions(signal),
          ),
        );
        const message = data.at(-1)?.info;
        if (message?.role === 'assistant') resolvedModel = `${message.providerID}/${message.modelID}`;
        if (message?.role === 'user') resolvedModel = `${message.model.providerID}/${message.model.modelID}`;
      }
      resolvedModel ??= source.model ?? null;
      const protection = privateSession
        ? { share: 'disabled', autoshare: false, compaction: { auto: false, prune: false } }
        : {};
      const writeConfig = (config: object) =>
        writeFile(join(targetDirectory, 'opencode.json'), JSON.stringify({ ...protection, ...config }), {
          mode: 0o600,
          flag: 'wx',
          signal,
        });
      if (resolvedModel === null) {
        if (privateSession) await writeConfig({});
        return null;
      }
      const { providerId } = parseModelRef(resolvedModel);
      const { data: global } = await request('config.get', () => sdk.config.get({}, requestOptions(signal)));
      const provider = source.provider?.[providerId];
      const localProvider = provider !== undefined && !isDeepStrictEqual(provider, global.provider?.[providerId]);
      if (requireGlobalProvider && localProvider)
        throw new AppError(
          ErrorCode.AssistantModelUnavailable,
          'A different summary provider must use the approved global configuration',
        );
      const enabledProvidersChanged = !isDeepStrictEqual(source.enabled_providers, global.enabled_providers);
      const disabledProvidersChanged = !isDeepStrictEqual(source.disabled_providers, global.disabled_providers);
      if (privateSession || localProvider || enabledProvidersChanged || disabledProvidersChanged) {
        // 使用运行时已解析的单个提供商。项目的指令、插件、MCP 和其他配置均不复制。
        await writeConfig({
          ...(localProvider ? { provider: { [providerId]: provider } } : {}),
          ...(enabledProvidersChanged ? { enabled_providers: source.enabled_providers ?? [] } : {}),
          ...(disabledProvidersChanged ? { disabled_providers: source.disabled_providers ?? [] } : {}),
        });
      }
      return resolvedModel;
    },
    async workspaceIntegrations(directory) {
      const sdk = runtime.sdk();
      const [{ data: config }, { data: global }, { data: languages }] = await Promise.all([
        request('config.get', () => sdk.config.get({ directory }, THROW)),
        request('global.config.get', () => sdk.global.config.get(THROW)),
        request('lsp.status', () => sdk.lsp.status({ directory }, THROW)),
      ]);
      const mcp = config.mcp ?? {};
      const globalNames = Object.keys(global.mcp ?? {}).filter((name) =>
        isDeepStrictEqual(global.mcp?.[name], mcp[name]),
      );
      return { mcp, globalNames, lsp: config.lsp, languages };
    },
    async setMcpConnection(directory, name, connect) {
      const mcp = runtime.sdk().mcp;
      if (connect) await request('mcp.connect', () => mcp.connect({ directory, name }, THROW));
      else await request('mcp.disconnect', () => mcp.disconnect({ directory, name }, THROW));
    },
    async mcpStatus(directory) {
      const { data } = await request('mcp.status', () => runtime.sdk().mcp.status({ directory }, THROW));
      return data;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
