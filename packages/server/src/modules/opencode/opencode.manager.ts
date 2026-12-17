import { aborted } from 'node:util';
import {
  AppError,
  type ContextBudgetSnapshot,
  ErrorCode,
  OPENCODE_CONTEXT_AGENT,
  type ProjectionReceipt,
  ServerEventType,
  type SummaryAudit,
} from '@aw/shared';
import {
  activeWindow,
  checkpoint,
  closedThrough,
  DEFAULT_BYTES_PER_TOKEN,
  type Messages,
  revision,
  SOFT_BUDGET_RATIO,
  unconfirmedWrite,
  verifyPrefix,
  WARM_RATIO,
  windowMargin,
} from '@aw/shared/context';
import type { Clock } from '../../core/clock.ts';
import type { Db } from '../../core/db/database.ts';
import type { EventBus } from '../../core/event-bus.ts';
import type { Logger } from '../../core/logger.ts';
import type { ModelSlots } from '../model-slots/index.ts';
import type { SettingsService } from '../settings/index.ts';
import { type OpencodeClient, parseModelRef } from './opencode.client.ts';
import { type ContextOwner, ownerLog, recallToolName } from './opencode.context-owner.ts';
import { type SessionDispatcher, SessionPurpose } from './opencode.dispatch.ts';
import { createSummaryStore, type Owner } from './opencode.manager-store.ts';
import { sourcePolicy } from './opencode.source-policy.ts';
import { instruction, material, roll } from './opencode.summary-source.ts';
import { type Bound, digest, type WindowStore } from './opencode.window-store.ts';

type Services = {
  windows: WindowStore;
  userInputs(id: string): string[];
  db: Db;
  clock: Clock;
  log: Logger;
  opencode: OpencodeClient;
  sessions: SessionDispatcher;
  settings: SettingsService;
  slots: ModelSlots;
  events: EventBus;
  ownerSignal(owner: ContextOwner, sessionId: string): AbortSignal | undefined;
  state(
    id: string,
    sessionId: string,
  ): { busy: boolean; signal?: AbortSignal | undefined; directory: string } | undefined;
  changed(id: string): void;
  current(owner: Owner): boolean;
};
type Proposal = { through: number; digest: string; parent: number; epoch: string };
type Job = {
  bound: Bound;
  primary: string;
  reason: 'manual' | 'overflow' | 'auto' | 'warm';
  proposal?: Proposal;
  parentSignal?: AbortSignal;
  signal?: AbortSignal | undefined;
};
const conflict = (message: string) => new AppError(ErrorCode.AttemptContextBudget, message);
function agentOf(history: Messages) {
  const user = history.findLast((m) => m.info.role === 'user')?.info;
  return user?.role === 'user' ? user.agent : undefined;
}

