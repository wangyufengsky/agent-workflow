import { type AutomaticOrigin, DispatchKind as K, TranscriptEntryKind as T, type TranscriptPage } from '@aw/shared';
import { and, eq } from 'drizzle-orm';
import type { Clock } from '../../core/clock.ts';
import type { Db } from '../../core/db/database.ts';
import type { UnitOfWork } from '../../core/db/unit-of-work.ts';
import type { Logger } from '../../core/logger.ts';
import type { NewTranscriptEntry } from '../attempts/index.ts';
import { assistantDispatches as journal } from './assistant.dispatch.table.ts';
import type { DispatchRecord } from './assistant.dispatch.ts';
import { validRun } from './assistant.rule-state.ts';
import { sessionRuleRuns as runs } from './assistant.rules.table.ts';
import { decodeEvidence } from './assistant.session-checks.ts';
import {
  sessionObservations as checks,
  sessionMembers as members,
  assistantReturns as pending,
  sessionWaits as waits,
} from './assistant.sessions.table.ts';

// 临时物理会话可能在 SSE 最后一段送到前结束。以同步结果为准，事务提交后才追加可见正文。
export function createAssistantReturns(
  { db, unit, clock, log }: { db: Db; unit: UnitOfWork; clock: Clock; log: Logger },
  transcripts: { read(id: string, after: number): TranscriptPage; append(id: string, entry: NewTranscriptEntry): void },
) {
  function exists(id: string, partId: string) {
    let after = 0;
    for (;;) {
      const page = transcripts.read(id, after);
      if (page.entries.some((e) => e.kind === T.Text && e.partId === partId)) return true;
      if (!page.hasMore || page.lastSeq <= after) return false;
      after = page.lastSeq;
    }
  }
  // 正文保留业务锚点，恢复时按同一投递重建，不靠解析模型文字或近期列表猜测来源。
  function origin(id: string, messageId: string): AutomaticOrigin | undefined {
    const rows = db
      .select({ kind: journal.kind, subject: journal.subjectId })
      .from(journal)
      .where(and(eq(journal.conversationId, id), eq(journal.messageId, messageId)))
      .all();
    const first = rows[0];
    if (!first) return;
    const { kind, subject } = first;
    if (kind === K.Schedule) {
      const entry = db
        .select({ run: runs, proof: checks.evidence })
        .from(runs)
        .leftJoin(checks, eq(runs.turnId, checks.turnId))
        .where(eq(runs.id, subject))
        .get();
      if (!entry) return;
      const { run, proof } = entry;
      const observation = decodeEvidence(proof);
      const result =
        validRun(run) && run.report && observation
          ? { title: run.spec.title, trigger: run.trigger, disposition: run.report.disposition, observation }
          : undefined;
      return { kind, ruleId: run.ruleId, runId: subject, result };
    }
    if (kind === K.Result) return { kind, requestId: subject };
    if (kind === K.Resume) {
      const wait = db
        .select()
        .from(waits)
        .where(and(eq(waits.id, subject), eq(waits.ownerId, id)))
        .get();
      if (wait)
        return {
          kind,
          waitId: subject,
          requests: db
            .select()
            .from(members)
            .where(eq(members.waitId, subject))
            .all()
            .map((m) => m.requestId),
          reason: wait.reason,
        };
    }
    if (kind === K.Delegation) return { kind, requests: rows.map((r) => r.subject) };
    return;
  }
  function write(row: typeof pending.$inferSelect, recovering: boolean) {
    const { messageId, conversationId, text } = row;
    const partId = 'aw_return_' + messageId;
    try {
      if (!recovering || !exists(conversationId, partId))
        transcripts.append(conversationId, {
          kind: T.Text,
          partId,
          origin: origin(conversationId, messageId),
          data: { text, offset: 0 },
        });
      db.delete(pending).where(eq(pending.messageId, messageId)).run();
    } catch {
      log.warn({ conversationId, messageId }, 'automatic response needs transcript recovery');
    }
  }
  function save(conversationId: string, messageId: string, text: string, recovering = false) {
    const saved = db
      .insert(pending)
      .values({ messageId, conversationId, text, createdAt: clock.now() })
      .onConflictDoNothing()
      .returning()
      .get();
    if (saved) unit.afterCommit(() => write(saved, recovering));
  }
  return {
    manualSummary: save,
    queue(row: DispatchRecord, text: string, recovering = false, fromReport = false) {
      if (
        !row.messageId ||
        (row.kind !== K.Resume &&
          row.kind !== K.Delegation &&
          row.kind !== K.Result &&
          !(row.kind === K.Schedule && fromReport))
      )
        return;
      if (row.kind === K.Resume && db.select().from(waits).where(eq(waits.id, row.subjectId)).get()?.originId) return;
      save(row.conversationId, row.messageId, text, recovering);
    },
    recover() {
      for (const row of db.select().from(pending).orderBy(pending.createdAt).all()) write(row, true);
    },
  };
}
