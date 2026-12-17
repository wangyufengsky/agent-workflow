import { randomUUID } from 'node:crypto';
import type { ContextBudgetSnapshot } from '@aw/shared';
import {
  CHECKPOINT_VERSION,
  DEFAULT_BYTES_PER_TOKEN,
  type Messages,
  modelInputBudget,
  writeAction,
} from '@aw/shared/context';
import type { Hooks, PluginInput } from '@opencode-ai/plugin';
import { actionKey, recordedWrite } from './progress.ts';
import { guardRequest, installTransport, WindowError } from './transport.ts';
import { historyForModel, planWindow, sourceChanged, validateWindow, type WindowScope } from './window.ts';
import { hash, object, readWire } from './wire.ts';

export { historyBytes } from '@aw/shared/context';

type Scope = WindowScope & { ownerId?: string };
type Handoff = { state: NonNullable<WindowScope['checkpoint']>; summaryText: string };
type Step = {
  messages: Messages;
  userId: string;
  agent: string;
  scope: Scope;
  watch: { stale: boolean };
  reserve?: number;
  handoff?: Handoff;
  retryOf?: string;
  dispatch?: { requestId: string; tools: Set<string>; actions: Set<string> };
};
function handoffResponse(value: unknown): value is Handoff {
  return (
    object(value) &&
    object(value.state) &&
    value.state.version === CHECKPOINT_VERSION &&
    typeof value.summaryText === 'string'
  );
}
function responseScope(value: unknown): value is Scope {
  return (
    object(value) &&
    value.version === 2 &&
    typeof value.epoch === 'string' &&
    typeof value.intent === 'string' &&
    Number.isSafeInteger(value.generation) &&
    (value.checkpoint === undefined ||
      (object(value.checkpoint) &&
        value.checkpoint.version === CHECKPOINT_VERSION &&
        Array.isArray(value.checkpoint.actions)))
  );
}
export function contextHooks(ctx: PluginInput, api: string, token: string): Hooks {
  let managed = false;
  const instance = randomUUID();
  const readiness = (active: boolean) =>
    request('ready', undefined, { directory: ctx.directory, version: 2, id: instance, active });
  let applyPolicy: (() => Promise<void>) | undefined;
  const steps = new Map<string, Step>();
  // 已校验前缀仅缓存坐标。只有修改、删除既有内容才失效，追加新一轮无需重新扫描原文。
  const verified = new Map<string, { digest: string; ids: Set<string> }>();
  const reading = new Map<string, { stale: boolean; messages: Messages }>();
  const headers = { authorization: 'Bearer ' + token, 'content-type': 'application/json' };
  const tickets = new Map<string, () => boolean>();
  async function request(path: string, params?: Record<string, string>, body?: unknown, signal?: AbortSignal | null) {
    const url = new URL(path, api);
    url.searchParams.set('directory', ctx.directory);
    for (const [k, v] of Object.entries(params ?? {})) url.searchParams.set(k, v);
    const res = await fetch(url, {
      headers,
      ...(signal && { signal }),
      ...(body !== undefined && { method: 'POST', body: JSON.stringify(body) }),
    });
    // OC1 从响应正文识别可重试的提供方错误。内部状态码留在 AW 日志，不能触发再次采样。
    if (!res.ok) throw new WindowError('bridge ' + path + ' rejected');
    return res.json();
  }
  function forget(id: string) {
    tickets.get(id)?.();
    tickets.delete(id);
    steps.delete(id);
    reading.delete(id);
  }
  return {
    dispose: async () => {
      for (const id of tickets.keys()) forget(id);
      steps.clear();
      reading.clear();
      verified.clear();
      if (applyPolicy) await readiness(false).catch(() => undefined);
    },
    event: async ({ event }) => {
      if (event.type === 'session.compacted' || event.type === 'session.idle') forget(event.properties.sessionID);
      // HTTP 200 后的流仍可能拒绝请求。只有 OC1 明确重发且尚未开始工具执行，才能接替这次发送。
      if (event.type === 'session.status' && event.properties.status.type === 'retry') {
        const id = event.properties.sessionID;
        const step = steps.get(id);
        if (step?.dispatch && reading.get(id) === step.watch) {
          step.retryOf = step.dispatch.requestId;
          delete step.dispatch;
        }
      }
      if (event.type === 'session.deleted') {
        forget(event.properties.info.id);
        verified.delete(event.properties.info.id);
      }
      if (
        event.type === 'message.removed' ||
        event.type === 'message.part.removed' ||
        event.type === 'session.compacted'
      ) {
        const id = event.properties.sessionID;
        verified.delete(id);
        const watch = reading.get(id);
        if (watch) watch.stale = true;
      }
      if (event.type === 'message.part.updated' || event.type === 'message.updated') {
        const row = event.type === 'message.part.updated' ? event.properties.part : event.properties.info;
        const id = 'messageID' in row ? row.messageID : row.id;
        if (verified.get(row.sessionID)?.ids.has(id)) verified.delete(row.sessionID);
        const watch = reading.get(row.sessionID);
        const message = watch?.messages.find((m) => m.info.id === id);
        if (watch && message && sourceChanged(message, row)) watch.stale = true;
      }
    },
    config: async (cfg) => {
      const prior = 'compaction' in cfg && object(cfg.compaction) ? cfg.compaction : {};
      const explicit = 'compaction' in cfg;
      applyPolicy = async () => {
        const policy = await request('policy');
        if (!object(policy) || policy.version !== 2 || typeof policy.enabled !== 'boolean')
          throw new WindowError('unsupported AW protection protocol');
        // auto/prune 属于目录，同目录其他会话的开关变动不能撤掉在途工具步的发送闸门。
        managed =
          policy.enabled || (prior.auto === false && prior.prune === false) || steps.size > 0 || reading.size > 0;
        if (managed) Object.assign(cfg, { compaction: { ...prior, auto: false, prune: false } });
        else if (explicit) Object.assign(cfg, { compaction: prior });
        else Reflect.deleteProperty(cfg, 'compaction');
      };
      installTransport();
      await applyPolicy();
      const result = await readiness(true);
      if (!object(result) || result.accepted !== true || result.version !== 2)
        throw new WindowError('context handshake failed');
    },
    'chat.message': async ({ sessionID }) => {
      forget(sessionID);
      await applyPolicy?.();
    },
    'experimental.session.compacting': async () => {
      // 1.19.0 手动原生压缩不触发 chat.message。必须在它选择的历史进入 transform 前交接。
      await applyPolicy?.();
      if (managed) throw new WindowError('Native compaction unavailable while AW protection is active');
    },
    'experimental.chat.messages.transform': async (_, { messages }) => {
      if (!managed) return;
      const user = messages.findLast((m) => m.info.role === 'user')?.info;
      if (user?.role !== 'user' || messages.some((m) => m.info.sessionID !== user.sessionID))
        throw new WindowError('invalid session source');
      const source = messages.slice();
      const watch = { messages: source, stale: false };
      reading.set(user.sessionID, watch);

      const scope = await request('window', {
        sessionId: user.sessionID,
        userId: user.id,
        agent: user.agent,
      });
      if (!responseScope(scope)) throw new WindowError('window verification unavailable');
      if (watch.stale || reading.get(user.sessionID) !== watch)
        throw new WindowError('session changed during transform');
      if (scope.ownerId && !Array.isArray(scope.permittedTools)) throw new WindowError('missing owner tool scope');
      const current = validateWindow(source, scope, verified.get(user.sessionID)?.digest);
      steps.set(user.sessionID, { messages: source, userId: user.id, agent: user.agent, scope: current, watch });
      const kept = historyForModel(source, current);
      Object.assign(messages, kept);
      messages.length = kept.length;
    },
    'tool.execute.before': async ({ tool, sessionID }, { args }) => {
      if (!managed && !steps.has(sessionID)) return;
      const step = steps.get(sessionID);
      const active = step?.dispatch;
      if (!step) throw new WindowError('Expired turn. Resume the original task first.');
      if (!active) throw new WindowError('Missing dispatch receipt. Check the session before continuing.');
      reading.delete(sessionID);
      if (!active.tools.has(tool))
        throw new WindowError('Tool not loaded for this request. Discover and load it first.');
      const { scope, messages, userId } = step;
      if (scope.ownerId) {
        const allowed = await request('authorize', undefined, {
          requestId: active.requestId,
          sessionId: sessionID,
          directory: ctx.directory,
          tool,
        });
        if (!object(allowed) || !allowed.permitted) throw new WindowError('Tool no longer available for this request');
      }
      if (!writeAction(tool, args)) return;
      const key = actionKey(tool, args);
      const recovery = scope.intent !== userId || scope.reason === 'overflow' || !!scope.progress?.recovered;
      const settled = scope.checkpoint?.unknown ? 0 : (scope.checkpoint?.through ?? 0);
      if (recordedWrite(messages, scope.intent, tool, key, recovery, settled))
        throw new WindowError('Earlier action already recorded. Verify the outcome instead of repeating the action.');
      if (active.actions.has(key)) throw new WindowError('Duplicate action in this tool batch');
      active.actions.add(key);
    },
    'chat.params': async ({ sessionID, message, agent, model }, params) => {
      if (!managed && !steps.has(sessionID)) return;
      const step = steps.get(sessionID);
      if (step && step.userId === message.id && step.agent === agent)
        step.reserve = params.maxOutputTokens ?? model.limit.output;
    },
    'chat.headers': async ({ sessionID, model, message, agent }, output) => {
      if (!managed && !steps.has(sessionID)) return;
      const step = steps.get(sessionID);
      const current = step?.userId === message.id && step.agent === agent ? step : undefined;
      // 标题由 OpenCode 直接发起，正文必须有同一轮的消息变换凭据。
      if (!current && agent !== 'title') throw new WindowError('missing session transform');
      function verifySource() {
        if (
          current &&
          (steps.get(sessionID) !== current || current.watch.stale || reading.get(sessionID) !== current.watch)
        )
          throw new WindowError('session changed before dispatch');
      }
      const scope: Scope = current?.scope ?? { epoch: 'internal', generation: 0, intent: message.id };
      const source = current?.messages ?? [];
      const requestId = randomUUID();
      const dispose = guardRequest(output.headers, async (raw, signal) => {
        signal?.throwIfAborted();
        verifySource();
        if (current?.dispatch) throw new WindowError('Step already dispatched');
        const wire = readWire(raw);
        const reserve = current?.reserve ?? model.limit.output;
        const limit = modelInputBudget(model.limit, reserve);
        const route = hash([model.providerID, model.id, model.api, wire.key, reserve, DEFAULT_BYTES_PER_TOKEN]);
        const { advance, finish } = planWindow(wire, source, scope, limit ?? 0, requestId, route);
        if (advance && !current?.handoff) {
          if (!current?.scope.ownerId) throw new WindowError('No owner for managed history');
          const result = await request(
            'handoff',
            undefined,
            {
              directory: ctx.directory,
              sessionId: sessionID,
              primary: model.providerID + '/' + model.id,
              ...advance,
              parent: scope.generation,
              epoch: scope.epoch,
            },
            signal,
          );
          verifySource();
          if (!handoffResponse(result)) throw new WindowError('invalid handoff response');
          current.handoff = result;
        }
        const plan = finish(advance && current?.handoff);
        const { before, after, window, receipt, body, state, tools, selected, progress } = plan;
        const budget: ContextBudgetSnapshot = {
          model: model.providerID + '/' + model.id,
          limit,
          before: before.estimate,
          after: after.estimate,
          window,
          systemTokens: after.systemTokens,
          toolTokens: after.toolTokens,
          dialogueTokens: after.dialogueTokens,
          toolOutputTokens: after.toolOutputTokens,
          summaryTokens: after.summaryTokens,
          mediaTokens: after.mediaTokens,
          externalTokens: 0,
          otherTokens: after.otherTokens,
          outputReserve: reserve,
          bytesPerToken: DEFAULT_BYTES_PER_TOKEN,
          calibrated: plan.calibrated,
          cacheRead: 0,
          overBudgetWarning: !limit || after.total > limit,
          blocked: !!window.reason,
        };
        if (scope.ownerId) {
          signal?.throwIfAborted();
          verifySource();
          const result = await request('reserve', undefined, {
            directory: ctx.directory,
            sessionId: sessionID,
            epoch: scope.epoch,
            parent: state?.generation ?? scope.generation,
            reset: !state && (scope.reset ?? false),
            progress,
            tools,
            selected,
            userId: message.id,
            retryOf: current?.retryOf,
            snapshot: { ...budget, ownerId: scope.ownerId, receipt },
          });
          if (!object(result) || result.blocked !== false)
            throw new WindowError(window.reason ?? 'owner or authorization changed');
          verifySource();
          if (state) {
            const previous = verified.get(sessionID);
            const ids = previous && previous.digest === scope.checkpoint?.digest ? previous.ids : new Set<string>();
            for (let i = ids.size; i < state.through; i++) {
              const row = source[i];
              if (row) ids.add(row.info.id);
            }
            verified.delete(sessionID);
            verified.set(sessionID, { digest: state.digest, ids });
            const oldest = verified.keys().next().value;
            if (oldest && verified.size > 32) verified.delete(oldest);
          } else verified.delete(sessionID);
        }
        verifySource();
        if (current && !scope.ownerId) reading.delete(sessionID);
        if (window.reason) throw new WindowError(window.reason);
        return {
          body: JSON.stringify(body),
          received: async (response) => {
            if (scope.ownerId) {
              const result = await request('received', undefined, {
                sessionId: sessionID,
                requestId,
                status: response.status,
              });
              if (!object(result) || result.accepted !== true) throw new WindowError('dispatch receipt unconfirmed');
            }
            if (response.ok && current) current.dispatch = { requestId, tools: new Set(selected), actions: new Set() };
          },
        };
      });
      tickets.set(sessionID, dispose);
    },
  };
}
