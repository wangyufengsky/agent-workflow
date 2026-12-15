import { createHash } from 'node:crypto';
import { AppError, ErrorCode, indexEntrySchema } from '@aw/shared';
import { and, desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import type { Db } from '../../core/db/database.ts';
import { windowPages as pages } from './context-windows.table.ts';
import type { ContextOwner } from './opencode.context-owner.ts';

export const pageKey = z.object({
  sessionId: z.string().min(1),
  directory: z.string().min(1),
  epoch: z.string(),
  parent: z.number().int().nonnegative(),
  root: z.string().regex(/^[a-f0-9]{64}$/),
});
type Key = z.infer<typeof pageKey>;
const entries = z.array(indexEntrySchema).min(1).max(128);
export const pageInput = pageKey.extend({ page: z.number().int().nonnegative(), entries });
const digest = (previous: string, value: unknown) =>
  createHash('sha256')
    .update(JSON.stringify([previous, value]))
    .digest('hex');

function conflict() {
  return new AppError(ErrorCode.AttemptContextBudget, 'Incomplete or obsolete source index');
}

/** 页只包含来源坐标与摘要指纹，只有最终的发送事务能把它转为可查询索引。 */
export function createWindowPages(db: Db) {
  const match = (k: Key) =>
    and(eq(pages.sessionId, k.sessionId), eq(pages.epoch, k.epoch), eq(pages.parent, k.parent), eq(pages.root, k.root));
  function clear(id: string) {
    db.delete(pages).where(eq(pages.sessionId, id)).run();
  }
  function cursor(k: Key) {
    const last = db
      .select({ page: pages.page, chain: pages.chain })
      .from(pages)
      .where(match(k))
      .orderBy(desc(pages.page))
      .get();
    return last ? { next: last.page + 1, chain: last.chain } : { next: 0, chain: '' };
  }
  function stage(owner: ContextOwner, data: z.infer<typeof pageInput>) {
    const { sessionId, epoch, parent, root, page, entries } = data;
    if (page === 0) clear(sessionId);
    const prev = cursor(data);
    if (prev.next !== page) throw conflict();
    db.insert(pages)
      .values({
        sessionId,
        epoch,
        parent,
        root,
        page,
        conversationId: owner.kind === 'assistant' ? owner.id : null,
        attemptId: owner.kind === 'attempt' ? owner.id : null,
        entries: JSON.stringify(entries),
        chain: digest(prev.chain, entries),
      })
      .run();
    return { next: page + 1 };
  }
  function* read(k: Key, count: number) {
    if (cursor(k).next !== count) throw conflict();
    let chain = '';
    for (let page = 0; page < count; page++) {
      const batch = db
        .select()
        .from(pages)
        .where(and(match(k), eq(pages.page, page)))
        .get();
      if (!batch) throw conflict();
      const current = entries.parse(JSON.parse(batch.entries));
      chain = digest(chain, current);
      if (chain !== batch.chain) throw conflict();
      yield current;
    }
  }
  function resume(k: Key) {
    // 中断后只信任连续且内容一致的已保存页。损坏的暂存不影响在用版本。
    const state = cursor(k);
    try {
      for (const _page of read(k, state.next)) {
        /* 验证整条暂存链，内存仅驻留一页。 */
      }
      return state;
    } catch {
      clear(k.sessionId);
      return { next: 0, chain: '' };
    }
  }
  return { clear, stage, resume, read };
}
