import { createHash } from 'node:crypto';
import {
  AppError,
  budgetSnapshotSchema,
  ErrorCode,
  indexEntrySchema,
  progressSchema,
  projectionReceiptSchema,
  type WindowCheckpoint,
  type WindowIndexEntry,
  windowCheckpointSchema,
  windowMeasureSchema,
} from '@aw/shared';
import { activeWindow, checkpoint, closedThrough, revision, sensitiveContext, verifyPrefix } from '@aw/shared/context';
import { and, asc, desc, eq, gt, isNotNull, isNull, lt, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Clock } from '../../core/clock.ts';
import type { Db } from '../../core/db/database.ts';
import { windowIndex as entries, windowSends as sends, windows } from './context-windows.table.ts';
import type { OpencodeClient } from './opencode.client.ts';
import type { ContextOwner } from './opencode.context-owner.ts';
import { sourcePolicy } from './opencode.source-policy.ts';
import { createWindowPages, type pageInput, type pageKey } from './opencode.window-pages.ts';

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const snapshotSchema = budgetSnapshotSchema.extend({
  receipt: projectionReceiptSchema,
  ownerId: z.string(),
  window: windowMeasureSchema,
});
export const reservation = z.object({
  directory: z.string(),
  sessionId: z.string(),
  epoch: z.string(),
  parent: z.number().int().nonnegative(),
  reset: z.boolean(),
  snapshot: snapshotSchema,
  progress: progressSchema,
  checkpoint: windowCheckpointSchema.optional(),
  index: z.array(indexEntrySchema),
  pages: z.number().int().positive().optional(),
  tools: z.array(z.string().max(256)),
  selected: z.array(z.string().max(256)),
  userId: z.string(),
});
const recoverySchema = z.object({
  intent: z.string(),
  smallerThan: z.number().int().positive(),
  used: z.boolean(),
  resumedUser: z.string().optional(),
});
type Reservation = z.infer<typeof reservation>;
type Identity = { sessionId: string; directory: string };
type Bound = Identity & { owner: ContextOwner; epoch: string };
const conflict = (why: string) => new AppError(ErrorCode.AttemptContextBudget, why);
function parse<T>(schema: z.ZodType<T>, text: string | null | undefined) {
  if (!text) return;
  try {
    return schema.parse(JSON.parse(text));
  } catch {
    return undefined;
  } // 校验失败使用原始历史重建，不跳回未受保护的发送。
}
export function createWindowStore(
  db: Db,
  clock: Clock,
  opencode: OpencodeClient,
  scope: (owner: ContextOwner, sessionId: string) => unknown,
  users: (id: string) => string[],
) {
  const staging = createWindowPages(db);
  const catalogs = new Map<
    string,
    {
      epoch: string;
      names: Set<string>;
      selected: Set<string>;
      requestId: string;
      requested: Set<string>;
      loaded: string[];
      remaining: number;
      userId: string;
    }
  >();
  // 本进程的写入和续接同时更新索引与水位。冷启或其他连接修改后，逐页验证一次完整的有序链。
  const verifiedIndex = new Map<string, { digest: string; version: number }>();
  const dataVersion = () => db.get<{ data_version: number }>(sql`PRAGMA data_version`).data_version;
  function remember(id: string, state: WindowCheckpoint) {
    verifiedIndex.set(id, { digest: state.digest, version: dataVersion() });
    const first = verifiedIndex.keys().next().value;
    if (first && verifiedIndex.size > 128) verifiedIndex.delete(first);
  }
  function intact(sessionId: string, state: WindowCheckpoint) {
    const cached = verifiedIndex.get(sessionId);
    if (cached?.digest === state.digest && cached.version === dataVersion()) return true;
    let seq = 0,
      chain = '';
    while (seq < state.through) {
      const page = db
        .select()
        .from(entries)
        .where(and(eq(entries.sessionId, sessionId), gt(entries.seq, seq)))
        .orderBy(asc(entries.seq))
        .limit(128)
        .all();
      if (!page.length) return false;
      for (const item of page) {
        const e = parse(indexEntrySchema, item.entry);
        if (
          !e ||
          item.seq !== ++seq ||
          e.seq !== seq ||
          item.messageId !== e.id ||
          (seq === 1 && e.id !== state.first) ||
          (seq === state.through && e.id !== state.last)
        )
          return false;
        chain = digest([chain, e.digest]);
      }
    }
    if (seq !== state.through || chain !== state.digest) return false;
    remember(sessionId, state);
    return true;
  }
  const row = (id: string) => db.select().from(windows).where(eq(windows.sessionId, id)).get();
  function bind(owner: ContextOwner, at: Identity): Bound {
    const state = scope(owner, at.sessionId);
    if (state === undefined) throw conflict('No active window owner');
    return {
      ...at,
      owner,
      epoch: digest([2, owner.kind, owner.taskId ?? owner.id, at.sessionId, at.directory, state]),
    };
  }
  const same = (bound: Bound) => bind(bound.owner, bound).epoch === bound.epoch;
  function read(bound: Bound) {
    const saved = row(bound.sessionId);
    const valid = saved?.epoch === bound.epoch;
    const state =
      valid && saved.checkpoint && digest(saved.checkpoint) === saved.checksum
        ? parse(windowCheckpointSchema, saved.checkpoint)
        : undefined;
    const checkpoint =
      state && state.generation === saved?.generation && intact(bound.sessionId, state) ? state : undefined;
    const recovery = valid ? parse(recoverySchema, saved.recovery) : undefined;
    const progress = valid ? parse(progressSchema, saved.progress) : undefined;
    return {
      generation: saved?.generation ?? 0,
      checkpoint,
      reset: !!saved && (!valid || (!!saved.checkpoint && !checkpoint)),
      manual: valid && !!saved?.manual,
      progress,
      recovery,
    };
  }
  function save(
    bound: Bound,
    parent: number,
    reset: boolean,
    state: WindowCheckpoint | undefined,
    index: WindowIndexEntry[],
    pages?: number,
  ) {
    const { owner, epoch, sessionId } = bound;
    const current = read(bound);
    if (!same(bound) || current.generation !== parent || (!reset && current.reset))
      throw conflict('Window changed while preparing request');
    if ((pages && index.length) || (!state && (index.length || pages))) throw conflict('Unexpected index');
    const encoded = state ? JSON.stringify(state) : null;
    const write = {
      epoch,
      conversationId: owner.kind === 'assistant' ? owner.id : null,
      attemptId: owner.kind === 'attempt' ? owner.id : null,
      updatedAt: clock.now(),
      ...(reset || state
        ? { checkpoint: encoded, generation: state?.generation ?? parent, checksum: encoded ? digest(encoded) : null }
        : {}),
    };
    db.insert(windows)
      .values({ sessionId, ...write, generation: state?.generation ?? parent })
      .onConflictDoUpdate({ target: windows.sessionId, set: write })
      .run();
    if (reset) {
      verifiedIndex.delete(sessionId);
    }
    if (reset) db.delete(entries).where(eq(entries.sessionId, sessionId)).run();
    if (!state) {
      if (reset) staging.clear(sessionId);
      return;
    }
    // 在同一事务逐页验链、写入。任一页失效都会回滚水位、历史索引和发送凭据。
    const batches = pages ? staging.read({ ...bound, root: state.digest, parent }, pages) : [index];
    const prior = reset ? undefined : current.checkpoint;
    let seq = prior?.through ?? 0;
    let chain = prior?.digest ?? '';
    let first = prior?.first;
    let last: string | undefined;
    const counts = { history: 0, receipt: 0, pinned: 0, restricted: 0, ...prior?.counts };
    let parts = prior?.parts ?? 0;
    for (const batch of batches) {
      for (const e of batch) {
        if (e.seq !== ++seq) throw conflict('Non-contiguous history');
        first ??= e.id;
        last = e.id;
        chain = digest([chain, e.digest]);
        counts[e.disposition]++;
        parts += e.parts.length;
      }
      for (let i = 0; i < batch.length; i += 100)
        db.insert(entries)
          .values(
            batch.slice(i, i + 100).map((e) => ({ sessionId, seq: e.seq, messageId: e.id, entry: JSON.stringify(e) })),
          )
          .run();
    }
    if (
      state.parent !== parent ||
      state.generation !== parent + 1 ||
      state.through !== seq ||
      chain !== state.digest ||
      state.last !== last ||
      state.first !== first ||
      state.parts !== parts ||
      state.counts.pinned !== counts.pinned ||
      state.counts.receipt !== counts.receipt ||
      state.counts.history !== counts.history ||
      state.counts.restricted !== counts.restricted
    )
      throw conflict('Unverified coverage');
    staging.clear(sessionId);
    remember(sessionId, state);
  }
  function latest(sessionId: string, onlySent = false) {
    const value = db
      .select()
      .from(sends)
      .where(and(eq(sends.sessionId, sessionId), onlySent ? isNotNull(sends.receivedAt) : undefined))
      .orderBy(desc(sends.createdAt), desc(sql`rowid`))
      .get();
    const snapshot = value && parse(snapshotSchema, value.snapshot);
    if (!value || !snapshot) return;
    const w = snapshot.window;
    w.createdAt = value.createdAt;
    w.httpStatus = value.httpStatus;
    w.sentAt = value.receivedAt;
    w.delivery = snapshot.blocked ? 'blocked' : value.receivedAt === null ? 'prepared' : 'sent';
    return snapshot;
  }
  function reserve(bound: Bound, data: Reservation) {
    const { sessionId, owner } = bound;
    const { window: w, limit, blocked, after } = data.snapshot;
    if (
      data.epoch !== bound.epoch ||
      owner.id !== data.snapshot.ownerId ||
      w.covered !== w.eligible ||
      w.generation !== (data.checkpoint?.generation ?? data.parent) ||
      (!blocked && (!limit || after + w.margin + (w.stepReserve ?? 0) >= limit * 0.75)) ||
      data.selected.some((n) => !data.tools.includes(n))
    )
      throw conflict('Invalid send proof');
    return db.transaction(() => {
      const prior = read(bound);
      const recovery = prior.recovery;
      if (recovery && !recovery.used && !blocked && (after >= recovery.smallerThan || w.band !== 'overflow'))
        throw conflict('Overflow request did not shrink');
      save(bound, data.parent, data.reset, data.checkpoint, data.index, data.pages);
      const key = digest([bound.epoch, data.userId, w.step]);
      const snapshot = { ...data.snapshot, receipt: { ...data.snapshot.receipt, summarized: [], summaryText: null } };
      const old = db
        .select()
        .from(sends)
        .where(and(eq(sends.sessionId, sessionId), eq(sends.stepKey, key)))
        .get();
      if (old) {
        const previous = parse(snapshotSchema, old.snapshot);
        if (!previous?.blocked && !(old.httpStatus && old.httpStatus >= 400)) throw conflict('Step already dispatched');
        db.delete(sends).where(eq(sends.requestId, old.requestId)).run();
      }
      db.insert(sends)
        .values({
          sessionId,
          stepKey: key,
          requestId: w.requestId,
          generation: w.generation,
          createdAt: clock.now(),
          snapshot: JSON.stringify(snapshot),
        })
        .run();
      db.update(windows)
        .set({
          manual: false,
          progress: JSON.stringify(data.progress),
          ...(recovery && !recovery.used
            ? { recovery: JSON.stringify({ ...recovery, used: true, resumedUser: data.userId }) }
            : {}),
        })
        .where(eq(windows.sessionId, sessionId))
        .run();
      const oldest = db
        .select({ at: sql<number>`rowid` })
        .from(sends)
        .where(eq(sends.sessionId, sessionId))
        .orderBy(desc(sql`rowid`))
        .limit(1)
        .offset(127)
        .get();
      if (oldest)
        db.delete(sends)
          .where(and(eq(sends.sessionId, sessionId), lt(sql`rowid`, oldest.at)))
          .run();
    });
  }
  function received(sessionId: string, requestId: string, status: number) {
    return db
      .update(sends)
      .set({ receivedAt: clock.now(), httpStatus: status })
      .where(and(eq(sends.sessionId, sessionId), eq(sends.requestId, requestId), isNull(sends.receivedAt)))
      .returning({ id: sends.requestId })
      .get();
  }
  async function compact(bound: Bound, reason: 'manual' | 'overflow', signal?: AbortSignal) {
    const { sessionId, directory, owner } = bound;
    const saved = read(bound);
    const readHistory = async () =>
      activeWindow(await opencode.sessionMessages({ sessionId, directory, ...(signal && { signal }) }));
    const pending = await readHistory();
    signal?.throwIfAborted();
    // 不能把异步读取时旧的副本当作当前会话。纯追加可并入本次，撤回或更正则放弃。
    const previousRevision = pending.map((m) => revision(m, digest));
    const history = await readHistory();
    signal?.throwIfAborted();
    if (
      history.length < pending.length ||
      previousRevision.some((v, i) => !history[i] || revision(history[i], digest) !== v) ||
      history.slice(pending.length).some((m) => m.info.role === 'user')
    )
      throw conflict('Session changed during compaction');
    const valid = saved.checkpoint && verifyPrefix(history, saved.checkpoint, digest);
    const actual =
      owner.kind === 'assistant'
        ? users(owner.id)
        : history.filter((m) => m.info.role === 'user').map((m) => m.info.id);
    const plan = checkpoint(
      history,
      closedThrough(history, true),
      new Set(actual),
      digest,
      saved.generation,
      valid ? saved.checkpoint : undefined,
    );
    const previous = latest(sessionId, true);
    if (
      reason === 'overflow' &&
      (!previous ||
        saved.recovery?.intent === previous.window.intent ||
        plan?.state.unknown ||
        saved.checkpoint?.unknown ||
        history.some((m) => m.parts.some((p) => p.type === 'tool' && ['pending', 'running'].includes(p.state.status))))
    )
      throw conflict('Unsafe overflow replay');
    return db.transaction(() => {
      if (read(bound).generation !== saved.generation) {
        if (reason === 'manual' && read(bound).checkpoint?.last === plan?.state.last) return false;
        throw conflict('Newer checkpoint already committed');
      }
      signal?.throwIfAborted();
      if (!same(bound)) throw conflict('Authorization changed during compaction');
      if (!plan && reason === 'manual') {
        if (saved.reset || valid === false) save(bound, saved.generation, true, undefined, []);
        return false;
      }
      save(bound, saved.generation, saved.reset || valid === false, plan?.state, plan?.index ?? []);
      if (reason === 'overflow' && previous)
        db.update(windows)
          .set({
            recovery: JSON.stringify({ intent: previous.window.intent, smallerThan: previous.after, used: false }),
          })
          .where(eq(windows.sessionId, sessionId))
          .run();
      return true;
    });
  }
  function verified(bound: Bound) {
    const saved = row(bound.sessionId);
    if (!same(bound) || (saved && saved.epoch !== bound.epoch)) throw conflict('Authorization changed');
    return read(bound);
  }
  const deny = (why = 'capability unavailable') => new AppError(ErrorCode.McpToolNotAllowed, 'Recall refused: ' + why);
  function catalog(bound: Bound) {
    const available = catalogs.get(bound.sessionId);
    if (!available || available.epoch !== bound.epoch || !same(bound)) throw deny();
    return available;
  }
  function entry(sessionId: string, messageId: string) {
    const saved = db
      .select({ entry: entries.entry })
      .from(entries)
      .where(and(eq(entries.sessionId, sessionId), eq(entries.messageId, messageId)))
      .get();
    if (!saved) return;
    const row = parse(indexEntrySchema, saved.entry);
    if (!row || row.id !== messageId) throw deny();
    return row;
  }
  return {
    bind,
    stage(bound: Bound, input: z.infer<typeof pageKey> | z.infer<typeof pageInput>) {
      return db.transaction(() => {
        if (input.epoch !== bound.epoch || input.parent !== read(bound).generation || !same(bound))
          throw conflict('Outdated source page');
        return 'entries' in input ? staging.stage(bound.owner, input) : staging.resume(input);
      });
    },
    has: (id: string) => !!row(id),
    read,
    reserve,
    received,
    latest,
    compact,
    verified,
    entry,
    visible(owner: ContextOwner, at: Identity) {
      const saved = row(at.sessionId);
      if (!saved || scope(owner, at.sessionId) === undefined) return false;
      const bound = bind(owner, at);
      return saved.epoch === bound.epoch && !read(bound).reset;
    },
    delivered(data: Reservation) {
      // 一次显式加载最多覆盖后续三步，允许在调用前先查项目等前置对象。
      // 以实际收到响应的定义为准。换用户轮、换授权或移出目录后立即失效。
      const prior = catalogs.get(data.sessionId);
      const same = prior && prior.epoch === data.epoch && prior.userId === data.userId;
      const remaining = same ? (prior.requested.size ? 2 : Math.max(0, prior.remaining - 1)) : 0;
      const names = same && remaining ? (prior.requested.size ? [...prior.requested] : prior.loaded) : [];
      catalogs.delete(data.sessionId);
      catalogs.set(data.sessionId, {
        epoch: data.epoch,
        names: new Set(data.tools),
        selected: new Set(data.selected),
        requestId: data.snapshot.window.requestId,
        requested: new Set(),
        loaded: names.filter((n) => data.selected.includes(n)),
        remaining,
        userId: data.userId,
      });
      const oldest = catalogs.keys().next().value;
      if (oldest && catalogs.size > 128) catalogs.delete(oldest);
    },
    permitted(bound: Bound, requestId: string, name: string) {
      const c = catalog(bound);
      return c.requestId === requestId && c.selected.has(name);
    },
    requested(bound: Bound, userId: string) {
      const c = catalogs.get(bound.sessionId);
      if (!c || c.epoch !== bound.epoch || c.userId !== userId) return [];
      return c.requested.size ? [...c.requested] : c.loaded;
    },
    discover(bound: Bound, query: string) {
      const names = [...catalog(bound).names].filter((name) => name.toLowerCase().includes(query.toLowerCase())).sort();
      return names.length ? names.join('\n') : 'No matching tools in this session.';
    },
    load(bound: Bound, names: string[]) {
      const c = catalog(bound);
      const next = new Set([...c.requested, ...names]);
      if (next.size > 3 || names.some((name) => !c.names.has(name))) throw deny();
      c.requested = next;
    },
    async source(bound: Bound, id: string, partId: string, signal?: AbortSignal, agent?: string) {
      const stored = entry(bound.sessionId, id);
      if (!stored) return;
      const { sessionId, directory, owner } = bound;
      const valid = verified(bound).checkpoint;
      if (!valid || stored.seq > valid.through || stored.disposition === 'restricted')
        throw deny('source outside active scope');
      const row = await opencode.sessionMessage({ sessionId, directory, messageId: id, ...(signal && { signal }) });
      if (!row || revision(row, digest) !== stored.digest) throw deny('source revision changed');
      if (verified(bound).checkpoint?.digest !== valid.digest) throw deny('checkpoint changed');
      const p = row.parts.find((p) => p.id === partId && p.messageID === id && p.sessionID === sessionId);
      if (
        p?.type === 'text' &&
        !p.ignored &&
        !p.synthetic &&
        !sensitiveContext.test(p.text) &&
        (row.info.role === 'assistant' || (owner.kind === 'assistant' && users(owner.id).includes(id)))
      )
        return p.text;
      if (
        p?.type === 'tool' &&
        !p.tool.endsWith('_recall') &&
        !p.tool.endsWith('_inspect_session_request') &&
        !(p.state.status === 'completed' && p.state.attachments?.length)
      ) {
        const allowed = await sourcePolicy(
          opencode,
          { sessionId, directory },
          agent ?? ('agent' in row.info ? row.info.agent : row.info.mode),
          signal,
        );
        const c = catalogs.get(sessionId);
        if (
          !allowed(p.tool, p.state.input) ||
          (!c && !['read', 'glob', 'grep'].includes(p.tool)) ||
          (c && !catalog(bound).names.has(p.tool)) ||
          verified(bound).checkpoint?.digest !== valid.digest
        )
          throw deny('tool permission changed');
        const text =
          p.state.status === 'completed' ? p.state.output : p.state.status === 'error' ? p.state.error : undefined;
        if (text && !sensitiveContext.test(text)) return text;
      }
      throw deny('unavailable or restricted content');
    },
    cancelManual(sessionId: string) {
      db.update(windows)
        .set({ manual: false })
        .where(and(eq(windows.sessionId, sessionId), eq(windows.manual, true)))
        .run();
    },
    queue(bound: Bound) {
      db.transaction(() => {
        const s = read(bound);
        save(bound, s.generation, s.reset, undefined, []);
        db.update(windows).set({ manual: true }).where(eq(windows.sessionId, bound.sessionId)).run();
      });
    },
    list(sessionId: string, after: number, limit: number) {
      return db
        .select()
        .from(entries)
        .where(and(eq(entries.sessionId, sessionId), gt(entries.seq, after)))
        .orderBy(asc(entries.seq))
        .limit(limit)
        .all()
        .map((e) => indexEntrySchema.parse(JSON.parse(e.entry)));
    },
    forget(sessionId: string) {
      staging.clear(sessionId);
      verifiedIndex.delete(sessionId);
      catalogs.delete(sessionId);
      db.delete(windows).where(eq(windows.sessionId, sessionId)).run();
    },
  };
}
export type WindowStore = ReturnType<typeof createWindowStore>;
