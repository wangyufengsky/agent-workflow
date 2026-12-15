import { AssistantTurnStatus, SESSION_MAX_AUTOMATIC_TURNS } from '@aw/shared';
import { eq, inArray, sql } from 'drizzle-orm';
import type { Db } from '../../core/db/database.ts';
import {
  sessionExtensions as extensions,
  sessionGrants as grants,
  sessionRequests as requests,
  sessionRootTurns as rootTurns,
} from './assistant.sessions.table.ts';
import { assistantTurnsTable as turns } from './assistant.table.ts';

// 每条根链取所有参与授权中最小的已设阈值。费用只按运行时逐步报告累加，缺测不能证明仍有余额。
export function sessionTurnCounts(db: Db, rootIds: string[]) {
  const used = db
    .select({
      id: rootTurns.rootId,
      total: sql<number>`count(*)`,
      reported: sql<number | null>`sum(${turns.reportedCostUsd})`,
      unknown: sql<number>`count(*) - count(${turns.reportedCostUsd})`,
      running: sql<number>`count(*) filter (where ${turns.status}=${AssistantTurnStatus.Running})`,
    })
    .from(rootTurns)
    .leftJoin(turns, eq(turns.id, rootTurns.turnId))
    .where(inArray(rootTurns.rootId, rootIds))
    .groupBy(rootTurns.rootId)
    .all();
  const limits = db
    .select({
      id: requests.rootId,
      cost: sql<number | null>`min(json_extract(${grants.scope}, '$.costLimitUsd'))`,
    })
    .from(requests)
    .innerJoin(grants, eq(requests.grantId, grants.id))
    .where(inArray(requests.rootId, rootIds))
    .groupBy(requests.rootId)
    .all();
  const extra = db
    .select({
      id: extensions.rootId,
      total: sql<number>`count(*)`,
      latest: sql<number | null>`max(${extensions.afterTurns})`,
    })
    .from(extensions)
    .where(inArray(extensions.rootId, rootIds))
    .groupBy(extensions.rootId)
    .all();
  const usedBy = new Map(used.map((r) => [r.id, r]));
  const extraBy = new Map(extra.map((r) => [r.id, r]));
  const limitBy = new Map(limits.map((r) => [r.id, r.cost]));
  return (id: string) => {
    const usage = usedBy.get(id),
      permission = extraBy.get(id);
    const autoTurns = usage?.total ?? 0;
    const turnLimit = SESSION_MAX_AUTOMATIC_TURNS + (permission?.total ?? 0);
    const reportedCostUsd = usage?.reported ?? null;
    const unknownCostTurns = usage?.unknown ?? 0;
    const costLimitUsd = limitBy.get(id) ?? null;
    // 有费用限制时串行处理同根工作，上一轮的最后一步可能还未到达。
    const metering = costLimitUsd !== null && (usage?.running ?? 0) > 0;
    const costHeld =
      !metering &&
      costLimitUsd !== null &&
      permission?.latest !== autoTurns &&
      (unknownCostTurns > 0 || (reportedCostUsd !== null && reportedCostUsd >= costLimitUsd));
    return { autoTurns, turnLimit, reportedCostUsd, unknownCostTurns, costLimitUsd, costHeld, metering };
  };
}
