import { createHash } from 'node:crypto';
import type { ContextToolSizes, ProjectionReceipt } from '@aw/shared';
import {
  billedInput,
  bytes,
  CacheMissReason,
  type Compaction,
  cacheUsage,
  calibrate,
  compactionBudget,
  DEFAULT_BYTES_PER_TOKEN,
  filterCompacted,
  hasModelContent,
  hasModelPart,
  historySize,
  type Messages,
  modelInputBudget,
  projectWindow,
  requestRecallTool,
  type Sample,
  toolCost,
} from '@aw/shared/context';
import type { Hooks, PluginInput } from '@opencode-ai/plugin';

type Size = ReturnType<typeof historySize>;
type Scope = Partial<ContextToolSizes> & {
  enabled: boolean;
  managed?: boolean;
  native?: boolean;
  resuming?: boolean;
  kind?: 'attempt' | 'assistant';
  ownerId?: string | null;
  recallTool?: string;
  toolDigests?: string[];
  lastToolInput?: string;
  compaction?: Compaction;
};
type Prefix = { model: string; systemHash: string; toolsHash: string; anchor: string | null };
const digest = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 12);

/** 本次新增的最后一条内容不属于历史。忽略时钟、用量和内部消息标识，按投影后的顺序逐段摘要。 */
function historyPrefixHash(messages: Messages) {
  const hash = createHash('sha256');
  const end = messages.findLastIndex(hasModelContent);
  for (const [index, message] of messages.entries()) {
    if (index >= end) break;
    if (!hasModelContent(message)) continue;
    const role = message.info.role;
    hash.update(role);
    for (const part of message.parts) {
      if (!hasModelPart(role, part)) continue;
      hash.update(part.type);
      if (part.type === 'text' || part.type === 'reasoning') hash.update(JSON.stringify(part.text));
      else if (part.type === 'file') hash.update(part.mime).update(part.url);
      else if (part.type === 'tool') {
        const state = part.state;
        hash.update(JSON.stringify([part.tool, part.callID, state.input, state.status]));
        if (state.status === 'completed') {
          hash.update(state.output);
          for (const file of state.attachments ?? []) hash.update(file.mime).update(file.url);
        } else if (state.status === 'error') hash.update(state.error);
      } else if (part.type === 'subtask') hash.update(part.prompt);
    }
  }
  return hash.digest('hex').slice(0, 12);
}

function change(previous: Prefix | undefined, current: Prefix, compacted: boolean) {
  if (compacted || (current.anchor !== null && previous?.anchor !== current.anchor)) return CacheMissReason.Compacted;
  if (!previous) return CacheMissReason.FirstTurn;
  if (previous.model !== current.model) return CacheMissReason.ModelChanged;
  if (previous.systemHash !== current.systemHash) return CacheMissReason.SystemChanged;
  if (previous.toolsHash !== current.toolsHash) return CacheMissReason.ToolsChanged;
  return CacheMissReason.Stable;
}

type Estimate = {
  receipt: ProjectionReceipt;
  userId: string;
  agent: string;
  ownerId: string;
  before: Size;
  after: Size;
  system: number;
  systemHash: string;
  toolsHash: string;
  historyPrefixHash: string;
  confirmed?: Prefix;
  toolSizes: ContextToolSizes;
  unknownExternal: boolean;
  externalTokens: number;
  ratio: number;
  calibrated: boolean;
  model: string;
  lastReply?: string;
  sentBytes?: number;
  usable: number;
  previousBill?: Sample;
  lastUsage?: ReturnType<typeof cacheUsage>;
};

