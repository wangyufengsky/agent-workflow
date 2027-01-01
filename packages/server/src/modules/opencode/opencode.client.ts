import { readFile, writeFile } from 'node:fs/promises';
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
import type { AppSkillsResponse, CommandListResponse, Config, LspStatus } from '@opencode-ai/sdk/v2';
import { z } from 'zod';
import type { Logger } from '../../core/logger.ts';
import { measureDefinition } from '../../core/tool-definition.ts';
import { summaryError } from './opencode.compaction-errors.ts';
import { designNativeRestrictions, OFFLINE_CONFIG } from './opencode.config.ts';
import {
  CONTEXT_OVERFLOW_ERROR,
  describeOpencodeError,
  MESSAGE_ABORTED_ERROR,
  type OpencodeError,
  type OpencodeEvent,
  OpencodeEventType,
  parseGlobalEvent,
  visiblePart,
} from './opencode.events.ts';
import {
  reconcilePermissions,
  type SessionPolicy,
  searchMetadata,
  sessionPermissions,
} from './opencode.permission-rules.ts';
import { terminalClient } from './opencode.pty.ts';
import type { OpencodeRuntime } from './opencode.runtime.ts';

/** Error responses are thrown (and translated by `request`) instead of returned. */
const THROW = { throwOnError: true } as const;
const requestOptions = (signal?: AbortSignal) => (signal === undefined ? THROW : { ...THROW, signal });

const commandModelSchema = z.object({
  temporary: z.string(),
  prior: z.object({ id: z.string(), providerID: z.string(), variant: z.string().optional() }),
});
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
    /** 同步响应中的本轮最终可见正文。SSE 可能尚未送达。 */
    reply?: { messageId: string; parentMessageId: string; parts: { partId: string; text: string }[] };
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
export type PromptImage = { mime: string; filename: string; data: Buffer };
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
  command?: string | { name: string; arguments: string; restoreModel?: ModelRef };
  text: string;
  /** 主会话模型声明支持图片输入时，随本条消息直接附带的 PNG / JPEG 原图（30 §3.2）。 */
  images?: readonly PromptImage[];
};

/**
 * The only way other modules talk to opencode (06 §2.3); `FakeOpencode` implements it for tests.
 * Only what the app uses is wrapped (M2-04).
 */
