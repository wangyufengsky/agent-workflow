import { SessionRuleStatus as R, RuleRunStatus as S, type SessionRuleDTO, type SessionRuleRunDTO } from '@aw/shared';
import { and, desc, eq, inArray, isNull, lt, ne, sql } from 'drizzle-orm';
import { decodeEvidence } from './assistant.rule-json.ts';
import { sessionRules as rules, sessionRuleRuns as runs } from './assistant.rules.table.ts';
import type { AssistantServiceDeps } from './assistant.service.ts';
import { sessionDenied } from './assistant.session-access.ts';
import { ruleTextForModel } from './assistant.session-checks.ts';
import { sessionObservations as checks } from './assistant.sessions.table.ts';
import { assistantTurnsTable as turns } from './assistant.table.ts';

export type { Rule, Run } from './assistant.rule-state.ts';

import {
  corruptedRule,
  runIssue,
  type StoredRule,
  type StoredRun,
  validRule,
  validRun,
} from './assistant.rule-state.ts';

const limit = 40;

export function createRuleViews({ db, settings }: Pick<AssistantServiceDeps, 'db' | 'settings'>) {
  const raw = (id: string) => db.select().from(rules).where(eq(rules.id, id)).get();
  const rawRun = (id: string) => db.select().from(runs).where(eq(runs.id, id)).get();
  const rawOpen = (id: string) =>
    db
      .select()
      .from(runs)
      .where(and(eq(runs.ruleId, id), isNull(runs.finishedAt)))
      .get();
  const safeRule = (r: StoredRule | undefined) => (r && validRule(r) ? r : undefined);
  const safeRun = (r: StoredRun | undefined) => (r && validRun(r) ? r : undefined);
  const find = (id: string) => safeRule(raw(id));
  const run = (id: string) => safeRun(rawRun(id));
  const open = (id: string) => safeRun(rawOpen(id));
  function own(ownerId: string, id: string) {
    const row = raw(id);
    if (!row || row.ownerId !== ownerId) throw sessionDenied();
    if (!validRule(row)) throw corruptedRule();
    return row;
  }
  function details(ids: string[]) {
    if (!ids.length) return new Map<string, SessionRuleRunDTO>();
    const entries = db
      .select({
        run: runs,
        observed: checks.evidence,
        tokensInput: turns.tokensInput,
        tokensOutput: turns.tokensOutput,
        model: turns.model,
        reportedCostUsd: turns.reportedCostUsd,
      })
      .from(runs)
      .leftJoin(turns, eq(runs.turnId, turns.id))
      .leftJoin(checks, eq(runs.turnId, checks.turnId))
      .where(inArray(runs.id, ids))
      .all();
    const offline = settings.get('network.offline');
    return new Map(
      entries.map(({ run, observed, tokensInput, tokensOutput, model, reportedCostUsd }) => {
        const { reportKey, report: _, spec, ...item } = run;
        const issue = runIssue(run);
        const observation = decodeEvidence(observed);
        const report = !validRun(run) || item.status === S.Running || item.status === S.Interrupted ? null : run.report;
        return [
          run.id,
          {
            ...item,
            spec: 'issue' in spec ? null : spec,
            ...(issue && { issue }),
            report,
            ...(observation && { observation }),
            reportedCostUsd: offline ? null : reportedCostUsd,
            tokens: tokensInput === null && tokensOutput === null ? null : (tokensInput ?? 0) + (tokensOutput ?? 0),
            model,
          },
        ];
      }),
    );
  }
  function history(ownerId: string, ruleId: string, before?: number, runId?: string) {
    if (raw(ruleId)?.ownerId !== ownerId) throw sessionDenied();
    const rows = db
      .select({ id: runs.id, ordinal: runs.ordinal })
      .from(runs)
      .where(
        and(
          eq(runs.ruleId, ruleId),
          runId ? eq(runs.id, runId) : undefined,
          before ? lt(runs.ordinal, before) : undefined,
        ),
      )
      .orderBy(desc(runs.ordinal))
      .limit(limit + 1)
      .all();
    const page = rows.slice(0, limit);
    const byId = details(page.map((r) => r.id));
    return {
      items: page.flatMap((r) => byId.get(r.id) ?? []),
      next: rows.length > limit ? (page.at(-1)?.ordinal ?? null) : null,
    };
  }
  function forPage(ownerId?: string, before?: number, id?: string) {
    // 只读当前页的末次执行和未完成执行，运行正文不按历史总量拉取。
    const list = db
      .select({
        rule: rules,
        latest: sql<string | null>`(SELECT id FROM ${runs} WHERE rule_id=${rules}.id ORDER BY ordinal DESC LIMIT 1)`,
        openRun: sql<string | null>`(SELECT id FROM ${runs} WHERE rule_id=${rules}.id AND finished_at IS NULL)`,
      })
      .from(rules)
      .where(
        and(
          id ? eq(rules.id, id) : ne(rules.status, R.Deleted),
          ownerId ? eq(rules.ownerId, ownerId) : undefined,
          before ? lt(rules.ordinal, before) : undefined,
        ),
      )
      .orderBy(desc(rules.ordinal))
      .limit(limit + 1)
      .all();
    const page = list.slice(0, limit);
    const byId = details(page.flatMap((r) => [r.latest ?? '', r.openRun ?? '']).filter(Boolean));
    const items = page.map(({ rule, latest, openRun }): SessionRuleDTO => {
      const { scopeHash, createdAt, wakeAt, spec, ...item } = rule;
      return {
        ...item,
        ...('issue' in spec ? { title: '', spec: null, issue: spec.issue } : { title: spec.title, spec }),
        latest: byId.get(latest ?? '') ?? null,
        openRun: byId.get(openRun ?? '') ?? null,
      };
    });
    return { items, next: list.length > limit ? (page.at(-1)?.rule.ordinal ?? null) : null };
  }
  function item(ownerId: string, id: string) {
    const [row] = forPage(ownerId, undefined, id).items;
    if (!row) throw sessionDenied();
    return row;
  }
  function state(id: string) {
    const items = db
      .select({
        id: rules.id,
        status: rules.status,
        revision: rules.revision,
        nextRunAt: rules.nextRunAt,
        // 满足条件、达到次数或一次性成功会推进版本号。只在这些终态回看引发停止的那版；
        // 用户暂停、改版、过期后的在途回执均不能冒充当前结论。跳过的重叠期没有实际检查。
        latest: sql<string | null>`(SELECT id FROM ${runs}
          WHERE rule_id=${rules}.id AND status<>${S.Skipped}
            AND revision=${rules}.revision - CASE
              WHEN ${rules}.status=${R.Ended} AND ${rules}.problem IN ('satisfied','completed','limit')
              THEN 1 ELSE 0 END
          ORDER BY ordinal DESC LIMIT 1)`,
        problem: rules.problem,
        spec: rules.spec,
      })
      .from(rules)
      .where(and(eq(rules.ownerId, id), ne(rules.status, R.Deleted)))
      .orderBy(desc(rules.updatedAt))
      .limit(7)
      .all();
    if (!items.length) return '';
    const byId = details(items.slice(0, 6).flatMap((r) => (r.latest ? [r.latest] : [])));
    const counts = db
      .select({
        total: sql<number>`count(*)`,
        active: sql<number>`sum(case when ${rules.status}=${R.Active} then 1 else 0 end)`,
        next: sql<number | null>`min(case when ${rules.status}=${R.Active} then ${rules.nextRunAt} end)`,
      })
      .from(rules)
      .where(and(eq(rules.ownerId, id), ne(rules.status, R.Deleted)))
      .get();
    return JSON.stringify({
      ...counts,
      lookup: 'manage_session_schedule list',
      more: items.length > 6,
      rules: items.slice(0, 6).map(({ spec, ...item }) => {
        const last = byId.get(item.latest ?? '');
        return {
          ...item,
          ...('issue' in spec ? { issue: spec.issue } : { title: ruleTextForModel(spec.title) }),
          runRevision: last?.revision,
          disposition: last?.status,
          summary: last?.report?.summary.slice(0, 140),
        };
      }),
    });
  }
  return { raw, rawRun, rawOpen, find, run, open, own, history, forPage, item, state };
}
