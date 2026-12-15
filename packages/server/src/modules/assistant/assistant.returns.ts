import { DispatchKind as K, TranscriptEntryKind as T, type TranscriptPage } from '@aw/shared';
import { eq } from 'drizzle-orm';
import type { Clock } from '../../core/clock.ts';
import type { Db } from '../../core/db/database.ts';
import type { UnitOfWork } from '../../core/db/unit-of-work.ts';
import type { Logger } from '../../core/logger.ts';
import type { NewTranscriptEntry } from '../attempts/index.ts';
import type { DispatchRecord } from './assistant.dispatch.ts';
import { assistantReturns as pending, sessionWaits as waits } from './assistant.sessions.table.ts';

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
  function write(row: typeof pending.$inferSelect, recovering: boolean) {
    const { messageId, conversationId, text } = row;
    const partId = 'aw_return_' + messageId;
    try {
      if (!recovering || !exists(conversationId, partId))
        transcripts.append(conversationId, { kind: T.Text, partId, data: { text, offset: 0 } });
      db.delete(pending).where(eq(pending.messageId, messageId)).run();
    } catch {
      log.warn({ conversationId, messageId }, 'automatic response needs transcript recovery');
    }
  }
  return {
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
      const saved = db
        .insert(pending)
        .values({ messageId: row.messageId, conversationId: row.conversationId, text, createdAt: clock.now() })
        .onConflictDoNothing()
        .returning()
        .get();
      if (saved) unit.afterCommit(() => write(saved, recovering));
    },
    recover() {
      for (const row of db.select().from(pending).orderBy(pending.createdAt).all()) write(row, true);
    },
  };
}
