import { randomUUID } from 'node:crypto';
import { BuiltinRoleKey } from '@aw/builtin';
import { AppError, ErrorCode, modelEfforts, type RoleDTO, TranscriptSystemEvent } from '@aw/shared';
import {
  activeWindow,
  type Compaction,
  compactionBudget,
  estimatedTokens,
  filterCompacted,
  selectCompactionBoundary,
} from '@aw/shared/context';
import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import type { Clock } from '../../core/clock.ts';
import type { Db } from '../../core/db/database.ts';
import type { RolesService } from '../roles/index.ts';
import type { SettingsService } from '../settings/index.ts';
import { contextCompactions as table } from './context-compactions.table.ts';
import { type OpencodeClient, type OpencodeModel, parseModelRef } from './opencode.client.ts';
import { fold } from './opencode.compaction-batches.ts';
import { canUseNative, compactionReason, failureReason, summaryFailure } from './opencode.compaction-errors.ts';
import type { ContextOwner } from './opencode.context-owner.ts';
import { type SessionDispatcher, SessionPurpose } from './opencode.dispatch.ts';
import { OpencodeEventType } from './opencode.events.ts';

type Job = {
  owner: ContextOwner;
  sessionId: string;
  directory: string;
  model: string | null;
  trigger: 'auto' | 'manual';
  parentSignal?: AbortSignal;
  recovery?: boolean;
};

type Deps = {
  db: Db;
  clock: Clock;
  opencode: OpencodeClient;
  sessions: SessionDispatcher;
  roles: RolesService;
  settings: SettingsService;
  notify(owner: ContextOwner, event: TranscriptSystemEvent, detail?: string): void;
  published(owner: ContextOwner, sessionId: string): void;
};

function windowSize(spec?: OpencodeModel) {
  return compactionBudget(spec?.contextLimit, spec?.outputLimit, spec?.inputBudget).usableContext;
}

function ownerFilter(sessionId: string, owner: ContextOwner) {
  return and(
    eq(table.sessionId, sessionId),
    owner.kind === 'assistant' ? eq(table.conversationId, owner.id) : isNull(table.conversationId),
    owner.taskId === null ? isNull(table.taskId) : eq(table.taskId, owner.taskId),
  );
}

/** 重试属于压缩请求，不能把原生摘要正文或空闲事件当作任务进度。 */
function watchRetries(
  deps: Deps,
  owner: ContextOwner,
  sessionId: string,
  model: string,
  fail?: (reason: string) => void,
) {
  let retries = 0;
  let last: string | undefined;
  return deps.opencode.subscribe((event) => {
    if (event.type !== OpencodeEventType.Retry && event.type !== OpencodeEventType.Stalled) return;
    if (event.sessionId !== sessionId) return;
    const reason =
      event.type === OpencodeEventType.Stalled
        ? 'SSE read timed out'
        : compactionReason(event.message || 'Model request failed');
    // 私有会话持续重试会耗尽主任务剩余时间。原生压缩沿用 OpenCode 的重试策略。
    if (fail && ++retries > 2) return fail(reason);
    if (last === reason) return;
    last = reason;
    deps.notify(owner, TranscriptSystemEvent.Retrying, `${model} · ${reason}`);
  });
}

async function summarize(deps: Deps, job: Job, role: RoleDTO, model: string, text: string) {
  const { sessions, opencode, settings, clock } = deps;
  const stop = new AbortController();
  const seconds = settings.get('ai.compactionTimeoutSeconds');
  try {
    return await sessions.call(
      {
        purpose: SessionPurpose.ContextSummary,
        title: 'Context summary',
        sourceDirectory: job.directory,
        sourceSessionId: job.sessionId,
        model,
        signal: stop.signal,
        ...(job.parentSignal && { parentSignal: job.parentSignal }),
      },
      async (worker) => {
        const fail = (cause: string) => stop.abort(new AppError(ErrorCode.OpencodeRequestFailed, cause));
        const cancel = seconds
          ? clock.schedule(seconds * 1000, () => fail(`Context manager timed out after ${seconds}s`))
          : undefined;
        const unsubscribe = watchRetries(deps, job.owner, worker.sessionId, model, fail);
        try {
          const result = await opencode.promptDocument({
            ...worker,
            contextSummary: true,
            system: role.prompt,
            text,
            model: parseModelRef(model),
            efforts: modelEfforts(settings.getAll(), role),
          });
          worker.signal.throwIfAborted();
          if (!result.trim())
            throw new AppError(ErrorCode.OpencodeRequestFailed, 'The context manager returned an empty handoff');
          return result;
        } finally {
          cancel?.();
          unsubscribe();
        }
      },
    );
  } catch (error) {
    job.parentSignal?.throwIfAborted();
    stop.signal.throwIfAborted();
    // 旧配置可能只保存了模型名。仅把私有管理员会话的模型配置错误交回主模型。
    if (role.model && error instanceof AppError && error.code === ErrorCode.ValidationFailed)
      throw new AppError(ErrorCode.AssistantModelUnavailable, error.message);
    throw summaryFailure(error);
  }
}

