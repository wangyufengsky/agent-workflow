import {
  DispatchStatus as D,
  DispatchKind as K,
  SessionRequestStatus as R,
  SESSION_TIMELINE_LIMIT,
  type SessionListDTO,
  type SessionRequestDTO,
  type SessionRequestSummary,
} from '@aw/shared';
import { and, desc, eq, inArray, lt, or, sql } from 'drizzle-orm';
import { assistantDispatches as dispatches } from './assistant.dispatch.table.ts';
import { createAssistantRepo } from './assistant.repo.ts';
import type { AssistantServiceDeps } from './assistant.service.ts';
import { type createSessionAccess, grantScope, sessionDenied } from './assistant.session-access.ts';
import { sessionTurnCounts } from './assistant.session-budget.ts';
import type { createSessionWaits } from './assistant.session-waits.ts';
import {
  sessionCitations as citations,
  sessionGrants as grants,
  sessionMessages as messages,
  sessionRequests as requests,
  sessionRootTurns as rootTurns,
} from './assistant.sessions.table.ts';
import { assistantTurnsTable as turns } from './assistant.table.ts';

export type SessionRequest = typeof requests.$inferSelect;
export const party = (id: string) => or(eq(requests.ownerId, id), eq(requests.targetId, id));
export function createSessionViews(
  { db, settings }: Pick<AssistantServiceDeps, 'db' | 'settings'>,
  access: ReturnType<typeof createSessionAccess>,
) {
  const repo = createAssistantRepo(db);
  const find = (id: string) => db.select().from(requests).where(eq(requests.id, id)).get();
  function requireRequest(id: string, requestId: string) {
    const row = find(requestId);
    if (!row || (row.ownerId !== id && row.targetId !== id)) throw sessionDenied();
    return row;
  }
  const history = (requestId: string) =>
    db.select().from(messages).where(eq(messages.requestId, requestId)).orderBy(messages.seq).all();
  function summary(row: SessionRequest) {
    const { id, projectName, branch, commit, goal, status, problem } = row;
    if (!access.available(row.grantId, row.ownerId, row.targetId))
      return { id, status, problem: problem ?? 'source_unavailable', result: null };
    if (status === R.Cancelled) return { id, projectName, branch, commit, goal, status, problem, result: null };
    const result = db
      .select({
        text: messages.text,
        unverified: messages.unverified,
        seq: messages.seq,
        late: messages.late,
        fromId: messages.fromId,
      })
      .from(messages)
      .where(and(eq(messages.requestId, id), inArray(messages.kind, ['answer', 'decline'])))
      .get();
    return { id, projectName, branch, commit, goal, status, problem, result: result ?? null };
  }
  const counts = (ids: string[]) => sessionTurnCounts(db, ids);
  const full = (rootId: string) => {
    const { autoTurns, turnLimit, costHeld, metering } = counts([rootId])(rootId);
    return metering || costHeld || autoTurns >= turnLimit;
  };
  function batch(rows: SessionRequest[]): SessionRequestSummary[] {
    if (!rows.length) return [];
    const ids = rows.flatMap((row) => [row.ownerId, row.targetId]);
    const scopes = new Map(
      db
        .select()
        .from(grants)
        .where(
          inArray(
            grants.id,
            rows.map((row) => row.grantId),
          ),
        )
        .all()
        .map((r) => [r.id, r]),
    );
    const roots = rows.map((r) => r.rootId);
    const countsOf = counts(roots);
    const live = db
      .select({
        root: dispatches.rootId,
        subject: dispatches.subjectId,
        kind: dispatches.kind,
        owner: dispatches.conversationId,
        status: dispatches.status,
      })
      .from(dispatches)
      .where(and(inArray(dispatches.rootId, roots), inArray(dispatches.status, [D.Pending, D.Uncertain])))
      .all();
    const batchAccess = access.page([...scopes.values()], ids);
    return rows.map((row) => {
      const {
        id,
        rootId,
        previousId,
        ownerId,
        targetId,
        grantId,
        sourceSeq,
        goal,
        expected,
        projectId,
        projectName,
        commit,
        branch,
        dirty,
        status,
        createdAt,
        updatedAt,
        finishedAt,
        problem,
      } = row;
      const { autoTurns, turnLimit, costHeld } = countsOf(rootId);
      const grant = scopes.get(grantId);
      const label = grant ? grantScope(grant).displayName : undefined;
      const available = !!grant && batchAccess.available(grant, ownerId, targetId);
      const related = live.filter((p) => p.subject === id || (p.root === rootId && p.kind === K.Resume));
      const queued = related.some((p) => p.status === D.Pending);
      // 只定位本条往来的两端。不能借共享额度跳进无权查看的下游对话。
      const uncertainConversationId =
        related.find((p) => p.status === D.Uncertain && (p.owner === ownerId || p.owner === targetId))?.owner ?? null;
      return {
        id,
        rootId,
        previousId,
        ownerId,
        targetId,
        grantId,
        sourceSeq,
        goal,
        expected,
        projectId,
        projectName,
        commit,
        branch,
        dirty,
        status,
        createdAt,
        updatedAt,
        finishedAt,
        problem,
        ownerTitle: batchAccess.people.has(ownerId) ? ownerId.slice(0, 8) : '',
        targetTitle: batchAccess.people.has(targetId) ? (label ?? targetId.slice(0, 8)) : '',
        retrievedAt: row.retrievedAt,
        available,
        queued,
        uncertainConversationId,
        costHeld: queued && costHeld,
        budgetHeld: queued && (costHeld || autoTurns >= turnLimit),
      };
    });
  }
  function item(row: SessionRequest) {
    const [result] = batch([row]);
    if (!result) throw sessionDenied();
    return result;
  }
  function detail(id: string, requestId: string): SessionRequestDTO {
    const row = requireRequest(id, requestId);
    const result = item(row);
    // D181 只影响返回内容。是否允许自动继续仍使用原始计量。
    const offline = settings.get('network.offline');
    const grant = access.find(row.grantId);
    const scope = grant && result.available ? grantScope(grant) : undefined;
    const usage = db
      .select({ owner: rootTurns.ownerId, input: turns.tokensInput, output: turns.tokensOutput })
      .from(rootTurns)
      .leftJoin(turns, eq(turns.id, rootTurns.turnId))
      .where(eq(rootTurns.rootId, row.rootId))
      .all();
    const sum = (key: 'input' | 'output') =>
      usage.some((r) => r[key] !== null) ? usage.reduce((n, r) => n + (r[key] ?? 0), 0) : null;
    const { autoTurns, turnLimit, reportedCostUsd, unknownCostTurns, costLimitUsd } = counts([row.rootId])(row.rootId);
    return {
      ...result,
      messages: history(row.id),
      material: result.available ? row.material : null,
      citations: result.available
        ? db
            .select({ path: citations.path, start: citations.start, end: citations.end })
            .from(citations)
            .where(eq(citations.requestId, row.id))
            .all()
        : [],
      returnDirectories: scope?.returnDirectories ?? [],
      autoTurns,
      turnLimit,
      reportedCostUsd: offline ? null : reportedCostUsd,
      unknownCostTurns,
      costLimitUsd: offline ? null : costLimitUsd,
      unknownTurns: usage.filter((turn) => turn.input === null || turn.output === null).length,
      participants: [...new Set([row.ownerId, row.targetId, ...usage.map((r) => r.owner)])],
      tokensInput: sum('input'),
      tokensOutput: sum('output'),
      returnPaths: scope?.returnPaths ?? [],
      returnHistory: scope?.returnHistory ?? [],
    };
  }
  function list(id: string, before: number | undefined, waits: ReturnType<typeof createSessionWaits>): SessionListDTO {
    if (!repo.findConversation(id)) throw sessionDenied();
    const rows = db
      .select()
      .from(requests)
      .where(and(party(id), before ? lt(requests.ordinal, before) : undefined))
      .orderBy(desc(requests.ordinal))
      .limit(SESSION_TIMELINE_LIMIT + 1)
      .all();
    const total = db.select({ n: sql<number>`count(*)` }).from(requests).where(party(id)).get()?.n ?? 0;
    const current = waits.current(id),
      last = waits.last(id);
    const page = rows.slice(0, SESSION_TIMELINE_LIMIT);
    return {
      items: batch(page),
      total,
      wait: current ? waits.info(current) : null,
      lastWait: last ? waits.info(last) : null,
      next: rows.length > page.length ? (page.at(-1)?.ordinal ?? null) : null,
    };
  }
  function inbox(id: string, before?: number) {
    const notice = and(eq(requests.targetId, id), eq(requests.status, R.Notified));
    const rows = db
      .select()
      .from(requests)
      .where(and(notice, before ? lt(requests.ordinal, before) : undefined))
      .orderBy(desc(requests.ordinal))
      .limit(7)
      .all();
    const page = rows.slice(0, 6);
    const total = db.select({ n: sql<number>`count(*)` }).from(requests).where(notice).get()?.n ?? 0;
    return {
      total,
      next: rows.length > page.length ? page.at(-1)?.ordinal : null,
      items: batch(page).map((r) =>
        r.available
          ? {
              requestId: r.id,
              from: r.ownerId,
              commit: r.commit,
              project: r.projectName,
              subject: r.goal.slice(0, 100),
              deliveredAt: r.createdAt,
              retrievedAt: r.retrievedAt,
              action: 'material',
            }
          : { requestId: r.id, available: false },
      ),
    };
  }
  function summaryScope(id: string) {
    return db
      .select({
        revoked: sql<number>`count(${grants.revokedAt})`,
        last: sql<number | null>`max(${grants.revokedAt})`,
      })
      .from(grants)
      .where(or(eq(grants.ownerId, id), eq(grants.targetId, id)))
      .get();
  }
  function state(id: string, waits: ReturnType<typeof createSessionWaits>) {
    const current = waits.current(id);
    const last = waits.last(id);
    const topics = db
      .select()
      .from(requests)
      .where(party(id))
      .orderBy(desc(requests.updatedAt), desc(requests.ordinal))
      .limit(7)
      .all();
    if (!current && !last && !topics.length) return '';
    const total =
      topics.length < 7
        ? topics.length
        : db.select({ n: sql<number>`count(*)` }).from(requests).where(party(id)).get()?.n;
    const clip = (text: string) => (text.length > 240 ? text.slice(0, 239) + '…' : text);
    return JSON.stringify({
      currentWait: current
        ? {
            id: current.id,
            status: current.status,
            deadlineAt: current.deadlineAt,
            mode: current.mode,
            reason: clip(current.reason),
            received: waits.info(current).received,
          }
        : null,
      lastWait: last ? { id: last.id, status: last.status, problem: last.problem, endedAt: last.endedAt } : null,
      total,
      more: topics.length > 6,
      lookup: 'inspect_session_request',
      inbox:
        'For notifications use action=list, before=next, then action=material with requestId, offset=next. Previews do not mark retrieval.',
      contacts: topics.slice(0, 6).map((row) => {
        const info = summary(row);
        const result = info.result;
        return {
          ...info,
          ...('goal' in info && info.goal && { goal: clip(info.goal) }),
          result: result
            ? { ...result, text: clip(result.text), unverified: result.unverified ? clip(result.unverified) : null }
            : null,
          direction: row.ownerId === id ? 'sent' : 'received',
          other: row.ownerId === id ? row.targetId : row.ownerId,
          ...(row.status === R.Notified && 'goal' in info && row.material && { material: clip(row.material) }),
        };
      }),
    });
  }
  return { inbox, counts, find, requireRequest, history, summary, item, detail, list, full, state, summaryScope };
}
