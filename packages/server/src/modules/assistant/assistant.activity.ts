import {
  type AssistantActivityDTO,
  DispatchStatus as D,
  DispatchKind as K,
  SessionRequestStatus as R,
  SessionRuleStatus as S,
  SessionWaitStatus as T,
} from '@aw/shared';
import { and, eq, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm';
import type { Db } from '../../core/db/database.ts';
import { assistantDispatches as deliveries } from './assistant.dispatch.table.ts';
import { sessionRules as rules } from './assistant.rules.table.ts';
import { sessionTurnCounts } from './assistant.session-budget.ts';
import { sessionRequests as requests, sessionWaits as waits } from './assistant.sessions.table.ts';
import { assistantConversationsTable as chats } from './assistant.table.ts';

// 左栏只取活动信号。批量读取不按会话展开内容，也不以后台进度更新用户的排序时间。
export function conversationActivity(db: Db, id?: string) {
  const entries = new Map<string, AssistantActivityDTO>();
  function activity(owner: string) {
    let current = entries.get(owner);
    if (!current) {
      current = {
        needsAttention: false,
        requests: [],
        uncertain: false,
        queued: false,
        waiting: null,
        deadlineAt: null,
        ruleCount: 0,
        nextAt: null,
        rulePaused: false,
      };
      entries.set(owner, current);
    }
    return current;
  }
  for (const row of db
    .select({ owner: deliveries.conversationId, status: deliveries.status })
    .from(deliveries)
    .where(
      and(id ? eq(deliveries.conversationId, id) : undefined, inArray(deliveries.status, [D.Pending, D.Uncertain])),
    )
    .all()) {
    if (row.status === D.Uncertain) activity(row.owner).uncertain = true;
    else activity(row.owner).queued = true;
  }
  // 待处理只放用户现在能处理的请求。模型还在自动补充时不提醒，不传问题正文。
  const owner = id ? eq(requests.ownerId, id) : undefined;
  for (const row of db
    .selectDistinct({ owner: requests.ownerId, requestId: requests.id })
    .from(requests)
    .innerJoin(chats, eq(chats.id, requests.ownerId))
    .leftJoin(
      deliveries,
      and(
        eq(deliveries.conversationId, requests.ownerId),
        eq(deliveries.subjectId, requests.id),
        eq(deliveries.kind, K.Clarification),
        inArray(deliveries.status, [D.Pending, D.Claimed, D.Sending, D.Accepted, D.Uncertain]),
      ),
    )
    .where(
      and(owner, eq(requests.status, R.Clarification), or(isNull(deliveries.id), eq(chats.automationPaused, true))),
    )
    .all()) {
    const state = activity(row.owner);
    state.needsAttention = true;
    state.requests.push({ requestId: row.requestId, budgetHeld: false });
  }
  // 汇总投递引用的是等待 ID，按同一根请求回到可追加额度的时间线。
  const pending = db
    .selectDistinct({ owner: requests.ownerId, requestId: requests.id, rootId: requests.rootId })
    .from(deliveries)
    .innerJoin(
      requests,
      eq(
        requests.id,
        sql`CASE WHEN ${deliveries.kind}=${K.Resume} THEN ${deliveries.rootId} ELSE ${deliveries.subjectId} END`,
      ),
    )
    .where(and(owner, eq(deliveries.status, D.Pending), isNotNull(deliveries.rootId)))
    .all();
  if (pending.length) {
    const counts = sessionTurnCounts(db, [...new Set(pending.map((r) => r.rootId))]);
    for (const row of pending) {
      const { autoTurns, turnLimit, costHeld } = counts(row.rootId);
      if (!costHeld && autoTurns < turnLimit) continue;
      const state = activity(row.owner);
      state.needsAttention = true;
      const item = state.requests.find((r) => r.requestId === row.requestId);
      if (item) item.budgetHeld = true;
      else state.requests.push({ requestId: row.requestId, budgetHeld: true });
    }
  }
  for (const row of db
    .select({ owner: waits.ownerId, mode: waits.mode, deadlineAt: waits.deadlineAt })
    .from(waits)
    .where(and(id ? eq(waits.ownerId, id) : undefined, inArray(waits.status, [T.Waiting, T.Proposed])))
    .all()) {
    const state = activity(row.owner);
    state.waiting = row.mode;
    state.deadlineAt = row.deadlineAt;
  }
  for (const row of db
    .select({ owner: rules.ownerId, status: rules.status, problem: rules.problem, next: rules.nextRunAt })
    .from(rules)
    .where(and(id ? eq(rules.ownerId, id) : undefined, inArray(rules.status, [S.Active, S.Paused])))
    .all()) {
    const state = activity(row.owner);
    state.ruleCount++;
    if (row.status === S.Paused) {
      state.rulePaused = true;
      if (row.problem && row.problem !== 'paused') state.needsAttention = true;
    } else if (row.next !== null && (state.nextAt === null || row.next < state.nextAt)) state.nextAt = row.next;
  }
  return entries;
}