function measurement(previous: Estimate | undefined, messages: Messages, external: boolean) {
  let ratio = previous?.ratio ?? DEFAULT_BYTES_PER_TOKEN;
  let calibrated = previous?.calibrated ?? false;
  // 未知服务只能按历史账单差额估计。没有样本时仅计已知定义，不再按外部服务数复制整份应用目录。
  let externalTokens = external && previous?.unknownExternal ? previous.externalTokens : 0;
  let previousBill = previous?.previousBill;
  let lastReply = previous?.lastReply;
  let lastUsage: ReturnType<typeof cacheUsage> | undefined;
  const reply = messages.findLast((m) => m.info.role === 'assistant' && m.info.time.completed !== undefined)?.info;
  if (
    previous?.sentBytes !== undefined &&
    reply?.role === 'assistant' &&
    !reply.error &&
    !reply.summary &&
    reply.parentID === previous.userId &&
    reply.id !== lastReply &&
    previous.model === `${reply.providerID}/${reply.modelID}`
  ) {
    const used = billedInput(reply);
    if (used !== null) {
      const sample = { bytes: previous.sentBytes, tokens: used - previous.after.media };
      const next = calibrate(sample, previousBill, previous.unknownExternal);
      if (next !== undefined) {
        ratio = next;
        calibrated = true;
      }
      if (external && previous.unknownExternal && (!previousBill || next !== undefined))
        externalTokens = Math.max(0, Math.round(sample.tokens - sample.bytes / ratio));
      previousBill = sample;
      lastUsage = cacheUsage(reply.tokens.input, reply.tokens.cache.read, reply.tokens.cache.write);
      lastReply = reply.id;
    }
  }
  return {
    ratio,
    calibrated,
    externalTokens,
    ...(lastUsage && { lastUsage }),
    ...(lastReply && { lastReply }),
    ...(previousBill && { previousBill }),
  };
}

function breakdown(estimate: Estimate, formatBytes: number, outputReserve: number) {
  const { system, toolSizes, ratio, calibrated, lastUsage, receipt, ownerId, model } = estimate;
  const tokens = (value: number) => Math.ceil(value / ratio);
  const systemTokens = tokens(system + formatBytes);
  const { toolTokens, externalTokens, knownBytes } = toolCost(toolSizes, ratio, estimate.externalTokens);
  const total = (size: Size) =>
    systemTokens +
    toolTokens +
    tokens(size.dialogue) +
    tokens(size.toolOutput) +
    tokens(size.summary) +
    size.media +
    externalTokens;
  estimate.sentBytes = system + formatBytes + knownBytes + estimate.after.text;
  return {
    ownerId,
    model,
    receipt,
    systemTokens,
    toolTokens,
    toolSizes,
    dialogueTokens: tokens(estimate.after.dialogue),
    toolOutputTokens: tokens(estimate.after.toolOutput),
    summaryTokens: tokens(estimate.after.summary),
    mediaTokens: estimate.after.media,
    externalTokens,
    outputReserve,
    bytesPerToken: ratio,
    calibrated,
    userId: estimate.userId,
    // 此时供应商尚未返回新账单。用回复 ID 指明已知账单的归属，不能推算本轮命中率。
    ...(lastUsage
      ? { ...lastUsage, cacheReplyId: estimate.lastReply }
      : { cacheRead: null, cacheWrite: null, inputTokens: null, cacheHitRate: null }),
    before: total(estimate.before),
    after: total(estimate.after),
  };
}

function contextBridge(ctx: PluginInput, api: string, token: string) {
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const directory = ctx.directory;

  async function scope(sessionId?: string, model?: string, disabled?: string[]): Promise<Scope> {
    const url = new URL('scope', api);
    url.searchParams.set('directory', directory);
    if (sessionId) url.searchParams.set('sessionId', sessionId);
    if (model) url.searchParams.set('model', model);
    if (disabled?.length) url.searchParams.set('disabled', disabled.join(','));
    const res = await fetch(url, { headers });
    if (!res.ok) throw new Error(`AW context scope unavailable: ${res.status}`);
    return (await res.json()) as Scope;
  }

  async function post<T>(path: string, data: object): Promise<T> {
    const res = await fetch(new URL(path, api), {
      method: 'POST',
      headers,
      body: JSON.stringify({ directory, ...data }),
    });
    if (!res.ok) {
      if (path === 'compact' && res.headers.get('content-type')?.includes('application/json')) {
        const { error } = (await res.json()) as { error?: { message?: string } };
        if (error?.message) throw new Error(`AW context compact: ${error.message}`);
      }
      throw new Error(`AW context ${path} unavailable: ${res.status}`);
    }
    return (await res.json()) as T;
  }

  async function windowFor(model: { providerID: string; modelID: string }) {
    const catalog = await ctx.client.config.providers({ query: { directory }, throwOnError: true });
    const spec = catalog.data.providers.find((p) => p.id === model.providerID)?.models[model.modelID];
    const input = spec && modelInputBudget(spec.limit);
    return compactionBudget(spec?.limit.context, spec?.limit.output, input).usableContext;
  }

  return {
    scope,
    post,
    windowFor,
    automatic: false,
    estimates: new Map<string, Estimate>(),
    compacted: new Set<string>(),
  };
}
type ContextBridge = ReturnType<typeof contextBridge>;