async function compact(deps: Deps, job: Job, previous: Compaction | undefined) {
  const { db, opencode, settings, roles, clock, published } = deps;
  const { sessionId, directory, owner, trigger, parentSignal } = job;
  const [history, catalog] = await Promise.all([
    opencode.sessionMessages({ sessionId, directory, ...(parentSignal && { signal: parentSignal }) }),
    opencode.listModels(directory, parentSignal),
  ]);
  const sessionModel = job.model ?? settings.get('ai.defaultModel') ?? catalog.defaultModel;
  const role = roles.getByKey(BuiltinRoleKey.ContextManager);
  const model = role.model ?? sessionModel;
  if (!model) throw new AppError(ErrorCode.AssistantModelUnavailable, 'Missing context manager model');
  const spec = (name?: string) => catalog.available.find((m) => `${m.providerId}/${m.modelId}` === name);
  const active = activeWindow(history);
  const start = previous ? active.findIndex((m) => m.info.id === previous.boundaryMessageId) + 1 : 0;
  const fresh = active.slice(start);
  // 已有交接时，重复点击手动压缩也要保留原会话的最后一轮。
  if (trigger === 'manual' && previous && start > 0 && fresh.findLastIndex((m) => m.info.role === 'user') <= 0)
    return previous;
  const end = selectCompactionBoundary(fresh, windowSize(spec(sessionModel)), trigger, job.recovery);
  const boundary = fresh[end];
  if (!boundary) throw new AppError(ErrorCode.AttemptContextBudget, 'No new completed messages to compact');
  const prior = start > 0 ? previous : undefined;
  const manager = spec(model);
  const inputLimit = Math.min(windowSize(manager), manager?.inputBudget ?? Infinity);
  const summaryText = await fold(fresh.slice(0, end + 1), {
    previous: prior?.summaryText,
    system: role.prompt,
    inputLimit,
    summarize: (text) => summarize(deps, job, role, model, text),
    resplit: (error, before, after) =>
      deps.notify(
        owner,
        TranscriptSystemEvent.ContextResplit,
        `${model} · ${before} B → ${after} B · ${failureReason(error)}`,
      ),
  });
  parentSignal?.throwIfAborted();
  if (trigger === 'auto' && !settings.get('ai.contextEngine'))
    throw new AppError(ErrorCode.AttemptContextBudget, 'Context management was disabled');
  const value = { id: randomUUID(), boundaryMessageId: boundary.info.id, summaryText, createdAt: clock.now() };
  db.insert(table)
    .values({
      ...value,
      sessionId,
      model,
      trigger,
      conversationId: owner.kind === 'assistant' ? owner.id : null,
      taskId: owner.taskId,
      tokensBefore: estimatedTokens(filterCompacted(active, prior)),
      tokensAfter: estimatedTokens(filterCompacted(active, value)),
    })
    .run();
  published(owner, sessionId);
  return value;
}

export function createContextCompactions(deps: Deps) {
  const { db } = deps;
  const latest = (sessionId: string, owner: ContextOwner) =>
    db.select().from(table).where(ownerFilter(sessionId, owner)).orderBy(desc(sql`rowid`)).limit(1).get();

  const nativeJobs = new Map<string, Job>();
  const resuming = new WeakSet<AbortSignal>();
  const clear = (sessionId: string) => db.delete(table).where(eq(table.sessionId, sessionId)).run();
  const run = (job: Job) => compact(deps, job, latest(job.sessionId, job.owner));
  // transform 钩子仍占着原生 runner。只有完成或中止该请求后才能在同一会话调用 summarize。
  async function whileIdle(job: Job, failure?: string) {
    const { owner, sessionId, directory, parentSignal } = job;
    if (!failure) {
      try {
        await run(job);
        if (parentSignal) resuming.add(parentSignal);
        return;
      } catch (error) {
        if (!canUseNative(error)) throw error;
        failure = failureReason(error);
      }
    }
    parentSignal?.throwIfAborted();
    if (job.trigger === 'auto' && !deps.settings.get('ai.contextEngine'))
      throw new AppError(ErrorCode.AttemptContextBudget, 'Context management was disabled');
    deps.notify(owner, TranscriptSystemEvent.ContextNative, failure);
    let native: { retainedInput: boolean };
    let unsubscribe: (() => void) | undefined;
    try {
      const model =
        job.model ??
        deps.settings.get('ai.defaultModel') ??
        (await deps.opencode.listModels(directory, parentSignal)).defaultModel;
      if (!model) throw new AppError(ErrorCode.AssistantModelUnavailable, 'Missing native compaction model');
      nativeJobs.set(sessionId, job);
      unsubscribe = watchRetries(deps, owner, sessionId, model);
      native = await deps.sessions.summarize({ sessionId, directory, model: parseModelRef(model) }, parentSignal);
      parentSignal?.throwIfAborted();
    } catch (error) {
      parentSignal?.throwIfAborted();
      const reason = failureReason(error);
      deps.notify(owner, TranscriptSystemEvent.ContextFailed, reason);
      throw new AppError(ErrorCode.OpencodeRequestFailed, `AW · ${failure} / OpenCode · ${reason}`);
    } finally {
      unsubscribe?.();
      nativeJobs.delete(sessionId);
    }
    if (parentSignal) resuming.add(parentSignal);
    // 成功后只使用原生边界，即便全局 SSE 的 session.compacted 还未到达。
    clear(sessionId);
    deps.published(owner, sessionId);
    deps.notify(owner, TranscriptSystemEvent.ContextRecovered);
    return native;
  }
  return {
    compact: run,
    whileIdle,
    nativeOwner(sessionId: string, directory: string) {
      const job = nativeJobs.get(sessionId);
      return job?.directory === directory ? job.owner : undefined;
    },
    resuming,
    latest,
    clear,
    onCompacted(sessionId: string) {
      // 自己发起的原生压缩还需核实返回消息，不能只凭 SSE 提前丢掉上一份交接。
      if (!nativeJobs.has(sessionId)) clear(sessionId);
    },
    list: (sessionId: string, owner: ContextOwner) =>
      db.select().from(table).where(ownerFilter(sessionId, owner)).orderBy(sql`rowid`).all(),
  };
}
export type ContextCompactions = ReturnType<typeof createContextCompactions>;
