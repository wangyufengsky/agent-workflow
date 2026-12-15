import {
  AppError,
  ErrorCode,
  RECALL_PAGE_MAX_CHARS,
  type RecallInput,
  type RecallOutput,
  type RecallToolInput,
  type WindowIndexEntry,
} from '@aw/shared';
import { sensitiveContext } from '@aw/shared/context';
import type { OpencodeClient } from './opencode.client.ts';
import { type ContextOwner, recallToolName } from './opencode.context-owner.ts';
import { lastToolRule, sourcePolicy } from './opencode.source-policy.ts';
import type { WindowStore } from './opencode.window-store.ts';

type RecallSession = { sessionId: string; directory: string; kind: ContextOwner['kind']; agent: string | undefined };

export async function visibleRecallTool(opencode: OpencodeClient, session: RecallSession, signal?: AbortSignal) {
  const { agent, directory, kind } = session;
  if (agent === undefined) return undefined;
  const name = recallToolName(kind);
  let rule = lastToolRule(await opencode.sessionRules({ ...session, ...(signal && { signal }) }), name);
  if (!rule) {
    const rules = await opencode.agentRules(directory, agent, signal);
    if (!rules) return undefined;
    rule = lastToolRule(rules, name);
  }
  return rule?.pattern === '*' && rule.action === 'deny' ? undefined : name;
}

export async function recallPage(
  opencode: OpencodeClient,
  session: RecallSession,
  input: RecallToolInput,
  signal: AbortSignal | undefined,
  windows: WindowStore,
  owner: ContextOwner,
  citation?: (coordinate: RecallInput) => Promise<string | undefined>,
): Promise<RecallOutput> {
  const { messageId, partId, browse, query, load, offset, limit } = input;
  const bound = windows.bind(owner, session);
  async function check() {
    signal?.throwIfAborted();
    if (!(await visibleRecallTool(opencode, session, signal)))
      throw new AppError(ErrorCode.McpToolNotAllowed, 'Recall is disabled in this physical session');
    return windows.verified(bound);
  }
  const { checkpoint } = await check();
  if (query) return pageText(windows.discover(bound, query), offset, limit);
  if (load) {
    windows.load(bound, load);
    return pageText('Requested for the next step, subject to permissions: ' + load.join(', '), 0, limit);
  }
  if (browse) {
    const total = checkpoint?.through ?? 0;
    if (!total) return coordinatePage([], 0, input);
    if (messageId) {
      const row = windows.entry(session.sessionId, messageId);
      if (!row || row.seq > total) throw new AppError(ErrorCode.NotFound, 'Source unavailable');
      return coordinatePage([row], total, input);
    }
    return coordinatePage(windows.list(session.sessionId, offset, Math.min(12, limit)), total, input);
  }
  if (!messageId || !partId) throw new AppError(ErrorCode.NotFound, 'Missing source coordinates');
  const text =
    (await windows.source(bound, messageId, partId, signal, session.agent)) ??
    (await opencode.readToolOutput({
      sessionId: session.sessionId,
      directory: session.directory,
      messageId,
      partId,
      allowSource: await sourcePolicy(opencode, session, session.agent, signal),
      ...(signal && { signal }),
    })) ??
    (await citation?.({ messageId, partId, offset, limit }));
  if (text === undefined || sensitiveContext.test(text))
    throw new AppError(ErrorCode.NotFound, 'Original text not available in this session');
  await check();
  return pageText(text, offset, limit);
}
export function pageText(text: string, offset: number, limit: number) {
  const chars = Array.from(text);
  const start = Math.min(offset, chars.length);
  const end = Math.min(start + Math.min(limit, RECALL_PAGE_MAX_CHARS), chars.length);
  return {
    content: chars.slice(start, end).join(''),
    offset: start,
    totalLength: chars.length,
    nextOffset: end < chars.length ? end : null,
  };
}

/** 总览的偏移按消息计，指定消息时改按其可见部件计。每个返回坐标必须完整，不从 JSON 中间截断。 */
export function coordinatePage(rows: WindowIndexEntry[], total: number, input: RecallToolInput): RecallOutput {
  const { messageId, offset, limit } = input;
  let totalLength = messageId ? 0 : total;
  let returned = 0;
  const lines: string[] = [];
  for (const row of rows) {
    if (row.seq > total || (messageId && row.id !== messageId)) break;
    const available =
      row.disposition === 'restricted' ? [] : row.parts.filter((p) => p.kind === 'text' || p.kind === 'tool');
    const start = messageId ? Math.min(offset, available.length) : 0;
    if (messageId) totalLength = available.length;
    const parts = available
      .slice(start, start + Math.min(18, messageId ? limit : 18))
      .map((p) => ({ partId: p.id, kind: p.kind }));
    let line = '';
    for (;;) {
      const end = start + parts.length;
      line = JSON.stringify({
        seq: row.seq,
        messageId: row.id,
        role: row.role,
        parts,
        ...(end < available.length && { nextPartOffset: end }),
      });
      if (line.length <= RECALL_PAGE_MAX_CHARS) break;
      if (parts.length <= 1) throw new AppError(ErrorCode.NotFound, 'Source coordinate exceeds page size');
      parts.pop();
    }
    if (lines.length && lines.join('\n').length + 1 + line.length > RECALL_PAGE_MAX_CHARS) break;
    lines.push(line);
    returned += messageId ? parts.length : 1;
    if (messageId) break;
  }
  const start = Math.min(offset, totalLength);
  const next = start + returned;
  return {
    content: lines.join('\n'),
    offset: start,
    totalLength,
    nextOffset: returned > 0 && next < totalLength ? next : null,
  };
}