// V1 持有数组引用。完整投影准备就绪后再原地替换，不触碰原消息对象。
function replaceWindow(messages: Messages, projected: Messages) {
  if (projected === messages) return;
  Object.assign(messages, projected);
  messages.length = projected.length;
}

/** 已交接前缀和刚提交的用户消息都不能作为新历史。 */
function hasNewHistory({ sent, anchor }: ProjectionReceipt, current: string) {
  const start = anchor ? sent.indexOf(anchor) + 1 : 0;
  return sent.some((id, index) => index >= start && id !== current);
}

async function transform(
  messages: Messages,
  { scope, post, windowFor, automatic, estimates }: ContextBridge,
  externalServers: number,
) {
  const user = messages.findLast((m) => m.info.role === 'user')?.info;
  if (user?.role !== 'user') return;
  const sessionId = user.sessionID;
  const model = `${user.model.providerID}/${user.model.modelID}`;
  const disabled = Object.keys(user.tools ?? {}).filter((name) => user.tools?.[name] === false);
  const state = await scope(sessionId, model, disabled);
  const {
    ownerId,
    kind,
    toolBytes = 0,
    wrapperBytes = 0,
    toolCount = 0,
    restrictedToolCount,
    restrictedToolBytes,
    nativeToolBytes,
    externalToolBytes,
    recallTool,
    compaction,
  } = state;
  const toolSizes = {
    toolBytes,
    wrapperBytes,
    toolCount,
    restrictedToolCount,
    restrictedToolBytes,
    nativeToolBytes,
    externalToolBytes,
  };
  const enabled = automatic && state.enabled;
  if (
    !ownerId ||
    (!compaction && (!automatic || (!enabled && kind === 'assistant'))) ||
    messages.some((m) => m.info.sessionID !== sessionId)
  ) {
    estimates.delete(sessionId);
    return;
  }
  if (state.native) {
    // 原生压缩也调用 transform。沿用有效交接，避免把已退出窗口的全部历史重新塞回压缩模型。
    estimates.delete(sessionId);
    replaceWindow(messages, filterCompacted(messages, compaction));
    return;
  }
  const prior = estimates.get(sessionId);
  const previous = prior?.model === model && prior.ownerId === ownerId ? prior : undefined;
  const usable = previous?.userId === user.id ? previous.usable : await windowFor(user.model);
  const tool = requestRecallTool(recallTool, user.tools);
  const unknownExternal = externalToolBytes === undefined && externalServers > 0;
  const sample = measurement(previous, messages, unknownExternal);
  const cost = toolCost(toolSizes, sample.ratio, sample.externalTokens);
  // 上一轮的用量已包含当时的定义。账单与投影匹配时仅计差额，无可用账单时再计完整定义和用户系统字段。
  const sent =
    previous && sample.lastReply !== previous.lastReply
      ? {
          anchor: previous.receipt.anchor,
          size: previous.after,
          ratio: sample.ratio,
          toolDelta: cost.total - toolCost(previous.toolSizes, sample.ratio, previous.externalTokens).total,
        }
      : { lastToolInput: unknownExternal ? null : (state.lastToolInput ?? null) };
  const fixedInput = cost.total + (user.system ? Math.ceil(bytes(user.system) / sample.ratio) : 0);
  const project = (boundary?: Compaction) =>
    projectWindow(messages, enabled ? usable : Infinity, tool, boundary, sent, fixedInput);
  let view = project(compaction);
  // 恢复后的首个请求仍做裁剪和计量，避免因估算偏大在发出前反复交接。
  // 对话首问须先发给模型，实际拒绝时再恢复。执行尝试保留原有的首条指令预压缩。
  if (enabled && view.overflow && !state.resuming && (kind !== 'assistant' || hasNewHistory(view.receipt, user.id))) {
    const next = await post<Compaction>('compact', { sessionId, ownerId, model });
    view = project(next);
  }
  const before = historySize(messages);
  estimates.set(sessionId, {
    ...sample,
    model,
    usable,
    userId: user.id,
    agent: user.agent,
    ownerId,
    toolSizes,
    unknownExternal,
    receipt: view.receipt,
    before,
    after: view.projected === messages ? before : historySize(view.projected),
    system: 0,
    systemHash: digest('[]'),
    toolsHash: digest(JSON.stringify(state.toolDigests ?? [])),
    historyPrefixHash: historyPrefixHash(view.projected),
    ...(prior?.ownerId === ownerId && prior.confirmed && { confirmed: prior.confirmed }),
  });
  replaceWindow(messages, view.projected);
}

