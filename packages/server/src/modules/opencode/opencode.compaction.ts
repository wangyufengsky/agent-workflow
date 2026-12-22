import { randomUUID } from 'node:crypto';
import { BuiltinRoleKey } from '@aw/builtin';
import { AppError, ErrorCode, modelEfforts } from '@aw/shared';
import {
  activeWindow,
  type Compaction,
  compactionBudget,
  estimatedTokens,
  filterCompacted,
  hasModelContent,
  MAX_SUMMARY_CHARS,
  type Messages,
  selectCompactionBoundary,
} from '@aw/shared/context';
import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import type { Clock } from '../../core/clock.ts';
import type { Db } from '../../core/db/database.ts';
import type { RolesService } from '../roles/index.ts';
import type { SettingsService } from '../settings/index.ts';
import { contextCompactions as table } from './context-compactions.table.ts';
import { type OpencodeClient, type OpencodeModel, parseModelRef } from './opencode.client.ts';
import type { ContextOwner } from './opencode.context-owner.ts';
import { type SessionDispatcher, SessionPurpose } from './opencode.dispatch.ts';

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
  published(owner: ContextOwner, sessionId: string): void;
};

function shortened(output: string, limit: number) {
  const chars = Array.from(output);
  if (chars.length <= limit) return output;
  const side = Math.floor((limit - 10) / 2);
  return `${chars.slice(0, side).join('')}\n[…省略…]\n${chars.slice(-side).join('')}`;
}

/** 只提供实际对话和工具材料。历史里的结束标签不能关闭外层数据区。 */
function formatMessage({ info, parts }: Messages[number]) {
  const content = [];
  for (const p of parts) {
    if (p.type === 'text' && !p.ignored) content.push({ text: p.text });
    if (p.type === 'file') content.push({ file: p.filename, mime: p.mime });
    if (p.type !== 'tool') continue;
    const { state } = p;
    const output = state.status === 'completed' ? state.output : state.status === 'error' ? state.error : state.status;
    content.push({ partId: p.id, tool: p.tool, input: state.input, output: shortened(output, 4000) });
  }
  return `${JSON.stringify({ role: info.role, messageId: info.id, content }).replaceAll('<', '\\u003c')}\n`;
}

function* blocks(messages: Messages, capacity: number) {
  let block = '',
    size = 0;
  for (const message of messages) {
    if (!hasModelContent(message)) continue;
    const line = formatMessage(message);
    if (size + Buffer.byteLength(line) <= capacity) {
      size += Buffer.byteLength(line);
      block += line;
      continue;
    }
    for (const char of line) {
      const bytes = Buffer.byteLength(char);
      if (size + bytes > capacity) {
        yield block;
        block = '';
        size = 0;
      }
      size += bytes;
      block += char;
    }
  }
  if (block) yield block;
}

function inputText(summary: string | undefined, history: string) {
  return summary === undefined
    ? `<history>${history}</history>`
    : `<previous_summary>${summary.replaceAll('</previous_summary>', '&lt;/previous_summary>')}</previous_summary>\n<new_history>${history}</new_history>`;
}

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

async function fold(
  { roles, sessions, opencode, settings }: Deps,
  job: Job,
  messages: Messages,
  previous: Compaction | undefined,
  model: string,
  spec?: OpencodeModel,
) {
  const role = roles.getByKey(BuiltinRoleKey.ContextManager);
  const system = role.prompt;
  const available = Math.min(windowSize(spec), spec?.inputBudget ?? Infinity) * 4 - Buffer.byteLength(system) - 256;
  // 每批都给上一份完整交接留空间。中间结果不落库、不提供给主模型。
  const limit = Math.min(MAX_SUMMARY_CHARS, Math.floor(available / 8));
  const capacity = available - Math.max(limit * 4, Buffer.byteLength(previous?.summaryText ?? ''));
  if (limit <= 10 || capacity < 4)
    throw new AppError(ErrorCode.AttemptContextBudget, 'No context available for history');
  let summary = previous?.summaryText;
  for (const block of blocks(messages, capacity)) {
    const text = inputText(summary, block);
    if (Buffer.byteLength(text) > available)
      throw new AppError(ErrorCode.AttemptContextBudget, 'Handoff exceeds the context manager input budget');
    const result = await sessions.call(
      {
        purpose: SessionPurpose.ContextSummary,
        title: 'Context summary',
        sourceDirectory: job.directory,
        sourceSessionId: job.sessionId,
        model,
        ...(job.parentSignal && { parentSignal: job.parentSignal }),
      },
      async (worker) =>
        opencode.promptDocument({
          ...worker,
          system,
          text,
          model: parseModelRef(model),
          efforts: modelEfforts(settings.getAll(), role),
        }),
    );
    job.parentSignal?.throwIfAborted();
    if (!result.trim())
      throw new AppError(ErrorCode.OpencodeRequestFailed, 'The context manager returned an empty handoff');
    summary = shortened(result, limit);
  }
  if (!summary) throw new AppError(ErrorCode.AttemptContextBudget, 'No completed history to compact');
  return summary;
}

async function compact(deps: Deps, job: Job, previous: Compaction | undefined) {
  const { db, opencode, settings, roles, clock, published } = deps;
  const { sessionId, directory, owner, trigger, parentSignal } = job;
  const [history, catalog] = await Promise.all([
    opencode.sessionMessages({ sessionId, directory, ...(parentSignal && { signal: parentSignal }) }),
    opencode.listModels(directory, parentSignal),
  ]);
  const sessionModel = job.model ?? settings.get('ai.defaultModel') ?? catalog.defaultModel;
  const model = roles.getByKey(BuiltinRoleKey.ContextManager).model ?? sessionModel;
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
  const summaryText = await fold(deps, job, fresh.slice(0, end + 1), prior, model, spec(model));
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

  return {
    compact: (job: Job) => compact(deps, job, latest(job.sessionId, job.owner)),
    latest,
    clear: (sessionId: string) => db.delete(table).where(eq(table.sessionId, sessionId)).run(),
    list: (sessionId: string, owner: ContextOwner) =>
      db.select().from(table).where(ownerFilter(sessionId, owner)).orderBy(sql`rowid`).all(),
  };
}
export type ContextCompactions = ReturnType<typeof createContextCompactions>;