// 凭据和启动参数仅供服务端读取目录与运行显式诊断，不进入工作台 DTO。
export type WorkspaceIntegrations = {
  mcp: NonNullable<Config['mcp']>;
  globalNames: string[];
  model?: string;
  permissions?: PermissionRule[];
  languagesFailed?: boolean;
  globalFailed?: boolean;
  /** 复用服务时，只有 AW 登记的 MCP 可以被 AW 连接和断开。 */
  controllableMcp?: string[];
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
  readToolOutput(input: SessionRequest & { messageId: string; partId: string }): Promise<string | undefined>;
  defaultToolModel(directory: string): Promise<string | undefined>;
  nativeCommands(directory: string): Promise<CommandListResponse>;
  nativeSkills(directory: string): Promise<AppSkillsResponse>;
  nativeToolIds(directory: string): Promise<string[]>;
  nativeTools(directory: string, model: ModelRef): Promise<{ id: string; description: string; parameters: unknown }[]>;
  nativeToolSizes(directory: string, model: ModelRef): Promise<{ id: string; bytes: number; digest: string }[]>;
  sessionMessages(input: SessionRequest): Promise<import('@aw/shared/context').Messages>;
  agentRules(directory: string, agent: string, signal?: AbortSignal): Promise<PermissionRule[] | undefined>;
  sessionRules(input: SessionRequest): Promise<PermissionRule[]>;
  sessionPolicy(input: SessionRequest & { resume?: boolean }): Promise<SessionPolicy>;
  setPermissions(
    input: SessionRequest & { permission: PermissionRule[]; sync?: SessionPolicy & { agent: string } },
  ): Promise<void>;
  /** Sends a message and returns at once (`prompt_async`); progress arrives as events. */
  prompt(input: PromptInput): Promise<void>;
  runCommand(
    input: SessionRequest & Pick<PromptInput, 'agent' | 'model' | 'text' | 'messageId' | 'efforts'>,
  ): Promise<void>;
  /** 助手按请求关联完成；接受与结束分开，消息不必等模型整轮结束才清空草稿。 */
  promptAssistant(input: PromptInput & { messageId: string }): AssistantPrompt;
  summarize(input: SessionRequest & { model: ModelRef }): Promise<{ retainedInput: boolean }>;
  promptDocument(
    input: SessionRequest &
      Pick<PromptInput, 'system' | 'model' | 'text' | 'efforts'> & {
        agent?: string;
        contextSummary?: boolean;
      },
  ): Promise<string>;
  promptImage(input: ImagePromptInput): Promise<string>;
  abort(input: SessionRequest): Promise<void>;
  /** Already missing sessions count as deleted, so interrupted cleanup can be retried. */
  deleteSession(input: SessionRequest): Promise<void>;
  replyPermission(input: {
    permissionId: string;
    directory: string;
    reply: PermissionDecision;
    message?: string;
  }): Promise<void>;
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
  outputLimit?: number;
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

/** 判断指定目录与模型引用（null 时取 opencode 默认模型）是否声明支持图片输入。 */
export async function modelSupportsImage(
  opencode: Pick<OpencodeClient, 'listModels'>,
  directory: string,
  model: string | null,
  signal?: AbortSignal,
): Promise<boolean> {
  const { available, defaultModel } = await opencode.listModels(directory, signal);
  const ref = model ?? defaultModel;
  return (
    ref !== undefined &&
    available.some((item) => `${item.providerId}/${item.modelId}` === ref && item.supportsImage === true)
  );
}

const imageParts = (images?: readonly PromptImage[]) =>
  (images ?? []).map((image) => ({
    type: 'file' as const,
    mime: image.mime,
    filename: image.filename,
    url: `data:${image.mime};base64,${image.data.toString('base64')}`,
  }));

/** OpencodeClient over the SDK of the hosted runtime. */
export function createRuntimeClient(runtime: OpencodeRuntime, log: Logger): OpencodeClient {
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
      throw new AppError(ErrorCode.OpencodeRequestFailed, `opencode ${operation} failed`, {
        operation,
        error: err instanceof Error ? err.message : err,
        responseReceived: err instanceof Error && responseCauseSchema.safeParse(err.cause).success,
        ...(err instanceof Error && sessionNotFoundCauseSchema.safeParse(err.cause).success
          ? { sessionMissing: true }
          : {}),
      });
    }
  }

  /** 已启动的服务不能改写全局配置。仅为当前连接的 AW 请求应用离线策略。 */
  function availableProvider(id: string) {
    return !runtime.external?.offline || !Object.hasOwn(OFFLINE_CONFIG.provider, id);
  }

  function requireProvider(model: ModelRef | undefined) {
    if (model && !availableProvider(model.providerId))
      throw new AppError(ErrorCode.AssistantModelUnavailable, 'Provider unavailable in offline mode');
  }

  async function sessionPolicy({
    sessionId,
    directory,
    signal,
    resume,
  }: SessionRequest & { resume?: boolean }): Promise<SessionPolicy> {
    const sdk = runtime.sdk();
    const options = requestOptions(signal);
    const at = { sessionID: sessionId, directory };
    const { data } = await request('session.get', () => sdk.session.get(at, options));
    const metadata = data.metadata ?? {};
    const marker = commandModelSchema.safeParse(metadata.awCommandModel);
    let model = data.model;
    if (marker.success) {
      // 1.19.0 会记住命令模型。清单只预览下一轮的值，实际续聊时才恢复，不受上一轮断线影响。
      if (model && marker.data.temporary === model.providerID + '/' + model.id) {
        const { id, providerID, variant } = marker.data.prior;
        const prior = { id, providerID, ...(variant && { variant }) };
        model = prior;
        if (resume)
          await request('session.switchModel', () =>
            sdk.v2.session.switchModel({ sessionID: sessionId, model: prior }, options),
          );
      }
      if (resume) {
        delete metadata.awCommandModel;
        await request('session.update', () => sdk.session.update({ ...at, metadata }, options));
      }
    }
    return { applied: data.permission ?? [], metadata, ...(model && { model: model.providerID + '/' + model.id }) };
  }

  async function listModels(directory?: string, signal?: AbortSignal) {
    const sdk = runtime.sdk();
    const target = directory ?? runtime.external?.directory;
    const at = target === undefined ? {} : { directory: target };
    const options = requestOptions(signal);
    const [{ data: providers }, { data: config }] = await Promise.all([
      request('config.providers', () => sdk.config.providers(at, options)),
      request('config.get', () => sdk.config.get(at, options)),
    ]);
    const available = providers.providers
      .filter((p) => availableProvider(p.id))
      .flatMap((p) =>
        Object.values(p.models).map((m) => {
          const inputBudget = modelInputBudget(m.limit);
          return {
            providerId: p.id,
            modelId: m.id,
            name: m.name,
            contextLimit: m.limit.context > 0 ? m.limit.context : null,
            outputLimit: m.limit.output,
            ...(inputBudget !== null && { inputBudget }),
            supportsImage: m.capabilities.input.image,
            variants: Object.keys(m.variants ?? {}),
          };
        }),
      );
    return config.model === undefined || !availableProvider(config.model.split('/')[0] ?? '')
      ? { available }
      : { available, defaultModel: config.model };
  }

  function prepare(directory: string, sessionId?: string) {
    const connection = runtime.external;
    return connection && request('bridge.prepare', () => connection.prepare(directory, sessionId));
  }

  /** 目录可以覆盖全局模型配置；只向当前模型发送仍在其目录中声明的档位。 */
  async function selection(
    sessionId: string,
    directory: string,
    model: ModelRef | undefined,
    efforts: readonly ModelEffort[] = [],
    signal?: AbortSignal,
  ): Promise<{ model?: { providerID: string; modelID: string }; variant?: string }> {
    // 续聊可能复用上一次 AW 运行创建的会话。每次提交前按当前连接重新登记归属。
    requireProvider(model);
    await prepare(directory, sessionId);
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
    images?: readonly PromptImage[],
    native?: Exclude<PromptInput['command'], string | undefined>,
  ) {
    const selected = await selection(sessionId, directory, model, efforts, signal);
    const separator = text.search(/\s/);
    const parts = [
      ...(context
        ? [
            {
              type: 'file' as const,
              mime: 'text/plain',
              filename: 'context.txt',
              url: 'data:text/plain;base64,' + Buffer.from(context).toString('base64'),
            },
          ]
        : []),
      ...imageParts(images),
    ];
    const sdk = runtime.sdk();
    if (native?.restoreModel && model) {
      const at = { sessionID: sessionId, directory };
      const { data } = await request('session.get', () => sdk.session.get(at, requestOptions(signal)));
      const prior = data.model ?? { providerID: native.restoreModel.providerId, id: native.restoreModel.modelId };
      const awCommandModel = { temporary: model.providerId + '/' + model.modelId, prior };
      await request('session.update', () =>
        sdk.session.update({ ...at, metadata: { ...data.metadata, awCommandModel } }, requestOptions(signal)),
      );
    }
    const { data } = await request('session.command', () =>
      sdk.session.command(
        {
          sessionID: sessionId,
          directory,
          agent,
          ...(selected.model ? { model: selected.model.providerID + '/' + selected.model.modelID } : {}),
          ...(selected.variant ? { variant: selected.variant } : {}),
          command: native?.name ?? text.slice(1, separator === -1 ? undefined : separator),
          ...(messageId === undefined ? {} : { messageID: messageId }),
          ...(parts.length > 0 ? { parts } : {}),
          arguments: native?.arguments ?? (separator === -1 ? '' : text.slice(separator).trimStart()),
        },
        requestOptions(signal),
      ),
    );
    if (data.info.error !== undefined) {
      throw new AppError(ErrorCode.OpencodeRequestFailed, describeOpencodeError(data.info.error), {
        operation: 'session.command',
        responseReceived: true,
      });
    }
    return data;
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
      await prepare(directory);
      if (agent === OPENCODE_AGENT_NAME.designer) {
        const { data: nativeIds } = await request('tool.ids', () =>
          runtime.sdk().tool.ids({ directory }, requestOptions(signal)),
        );
        permission = [...designNativeRestrictions(nativeIds), ...permission];
      }
      const effective = sessionPermissions(permission, runtime.external?.offline ?? false);
      const { data } = await request('session.create', () =>
        runtime.sdk().session.create(
          {
            directory,
            title,
            agent,
            permission: effective,
            metadata: searchMetadata(0, effective === permission ? 0 : effective.length),
          },
          requestOptions(signal),
        ),
      );
      return data.id;
    },
    async readToolOutput({ sessionId, directory, messageId, partId, signal }) {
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
    async defaultToolModel(directory) {
      const sdk = runtime.sdk();
      const { data } = await request('config.providers', () => sdk.config.providers({ directory }, THROW));
      const providers = data.providers.filter((p) => availableProvider(p.id));
      // 1.19.0 新会话未指定模型时，先取服务状态目录里仍然可用的最近模型，再取首个提供方的默认值。
      try {
        const { data: paths } = await request('path.get', () => sdk.path.get({ directory }, THROW));
        const state = z
          .object({ recent: z.array(z.object({ providerID: z.string(), modelID: z.string() })) })
          .parse(JSON.parse(await readFile(join(paths.state, 'model.json'), 'utf8')));
        const recent = state.recent.find(({ providerID, modelID }) =>
          providers.some((p) => p.id === providerID && Object.hasOwn(p.models, modelID)),
        );
        if (recent) return recent.providerID + '/' + recent.modelID;
      } catch {
        // 新安装或没有最近使用记录时，OpenCode 同样使用目录的提供方默认值。
      }
      const provider = providers[0];
      const model = provider && data.default[provider.id];
      return provider && model ? provider.id + '/' + model : undefined;
    },
    async nativeCommands(directory) {
      return (await request('command.list', () => runtime.sdk().command.list({ directory }, THROW))).data;
    },
    async nativeSkills(directory) {
      return (await request('app.skills', () => runtime.sdk().app.skills({ directory }, THROW))).data;
    },
    async nativeToolIds(directory) {
      return (await request('tool.ids', () => runtime.sdk().tool.ids({ directory }, THROW))).data;
    },
    async nativeTools(directory, { providerId, modelId }) {
      const result = await request('tool.list', () =>
        runtime.sdk().tool.list({ directory, provider: providerId, model: modelId }, THROW),
      );
      return result.data;
    },
    async nativeToolSizes(directory, model) {
      // OpenCode 的 tool.list 含全部原生工具及本地插件，按定义留尺寸，调用方逐会话筛掉隐藏项。
      return (await this.nativeTools(directory, model)).map(({ id, description, parameters }) => ({
        id,
        ...measureDefinition({ type: 'function', function: { name: id, description, parameters } }),
      }));
    },
    async sessionMessages({ sessionId, directory, signal }) {
      return (
        await request('session.messages', () =>
          runtime.sdk().session.messages({ sessionID: sessionId, directory }, requestOptions(signal)),
        )
      ).data;
    },
    async agentRules(directory, agent, signal) {
      const { data } = await request('app.agents', () =>
        runtime.sdk().app.agents({ directory }, requestOptions(signal)),
      );
      return data.find((a) => a.name === agent)?.permission;
    },
    sessionPolicy,
    async sessionRules(input) {
      return (await sessionPolicy(input)).applied;
    },
    async setPermissions({ sessionId, directory, permission, signal, sync }) {
      const offline = runtime.external?.offline ?? false;
      const update = sync
        ? await reconcilePermissions(permission, offline, sync, () => this.agentRules(directory, sync.agent, signal))
        : { permission: sessionPermissions(permission, offline) };
      if (!update) return;
      await request('session.update', () =>
        runtime.sdk().session.update({ sessionID: sessionId, directory, ...update }, requestOptions(signal)),
      );
    },
    async prompt({ sessionId, directory, agent, model, efforts, system, text, images, messageId }) {
      await request('session.promptAsync', async () =>
        runtime.sdk().session.promptAsync(
          {
            sessionID: sessionId,
            directory,
            agent,
            ...(await selection(sessionId, directory, model, efforts)),
            ...(system === undefined ? {} : { system }),
            parts: [{ type: 'text', text }, ...imageParts(images)],
            ...(messageId === undefined ? {} : { messageID: messageId }),
          },
          THROW,
        ),
      );
    },
    async runCommand(input) {
      await runCommand(input);
    },
    promptAssistant({ command, sessionId, directory, agent, model, efforts, system, text, images, messageId }) {
      const accepted = Promise.withResolvers<void>();
      const started = Promise.withResolvers<void>();
      let running = false;
      let overflow: OpencodeError | undefined;
      const abort = new AbortController();
      const observe = (event: OpencodeEvent) => {
        if (runtime.external && 'sessionId' in event && event.sessionId === sessionId) {
          if (event.type === OpencodeEventType.Error && event.error?.name === CONTEXT_OVERFLOW_ERROR)
            overflow = event.error;
          if (event.type === OpencodeEventType.Compacted) overflow = undefined;
        }
        if (event.type === OpencodeEventType.RuntimeLost) abort.abort(new Error('opencode runtime lost'));
        if (event.type === OpencodeEventType.Message && event.sessionId === sessionId && event.messageId === messageId)
          accepted.resolve();
        if (
          event.type === OpencodeEventType.Message &&
          event.sessionId === sessionId &&
          event.parentMessageId === messageId
        ) {
          // 即使用户消息事件丢失，引用本次消息的回复也证明 Runner 已接收本轮。
          accepted.resolve();
          running = true;
          started.resolve();
        }
      };
      listeners.add(observe);
      const native = typeof command === 'object' ? command : undefined;
      const result =
        command !== undefined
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
              [system, typeof command === 'string' ? command : undefined, text].filter(Boolean).join('\n\n'),
              images,
              native,
            )
          : request('session.prompt', async () =>
              runtime.sdk().session.prompt(
                {
                  sessionID: sessionId,
                  messageID: messageId,
                  directory,
                  agent,
                  ...(await selection(sessionId, directory, model, efforts, abort.signal)),
                  ...(system === undefined ? {} : { system }),
                  parts: [{ type: 'text', text }, ...imageParts(images)],
                },
                { ...THROW, signal: abort.signal },
              ),
            ).then(({ data }) => data);
      const completed = result
        .then(
          ({ info, parts }) => {
            // SSE 暂时断开时，成功的 HTTP 结果本身也证明已接受，不无限等一个丢失的 marker。
            accepted.resolve();
            // 复用时插件会在超限后让本轮空闲。同步响应可能只带中止标记，须保留本轮 SSE 的真实原因。
            const error =
              info.error && info.error.name !== MESSAGE_ABORTED_ERROR ? info.error : (overflow ?? info.error);
            if (error || info.role !== 'assistant' || info.sessionID !== sessionId || info.parentID !== messageId)
              return { error };
            const text = parts.flatMap((part) =>
              part.type === 'text' && visiblePart(part) && part.sessionID === sessionId && part.messageID === info.id
                ? [{ partId: part.id, text: part.text }]
                : [],
            );
            return { error, reply: { messageId: info.id, parentMessageId: messageId, parts: text } };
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
    async summarize({ sessionId: sessionID, directory, model, signal }) {
      requireProvider(model);
      await prepare(directory, sessionID);
      const sdk = runtime.sdk();
      const recent = async (limit: number) =>
        (
          await request('session.messages', () =>
            sdk.session.messages({ sessionID, directory, limit }, requestOptions(signal)),
          )
        ).data;
      const before = (await recent(1)).at(-1);
      // V1 的 true 只代表处理完。摘要生成失败也可能返回 true，必须核对本次写入的消息。
      await request('session.summarize', () =>
        sdk.session.summarize(
          {
            sessionID,
            directory,
            providerID: model.providerId,
            modelID: model.modelId,
            auto: false,
          },
          requestOptions(signal),
        ),
      );
      const latest = await recent(2);
      const message = latest.at(-1);
      if (!message || message.info.id === before?.info.id || message.info.role !== 'assistant' || !message.info.summary)
        throw new AppError(ErrorCode.OpencodeRequestFailed, 'OpenCode did not create a new summary');
      if (message.info.error) throw summaryError(message.info.error);
      if (!message.info.finish || !message.parts.some((p) => p.type === 'text' && p.text.trim()))
        throw new AppError(ErrorCode.OpencodeRequestFailed, 'OpenCode returned an empty or incomplete summary');
      const marker = latest.at(-2)?.parts.find((p) => p.type === 'compaction');
      // V1 按 ID 排列消息。尾段可能只剩下失败的 assistant 消息，要比对它的父输入是否还在。
      const inputId = before?.info.role === 'assistant' ? before.info.parentID : before?.info.id;
      return { retainedInput: !!marker?.tail_start_id && !!inputId && marker.tail_start_id <= inputId };
    },
    async promptDocument({
      sessionId,
      directory,
      model,
      efforts,
      system,
      text,
      signal,
      contextSummary,
      agent = OPENCODE_DOCUMENT_AGENT,
    }) {
      const { data } = await request('session.prompt', async () =>
        runtime.sdk().session.prompt(
          {
            sessionID: sessionId,
            directory,
            agent,
            ...(system === undefined ? {} : { system }),
            ...(await selection(sessionId, directory, model, efforts, signal)),
            parts: [{ type: 'text', text }],
          },
          requestOptions(signal),
        ),
      );
      if (contextSummary && 'error' in data.info && data.info.error) throw summaryError(data.info.error);
      if ('error' in data.info && data.info.error !== undefined)
        throw new AppError(
          ErrorCode.OpencodeRequestFailed,
          agent === OPENCODE_DATABASE_INVESTIGATOR_AGENT
            ? 'The database investigator model returned an error'
            : 'The document model returned an error',
        );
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
            ...(await selection(sessionId, directory, model, efforts, signal)),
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
    async replyPermission({ permissionId, directory, reply, message }) {
      await request('permission.reply', async () => {
        try {
          await runtime
            .sdk()
            .permission.reply({ requestID: permissionId, directory, reply, ...(message && { message }) }, THROW);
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
    async prepareDelegationModel({ sourceDirectory, sourceSessionId, targetDirectory, model, signal, privateSession }) {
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
      if (resolvedModel === null) return null;
      const { providerId } = parseModelRef(resolvedModel);
      const { data: global } = await request('config.get', () =>
        sdk.config.get(runtime.external ? { directory: runtime.external.directory } : {}, requestOptions(signal)),
      );
      const provider = source.provider?.[providerId];
      const localProvider = provider !== undefined && !isDeepStrictEqual(provider, global.provider?.[providerId]);
      const enabledProvidersChanged = !isDeepStrictEqual(source.enabled_providers, global.enabled_providers);
      const disabledProvidersChanged = !isDeepStrictEqual(source.disabled_providers, global.disabled_providers);
      if (privateSession || localProvider || enabledProvidersChanged || disabledProvidersChanged) {
        // 使用运行时已解析的单个提供商。项目的指令、插件、MCP 和其他配置均不复制。
        await writeFile(
          join(targetDirectory, 'opencode.json'),
          JSON.stringify({
            ...(privateSession
              ? { share: 'disabled', autoshare: false, compaction: { auto: false, prune: false } }
              : {}),
            ...(localProvider ? { provider: { [providerId]: provider } } : {}),
            ...(enabledProvidersChanged ? { enabled_providers: source.enabled_providers ?? [] } : {}),
            ...(disabledProvidersChanged ? { disabled_providers: source.disabled_providers ?? [] } : {}),
          }),
          { mode: 0o600, flag: 'wx', signal },
        );
      }
      return resolvedModel;
    },
    async workspaceIntegrations(directory) {
      await prepare(directory);
      const sdk = runtime.sdk();
      // 配置决定 MCP 归属。全局来源或 LSP 不可读时，保留其他分组。
      const [{ data: config }, global, languages] = await Promise.all([
        request('config.get', () => sdk.config.get({ directory }, THROW)),
        request('global.config.get', () => sdk.global.config.get(THROW)).catch(() => undefined),
        request('lsp.status', () => sdk.lsp.status({ directory }, THROW)).catch(() => undefined),
      ]);
      const connection = runtime.external;
      const registered = connection && (await request('mcp.status', () => connection.targets(directory)));
      const mcp = { ...config.mcp, ...registered };
      const globalNames = Object.keys(global?.data.mcp ?? {}).filter((name) =>
        isDeepStrictEqual(global?.data.mcp?.[name], mcp[name]),
      );
      const permissions: PermissionRule[] = [];
      for (const [permission, enabled] of Object.entries(config.tools ?? {}))
        permissions.push({ permission, pattern: '*', action: enabled ? 'allow' : 'deny' });
      const policy = typeof config.permission === 'string' ? { '*': config.permission } : config.permission;
      for (const [permission, value] of Object.entries(policy ?? {})) {
        if (typeof value === 'string') permissions.push({ permission, pattern: '*', action: value });
        else
          for (const [pattern, action] of Object.entries(value ?? {}))
            permissions.push({ permission, pattern, action });
      }
      return {
        mcp,
        globalNames,
        permissions,
        ...(config.model && { model: config.model }),
        ...(!global && { globalFailed: true }),
        ...(!languages && { languagesFailed: true }),
        lsp: config.lsp,
        languages: languages?.data ?? [],
        ...(registered && { controllableMcp: Object.keys(registered) }),
      };
    },
    async setMcpConnection(directory, name, connect) {
      await prepare(directory);
      const connection = runtime.external;
      if (connection) return request('mcp.control', () => connection.control(directory, name, connect));
      const mcp = runtime.sdk().mcp;
      if (connect) await request('mcp.connect', () => mcp.connect({ directory, name }, THROW));
      else await request('mcp.disconnect', () => mcp.disconnect({ directory, name }, THROW));
    },
    async mcpStatus(directory) {
      await prepare(directory);
      const { data } = await request('mcp.status', () => runtime.sdk().mcp.status({ directory }, THROW));
      return data;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