export function contextHooks(ctx: PluginInput, api: string, token: string, dynamicServers = 0): Hooks {
  const bridge = contextBridge(ctx, api, token);
  const { estimates, scope, post, compacted } = bridge;
  let managed = false;
  let externalServers = 0;
  return {
    event: async ({ event }) => {
      if (event.type === 'session.compacted') {
        estimates.delete(event.properties.sessionID);
        compacted.add(event.properties.sessionID);
      }
      if (event.type === 'session.deleted') {
        estimates.delete(event.properties.info.id);
        compacted.delete(event.properties.info.id);
      }
    },
    config: async (cfg) => {
      const config = await scope();
      managed = !!config.managed;
      bridge.automatic = config.enabled;
      if (!config.enabled) return;
      externalServers =
        dynamicServers +
        Object.entries(cfg.mcp ?? {}).filter(
          ([name, server]) => !['agent-workflow', 'agent-workflow-app'].includes(name) && server.enabled !== false,
        ).length;
      Object.assign(cfg, {
        compaction: {
          ...('compaction' in cfg && typeof cfg.compaction === 'object' ? cfg.compaction : {}),
          auto: false,
          prune: false,
          // 每轮资料进入历史后，原生端预切尾段可能把上次交接边界一并切走。受管窗口由投影统一分段。
          tail_turns: 0,
        },
      });
    },
    'experimental.chat.messages.transform': async (_, { messages }) => {
      if (managed) await transform(messages, bridge, externalServers);
    },
    'experimental.chat.system.transform': async ({ sessionID }, { system }) => {
      const estimate = sessionID && estimates.get(sessionID);
      if (estimate) {
        const text = JSON.stringify(system);
        estimate.system = Buffer.byteLength(text);
        estimate.systemHash = digest(text);
      }
    },
    'chat.params': async ({ sessionID, model, message, agent }, params) => {
      const estimate = estimates.get(sessionID);
      if (!estimate || estimate.userId !== message.id || estimate.agent !== agent) return;
      if (
        model.providerID === 'openai' &&
        model.api.npm === '@ai-sdk/openai' &&
        params.options.promptCacheKey === undefined
      ) {
        params.options.promptCacheKey = createHash('sha256').update('aw:').update(sessionID).digest('hex');
      }
      const { systemHash, toolsHash, historyPrefixHash } = estimate;
      const current = { model: estimate.model, systemHash, toolsHash, anchor: estimate.receipt.anchor };
      const formatBytes = 'format' in message && message.format ? bytes(message.format) : 0;
      const reserve = compactionBudget(model.limit.context, params.maxOutputTokens ?? model.limit.output).outputReserve;
      const limit = modelInputBudget(model.limit, reserve);
      const data = breakdown(estimate, formatBytes, reserve);
      const result: { blocked: boolean } = await post('budget', {
        ...data,
        systemHash,
        toolsHash,
        historyPrefixHash,
        cacheMissReason: change(estimate.confirmed, current, compacted.has(sessionID)),
        sessionId: sessionID,
        limit,
        overBudgetWarning: limit !== null && data.after > limit,
      });
      if (result.blocked) throw new Error('AW context budget exceeded');
      estimate.confirmed = current;
      compacted.delete(sessionID);
    },
  };
}
