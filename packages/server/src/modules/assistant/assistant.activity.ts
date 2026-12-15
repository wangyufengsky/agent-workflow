import {
  type AssistantActivityDTO,
  DispatchStatus as D,
  SessionRequestStatus as R,
  SessionRuleStatus as S,
  SessionWaitStatus as T,
} from '@aw/shared';
import { and, eq, inArray } from 'drizzle-orm';
import type { Db } from '../../core/db/database.ts';
import { assistantDispatches as deliveries } from './assistant.dispatch.table.ts';
import { sessionRules as rules } from './assistant.rules.table.ts';
import { sessionRequests as requests, sessionWaits as waits } from './assistant.sessions.table.ts';

// 左栏只取活动信号。批量读取不按会话展开内容，也不以后台进度更新用户的排序时间。
export function conversationActivity(db: Db, id?: string) {
  const entries = new Map<string, AssistantActivityDTO>();
  function activity(owner: string) {
    let current = entries.get(owner);
    if (!current) {
      current = {
        needsAttention: false,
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
  for (const row of db
    .selectDistinct({ owner: requests.ownerId })
    .from(requests)
    .where(and(id ? eq(requests.ownerId, id) : undefined, eq(requests.status, R.Clarification)))
    .all()) {
    activity(row.owner).needsAttention = true;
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
