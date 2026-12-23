import type { ProjectionReceipt } from '@aw/shared';
import {
  billedInput,
  bytes,
  type Compaction,
  calibrate,
  compactionBudget,
  DEFAULT_BYTES_PER_TOKEN,
  filterCompacted,
  historySize,
  type Messages,
  modelInputBudget,
  projectWindow,
  requestRecallTool,
  type Sample,
} from '@aw/shared/context';
import type { Hooks, PluginInput } from '@opencode-ai/plugin';

type Size = ReturnType<typeof historySize>;
type Scope = {
  enabled: boolean;
  managed?: boolean;
  native?: boolean;
  resuming?: boolean;
  kind?: 'attempt' | 'assistant';
  ownerId?: string | null;
  toolBytes?: number;
  recallTool?: string;
  compaction?: Compaction;
};
type Estimate = {
  receipt: ProjectionReceipt;
  userId: string;
  agent: string;
  ownerId: string;
  before: Size;
  after: Size;
  system: number;
  toolBytes: number;
  externalTokens: number;
  ratio: number;
  calibrated: boolean;
  model: string;
  lastReply?: string;
  sentBytes?: number;
  usable: number;
  previousBill?: Sample;
  cacheRead: number;
};

function measurement(previous: Estimate | undefined, messages: Messages, external: number, toolBytes: number) {
  let ratio = previous?.ratio ?? DEFAULT_BYTES_PER_TOKEN;
  let calibrated = previous?.calibrated ?? false;
  let externalTokens = previous?.externalTokens ?? Math.ceil((external * toolBytes) / DEFAULT_BYTES_PER_TOKEN);
  let previousBill = previous?.previousBill;
  let lastReply = previous?.lastReply;
  let cacheRead = previous?.cacheRead ?? 0;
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
    if (used) {
      const sample = { bytes: previous.sentBytes, tokens: used - previous.after.media };
      const next = calibrate(sample, previousBill, external > 0);
      if (next !== undefined) {
        ratio = next;
        calibrated = true;
      }
      if (external && (!previousBill || next !== undefined))
        externalTokens = Math.max(0, Math.round(sample.tokens - sample.bytes / ratio));
      previousBill = sample;
      cacheRead = reply.tokens.cache.read;
      lastReply = reply.id;
    }
  }
  return {
    ratio,
    calibrated,
    externalTokens,
    cacheRead,
    ...(lastReply && { lastReply }),
    ...(previousBill && { previousBill }),
  };
}

function breakdown(estimate: Estimate, nativeBytes: number, formatBytes: number, outputReserve: number) {
  const { system, toolBytes, ratio, externalTokens, calibrated, cacheRead, receipt, ownerId, model } = estimate;
  const tokens = (value: number) => Math.ceil(value / ratio);
  const systemTokens = tokens(system + formatBytes);
  const toolTokens = tokens(toolBytes + nativeBytes);
  const total = (size: Size) =>
    systemTokens +
    toolTokens +
    tokens(size.dialogue) +
    tokens(size.toolOutput) +
    tokens(size.summary) +
    size.media +
    externalTokens;
  estimate.sentBytes = system + formatBytes + toolBytes + nativeBytes + estimate.after.text;
  return {
    ownerId,
    model,
    receipt,
    systemTokens,
    toolTokens,
    dialogueTokens: tokens(estimate.after.dialogue),
    toolOutputTokens: tokens(estimate.after.toolOutput),
    summaryTokens: tokens(estimate.after.summary),
    mediaTokens: estimate.after.media,
    externalTokens,
    outputReserve,
    bytesPerToken: ratio,
    calibrated,
    cacheRead,
    before: total(estimate.before),
    after: total(estimate.after),
  };
}