export function createAssistantManager(deps: Services) {
  const { db, clock, settings, opencode, events, slots, windows } = deps;
  const store = createSummaryStore(db, clock, deps.current);
  const preference = () => settings.get('ai.contextSummaryModel');
  const enabled = () => settings.get('ai.contextEngine');
  const queued = new Map<string, Job>();
  const running = new Map<string, { job: Job; stop: AbortController; done: Promise<void> }>();
  let closed = false;

  async function read(bound: Bound, agent?: string, history?: Messages) {
    const saved = windows.read(bound);
    const { checkpoint: prior, summary } = saved;
    if (!prior || !summary) return saved;
    if (
      (history && !verifyPrefix(history, prior, digest)) ||
      digest((await sourcePolicy(opencode, bound, agent)).scope(summary.access.tools)) !== summary.access.digest
    )
      return { ...saved, checkpoint: undefined, summary: undefined, reset: true };
    return saved;
  }
  function record({ sessionId, owner }: Bound, audit: Parameters<typeof store.record>[1]) {
    if (!closed && owner.kind === 'assistant' && !owner.temporary)
      store.record({ sessionId, conversationId: owner.id }, audit);
  }

  async function generate(job: Job, stop: AbortSignal) {
    const { bound, reason, proposal, primary, parentSignal } = job;
    const { sessionId, owner, directory } = bound;
    const model = preference() ?? primary;
    const start = clock.now();
    const usage: Partial<SummaryAudit> = {};
    const audit = (status: SummaryAudit['status'], why: string | null = null) =>
      record(bound, { status, model, reason: why, ...usage, elapsedMs: clock.now() - start });
    const signal = AbortSignal.any([
      stop,
      AbortSignal.timeout(60000),
      ...(job.signal ? [job.signal] : []),
      ...(parentSignal ? [parentSignal] : []),
    ]);
    const history = async () => activeWindow(await opencode.sessionMessages({ sessionId, directory, signal }));
    const ensureCurrent = () => {
      signal.throwIfAborted();
      if (
        !enabled() ||
        windows.bind(owner, bound).epoch !== bound.epoch ||
        (parentSignal && deps.ownerSignal(owner, sessionId) !== parentSignal)
      )
        throw conflict('scope_changed');
    };
    try {
      ensureCurrent();
      const initial = await history();
      const agent = agentOf(initial);
      const { checkpoint: prior, summary, generation, reset, recovery } = await read(bound, agent, initial);
      const users = new Set(
        owner.kind === 'assistant'
          ? deps.userInputs(owner.id)
          : initial.filter((m) => m.info.role === 'user').map((m) => m.info.id),
      );
      const end = proposal?.through ?? closedThrough(initial, true, prior?.through);
      const plan = checkpoint(initial, end, users, digest, generation, prior);
      if (
        proposal &&
        (proposal.epoch !== bound.epoch || generation !== proposal.parent || plan?.state.digest !== proposal.digest)
      )
        throw conflict('source_changed');
      const previous = reason === 'overflow' ? windows.latest(sessionId, true) : undefined;
      if (reason === 'overflow') {
        if (!previous || recovery?.intent === previous.window.intent) throw conflict('unsafe_replay');
        // 只重发本次意图。原始动作仍在物理会话中，累计回执包含其他工作，不能据此阻断。
        const start = initial.findLastIndex((m) => m.info.id === previous.window.intent);
        for (const row of initial.slice(start + 1)) {
          if (
            row.parts.some(
              (p) =>
                p.type === 'tool' &&
                (p.state.status === 'pending' || p.state.status === 'running' || unconfirmedWrite(p)),
            )
          )
            throw conflict('unsafe_replay');
        }
      }
      const resume = previous
        ? { intent: previous.window.intent, smallerThan: previous.after, used: false }
        : undefined;
      if (!plan) {
        if (resume) db.transaction(() => windows.commit(bound, generation, reset, undefined, undefined, resume));
        return audit('rejected', 'no_new_history');
      }
      const { state } = plan;
      usage.first = state.first;
      usage.last = state.last;
      const catalog = await opencode.listModels(directory, signal);
      const target = catalog.available.find((m) => m.providerId + '/' + m.modelId === model);
      if (!target?.inputBudget) throw conflict('model_unavailable');
      const crossProvider = target.providerId !== parseModelRef(primary).providerId;
      if (
        crossProvider &&
        !(await opencode.listModels(undefined, signal)).available.some((m) => m.providerId + '/' + m.modelId === model)
      )
        throw conflict('destination_not_allowed');
      const permit = await sourcePolicy(opencode, bound, agent, signal);
      const groups = material(initial.slice(prior?.through ?? 0, end), users, permit, crossProvider);
      const tail = initial.slice(end);
      const recent = material(tail, users, permit, crossProvider);
      const seen = new Set(recent.flat().map((p) => p.messageId));
      const versions = tail.flatMap((row, i) =>
        seen.has(row.info.id) ? [{ seq: end + i + 1, digest: revision(row, digest) }] : [],
      );
      // 管理员同样通过最终请求闸门。按其净输入和安全量分段，另留原生模板空间。
      const max = Math.floor(target.inputBudget * SOFT_BUDGET_RATIO);
      const capacity = (max - windowMargin(max) - 2048) * DEFAULT_BYTES_PER_TOKEN - Buffer.byteLength(instruction);
      ensureCurrent();
      audit('generating');
      const { summaryText, usedRecent } = await roll(groups, recent, summary?.summaryText, capacity, async (text) => {
        ensureCurrent();
        return deps.sessions.call(
          {
            purpose: SessionPurpose.ContextSummary,
            title: 'Context manager',
            sourceSessionId: sessionId,
            sourceDirectory: directory,
            model,
            requireGlobalProvider: crossProvider,
            signal,
            ...(parentSignal && { parentSignal }),
          },
          async (worker) => {
            const reply = opencode.promptDocument({
              ...worker,
              agent: OPENCODE_CONTEXT_AGENT,
              model: parseModelRef(model),
              system: instruction,
              text,
              onUsage: (tokens, cost, finish) => {
                usage.inputTokens = (usage.inputTokens ?? 0) + tokens.input;
                usage.outputTokens = (usage.outputTokens ?? 0) + tokens.output;
                // 任一段未报告缓存，本次交接的缓存总量就未知。
                if (tokens.cache && usage.cacheRead !== null) {
                  usage.cacheRead = (usage.cacheRead ?? 0) + tokens.cache.read;
                  usage.cacheWrite = (usage.cacheWrite ?? 0) + tokens.cache.write;
                } else {
                  usage.cacheRead = usage.cacheWrite = null;
                }
                usage.cost = (usage.cost ?? 0) + cost;
                deps.log.info(
                  { sessionId, ...ownerLog(owner), workerSessionId: worker.sessionId, tokens, cost },
                  'context summary usage',
                );
                if (finish !== 'stop') throw conflict('incomplete_response');
              },
            });
            const response = await Promise.race([reply, aborted(worker.signal, reply)]);
            worker.signal.throwIfAborted();
            if (!response) throw conflict('invalid_summary');
            return response;
          },
        );
      });
      audit('generated');
      if (usedRecent) state.recent = versions;
      const tools = [
        ...new Set([
          recallToolName(owner.kind),
          ...(summary?.access.tools ?? []),
          ...groups.concat(usedRecent ? recent : []).flatMap((group) => group.flatMap((p) => (p.tool ? [p.tool] : []))),
        ]),
      ];
      const access = { tools, digest: digest(permit.scope(tools)) };
      if (!verifyPrefix(await history(), state, digest)) throw conflict('source_changed');
      if (access.digest !== digest((await sourcePolicy(opencode, bound, agent, signal)).scope(tools)))
        throw conflict('scope_changed');
      ensureCurrent();
      db.transaction(() => {
        windows.commit(bound, generation, reset, plan, { model, summaryText, access }, resume);
        record(bound, { status: 'committed', reason, model, first: state.first, last: state.last });
      });
    } catch (error) {
      const why = signal.aborted
        ? signal.reason?.name === 'TimeoutError'
          ? 'timeout'
          : 'cancelled'
        : error instanceof AppError && error.code === ErrorCode.AttemptContextBudget
          ? error.message
          : error instanceof AppError && error.code === ErrorCode.AssistantModelUnavailable
            ? 'destination_not_allowed'
            : 'generation_failed';
      audit(
        ['cancelled', 'scope_changed', 'source_changed'].includes(why)
          ? 'invalidated'
          : ['model_unavailable', 'destination_not_allowed', 'invalid_summary', 'incomplete_response'].includes(why)
            ? 'rejected'
            : 'failed',
        why,
      );
      if (error instanceof AppError) throw error;
      throw conflict(why);
    }
  }

  function run(job: Job) {
    const { sessionId } = job.bound;
    const pending = running.get(sessionId);
    if (pending) return pending.done;
    queued.delete(sessionId);
    const stop = new AbortController();
    const done = generate(job, stop.signal).finally(() => {
      running.delete(sessionId);
      if (!closed && job.reason === 'warm') deps.changed(job.bound.owner.id);
    });
    running.set(sessionId, { job, stop, done });
    return done;
  }
  function wake() {
    if (closed || !slots.isFree()) return;
    for (const [sessionId, job] of queued) {
      const current = deps.state(job.bound.owner.id, sessionId);
      if (!current || job.signal?.aborted || job.signal !== current.signal) {
        queued.delete(sessionId);
        record(job.bound, { status: 'invalidated', model: preference() ?? job.primary, reason: 'scope_changed' });
        continue;
      }
      if (current.busy) continue;
      void run(job).catch(() => deps.log.warn({ sessionId }, 'background context handoff failed'));
      break;
    }
  }
  function cancel({ sessionId }: { sessionId: string }, reason: string) {
    const job = queued.get(sessionId);
    if (job) record(job.bound, { status: 'invalidated', reason, model: preference() ?? job.primary });
    queued.delete(sessionId);
    running.get(sessionId)?.stop.abort(reason);
  }
  const release = slots.onAvailable(wake);
  const changes = events.subscribe((event) => {
    if (
      event.type === ServerEventType.SettingsUpdated &&
      event.data.keys.some((k) => ['ai.contextEngine', 'ai.contextSummaryModel', 'ai.defaultModel'].includes(k))
    ) {
      for (const sessionId of [...queued.keys(), ...running.keys()]) cancel({ sessionId }, 'settings_changed');
    }
    if (event.type === ServerEventType.AssistantUpdated && !event.data.busy) wake();
    if (event.type === ServerEventType.ModelSlotsUpdated && event.data.queued)
      for (const active of running.values()) if (active.job.reason === 'warm') active.stop.abort('foreground');
  });
  return {
    read,
    cancel,
    async handoff(bound: Bound, primary: string, proposal: Proposal, signal: AbortSignal) {
      const parentSignal = deps.ownerSignal(bound.owner, bound.sessionId);
      if (!parentSignal) throw conflict('scope_changed');
      await run({
        bound,
        primary,
        proposal,
        parentSignal,
        signal,
        reason: windows.read(bound).manual ? 'manual' : 'auto',
      });
      const { checkpoint: state, summary } = windows.read(bound);
      if (!summary || state?.digest !== proposal.digest) throw conflict('source_changed');
      return { summaryText: summary.summaryText, state };
    },
    received(bound: Bound, data: ContextBudgetSnapshot, receipt: ProjectionReceipt) {
      const { sessionId, owner } = bound;
      const w = data.window;
      if (!w) return;
      // 每次发送都留回执，只为一代交接记录一次采用，保留此前的生成用量。
      if (receipt.appliedDigest && windows.firstUse(sessionId, w.generation, w.requestId)) {
        const current = windows.read(bound);
        if (!current.summary || current.checkpoint?.generation !== w.generation) return;
        record(bound, {
          status: 'applied',
          model: current.summary.model,
          before: data.before,
          after: data.after,
          first: w.first,
          last: w.last,
        });
      }
      if (!enabled() || owner.kind !== 'assistant' || owner.temporary) return;
      if (w.band !== 'warm' || !data.limit || data.after + w.margin < data.limit * WARM_RATIO) {
        queued.delete(sessionId);
        return;
      }
      const signal = deps.state(owner.id, sessionId)?.signal;
      if (!signal || signal.aborted) return;
      if (!queued.has(sessionId)) record(bound, { status: 'queued', model: preference() ?? data.model });
      queued.set(sessionId, { bound, primary: data.model, reason: 'warm', signal });
    },
    queueManual(conversationId: string, sessionId: string, directory: string) {
      if (!running.has(sessionId))
        windows.queue(windows.bind({ kind: 'assistant', id: conversationId, taskId: null }, { sessionId, directory }));
    },
    async recover(bound: Bound, signal: AbortSignal) {
      const primary = windows.latest(bound.sessionId, true)?.model;
      if (!primary) throw conflict('unsafe_replay');
      await run({ bound, reason: 'overflow', primary, parentSignal: signal });
    },
    async compact(
      conversationId: string,
      input: Parameters<OpencodeClient['summarizeSession']>[0],
      reason: 'manual' | 'overflow',
    ) {
      const { sessionId, signal } = input;
      const model = input.model.providerId + '/' + input.model.modelId;
      if (enabled()) {
        const bound = windows.bind({ kind: 'assistant', id: conversationId, taskId: null }, input);
        return run({
          bound,
          reason,
          primary: model,
          signal,
          ...(reason === 'overflow' && signal && { parentSignal: signal }),
        });
      }
      const owner = { conversationId, sessionId };
      cancel(owner, 'native');
      const release = slots.holdImmediate();
      if (!release) throw new AppError(ErrorCode.ModelSlotsFull, 'Manual compaction needs a free slot');
      try {
        await opencode.summarizeSession(input);
        windows.forget(sessionId);
        store.record(owner, { status: 'native', model, reason });
      } catch (error) {
        store.record(owner, { status: 'failed', model, reason });
        throw error;
      } finally {
        release();
      }
    },
    status(owner: Owner, applied: boolean, model: string | null) {
      const base = store.status(owner, enabled(), preference(), applied, model, settings.get('network.offline'));
      const initial = deps.state(owner.conversationId, owner.sessionId);
      if (!enabled() || !initial) return base;
      const { sessionId, conversationId } = owner;
      const bound = deps.windows.bind(
        { kind: 'assistant', id: conversationId, taskId: null },
        { sessionId, directory: initial.directory },
      );
      const { manual, checkpoint: saved, generation, reset } = deps.windows.read(bound);
      const latest = deps.windows.latest(sessionId);
      const sent = deps.windows.latest(sessionId, true);
      if (!manual && !running.has(sessionId) && !saved && !reset && !latest?.blocked) return base;
      const used = applied && !!saved && sent?.window.generation === saved.generation;
      const stage =
        reset || (saved && !model)
          ? 'invalidated'
          : manual || running.has(sessionId)
            ? 'building'
            : latest?.blocked
              ? 'blocked'
              : used
                ? 'applied'
                : 'committed';
      base.checkpoint = {
        generation,
        through: saved?.through ?? 0,
        parts: saved?.parts ?? 0,
        first: saved?.first ?? null,
        last: saved?.last ?? null,
        stage,
        reason: reset
          ? 'scope_changed'
          : (latest?.window.reason ?? (base.events[0]?.reason === 'no_new_history' ? 'no_new_history' : null)),
        requestId: used ? (sent?.window.requestId ?? null) : null,
        writes: saved?.writes ?? 0,
        unknown: saved?.unknown ?? 0,
      };

      return base;
    },
    close() {
      closed = true;
      changes();
      release();
      queued.clear();
      for (const active of running.values()) active.stop.abort('closing');
    },
  };
}
export type AssistantManager = ReturnType<typeof createAssistantManager>;
