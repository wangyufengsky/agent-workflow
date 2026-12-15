import { type SummaryAudit, type SummaryManagement, summaryManifestSchema } from '@aw/shared';
import type { Messages } from '@aw/shared/context';
import { and, desc, eq, lt } from 'drizzle-orm';
import type { Clock } from '../../core/clock.ts';
import type { Db } from '../../core/db/database.ts';
import { contextSummaryEvents as events, contextSummaries as summaries } from './context-summaries.table.ts';
import { type Candidate, matchesSource } from './opencode.summary-source.ts';

export type Owner = { sessionId: string; conversationId: string };
type Audit = Pick<SummaryAudit, 'status' | 'model'> & Partial<SummaryAudit>;
type Saved = typeof summaries.$inferSelect;

export function createSummaryStore(db: Db, clock: Clock, current: (owner: Owner) => boolean) {
  const row = ({ sessionId, conversationId }: Owner) =>
    db
      .select()
      .from(summaries)
      .where(and(eq(summaries.sessionId, sessionId), eq(summaries.conversationId, conversationId)))
      .get();
  function record(owner: Owner, input: Audit) {
    if (!current(owner)) return;
    const event: SummaryAudit = {
      at: clock.now(),
      reason: null,
      first: null,
      last: null,
      elapsedMs: null,
      before: null,
      after: null,
      inputTokens: null,
      outputTokens: null,
      cost: null,
      ...input,
    };
    db.insert(events)
      .values({ ...owner, event })
      .run();
    const oldest = db
      .select({ id: events.id })
      .from(events)
      .where(eq(events.conversationId, owner.conversationId))
      .orderBy(desc(events.id))
      .offset(63)
      .limit(1)
      .get();
    if (oldest)
      db.delete(events)
        .where(and(eq(events.conversationId, owner.conversationId), lt(events.id, oldest.id)))
        .run();
  }
  function invalidate(owner: Owner, reason: string) {
    const previous = row(owner);
    if (!previous?.manifest) return;
    db.delete(summaries).where(eq(summaries.sessionId, owner.sessionId)).run();
    record(owner, { status: 'invalidated', model: previous.managerModel, reason, last: previous.uptoMessageId });
  }
  function save(owner: Owner, candidate: Candidate, model: string, scopeDigest: string) {
    if (!current(owner)) return;
    const { summaryText, uptoMessageId, ...manifest } = candidate;
    const value = {
      ...owner,
      updatedAt: clock.now(),
      summaryText,
      uptoMessageId,
      manifest,
      managerModel: model,
      scopeDigest,
    };
    db.insert(summaries).values(value).onConflictDoUpdate({ target: summaries.sessionId, set: value }).run();
  }
  function validate(owner: Owner, saved: Saved, history: Messages, scopeDigest: string | undefined) {
    const parsed = summaryManifestSchema.safeParse(saved.manifest);
    if (
      !parsed.success ||
      scopeDigest !== saved.scopeDigest ||
      !matchesSource(history, parsed.data) ||
      parsed.data.covered.at(-1) !== saved.uptoMessageId ||
      JSON.stringify({ version: 1, items: parsed.data.references }) !== saved.summaryText
    ) {
      invalidate(owner, scopeDigest !== saved.scopeDigest ? 'scope_changed' : 'source_changed');
      return;
    }
    return { ...parsed.data, summaryText: saved.summaryText, uptoMessageId: saved.uptoMessageId };
  }
  function status(
    owner: Owner,
    enabled: boolean,
    preference: string | null,
    applied: boolean,
    visible: boolean,
    offline: boolean,
  ): SummaryManagement {
    const saved = enabled && visible ? row(owner) : undefined;
    return {
      events: db
        .select({ event: events.event })
        .from(events)
        .where(eq(events.conversationId, owner.conversationId))
        .orderBy(desc(events.id))
        .limit(32)
        .all()
        .map(({ event }) => (offline ? { ...event, cost: null } : event)),
      enabled,
      preference,
      model: saved?.managerModel ?? null,
      applied,
      legacy: !!saved && !saved.manifest,
      references: saved?.manifest?.references ?? [],
    };
  }
  return { row, current, record, save, validate, status, invalidate };
}