function contextBridge(ctx: PluginInput, api: string, token: string) {
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const directory = ctx.directory;

  async function scope(sessionId?: string): Promise<Scope> {
    const url = new URL('scope', api);
    url.searchParams.set('directory', directory);
    if (sessionId) url.searchParams.set('sessionId', sessionId);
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

  return { scope, post, windowFor, automatic: false, estimates: new Map<string, Estimate>() };
}
type ContextBridge = ReturnType<typeof contextBridge>;

// V1 持有数组引用。完整投影准备就绪后再原地替换，不触碰原消息对象。
function replaceWindow(messages: Messages, projected: Messages) {
  if (projected === messages) return;
  Object.assign(messages, projected);
  messages.length = projected.length;
}

async function transform(
  messages: Messages,
  { scope, post, windowFor, automatic, estimates }: ContextBridge,
  externalServers: number,
) {
  const user = messages.findLast((m) => m.info.role === 'user')?.info;
  if (user?.role !== 'user') return;
  const sessionId = user.sessionID;
  const state = await scope(sessionId);
  const { ownerId, kind, toolBytes = 0, recallTool, compaction } = state;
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
  const model = `${user.model.providerID}/${user.model.modelID}`;
  const prior = estimates.get(sessionId);
  const previous = prior?.model === model ? prior : undefined;
  const usable = previous?.userId === user.id ? previous.usable : await windowFor(user.model);
  const tool = requestRecallTool(recallTool, user.tools);
  const sample = measurement(previous, messages, externalServers, toolBytes);
  const sent =
    previous && sample.lastReply !== previous.lastReply
      ? { anchor: previous.receipt.anchor, size: previous.after, ratio: sample.ratio }
      : undefined;
  const project = (boundary?: Compaction) => projectWindow(messages, enabled ? usable : Infinity, tool, boundary, sent);
  let view = project(compaction);
  // 恢复后的首个请求仍做裁剪和计量，避免因估算偏大在发出前反复交接。
  if (enabled && view.overflow && !state.resuming) {
    const next = await post<Compaction>('compact', { sessionId, ownerId, model });
    view = project(next);
  }
  estimates.set(sessionId, {
    ...sample,
    model,
    usable,
    userId: user.id,
    agent: user.agent,
    ownerId,
    toolBytes,
    receipt: view.receipt,
    before: historySize(messages),
    after: historySize(view.projected),
    system: 0,
  });
  replaceWindow(messages, view.projected);
}

export function contextHooks(ctx: PluginInput, api: string, token: string): Hooks {
  const bridge = contextBridge(ctx, api, token);
  const { estimates, scope, post } = bridge;
  let managed = false;
  let externalServers = 0;
  return {
    event: async ({ event }) => {
      if (event.type === 'session.compacted') estimates.delete(event.properties.sessionID);
      if (event.type === 'session.deleted') estimates.delete(event.properties.info.id);
    },
    config: async (cfg) => {
      const config = await scope();
      managed = !!config.managed;
      bridge.automatic = config.enabled;
      if (!config.enabled) return;
      externalServers = Object.entries(cfg.mcp ?? {}).filter(
        ([name, server]) => !['agent-workflow', 'agent-workflow-app'].includes(name) && server.enabled !== false,
      ).length;
      Object.assign(cfg, {
        compaction: {
          ...('compaction' in cfg && typeof cfg.compaction === 'object' ? cfg.compaction : {}),
          auto: false,
          prune: false,
        },
      });
    },
    'experimental.chat.messages.transform': async (_, { messages }) => {
      if (managed) await transform(messages, bridge, externalServers);
    },
    'experimental.chat.system.transform': async ({ sessionID }, { system }) => {
      const estimate = sessionID && estimates.get(sessionID);
      if (estimate) estimate.system = bytes(system);
    },
    'chat.params': async ({ sessionID, model, message, agent }, params) => {
      const estimate = estimates.get(sessionID);
      if (!estimate || estimate.userId !== message.id || estimate.agent !== agent) return;
      const tools = await ctx.client.tool.list({
        query: { directory: ctx.directory, provider: model.providerID, model: model.id },
        throwOnError: true,
      });
      const formatBytes = 'format' in message && message.format ? bytes(message.format) : 0;
      const reserve = compactionBudget(model.limit.context, params.maxOutputTokens ?? model.limit.output).outputReserve;
      const limit = modelInputBudget(model.limit, reserve);
      const data = breakdown(estimate, bytes(tools.data), formatBytes, reserve);
      const result: { blocked: boolean } = await post('budget', {
        ...data,
        sessionId: sessionID,
        limit,
        overBudgetWarning: limit !== null && data.after > limit,
      });
      if (result.blocked) throw new Error('AW context budget exceeded');
    },
  };
}
