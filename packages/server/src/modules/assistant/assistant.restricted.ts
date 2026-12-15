import { existsSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DispatchStatus as D } from '@aw/shared';
import { and, eq, inArray, or } from 'drizzle-orm';
import type { Db } from '../../core/db/database.ts';
import type { Logger } from '../../core/logger.ts';
import type { OpencodeClient } from '../opencode/index.ts';
import {
  assistantDispatches as journal,
  assistantRestrictedSessions as temporary,
} from './assistant.dispatch.table.ts';
import { intentConflict } from './assistant.dispatch.ts';
import { assistantConversationsTable as chats } from './assistant.table.ts';

// 清理凭据不依赖运行时是否在线。对账仍需要的物理会话一直保留到该批最后一项有结论。
export function createRestrictedSessions(
  { db, log, opencode }: { db: Db; log: Logger; opencode: OpencodeClient },
  directory: string,
) {
  const root = join(directory, 'automatic');
  const active = new Set<string>();
  const deleting = new Map<string, Promise<void>>();
  const byId = (id: string) => eq(temporary.messageId, id);
  function path(id: string) {
    if (!/^msg_[a-zA-Z0-9_-]+$/.test(id)) throw intentConflict();
    const dir = join(root, id);
    if ((existsSync(root) && realpathSync(root) !== root) || (existsSync(dir) && realpathSync(dir) !== dir))
      throw intentConflict();
    return dir;
  }
  function scrub(id: string) {
    try {
      const dir = path(id);
      rmSync(join(dir, 'opencode.json'), { force: true });
      return dir;
    } catch {
      log.warn({ messageId: id }, 'private configuration cleanup failed');
      return;
    }
  }
  function clean({ messageId, sessionId, turnId }: typeof temporary.$inferSelect) {
    if (active.has(messageId) || deleting.has(messageId)) return;
    const dir = scrub(messageId);
    if (!dir) return;
    const unresolved = db
      .select({ id: journal.id })
      .from(journal)
      .where(
        and(
          eq(journal.turnId, turnId),
          eq(journal.messageId, messageId),
          inArray(journal.status, [D.Sending, D.Accepted, D.Uncertain]),
        ),
      )
      .get();
    if (unresolved) return;
    if (sessionId) {
      if (!opencode.isConnected()) return;
      const retained = db
        .select({ id: chats.id })
        .from(chats)
        .where(or(eq(chats.opencodeSessionId, sessionId), eq(chats.retiredSessionId, sessionId)))
        .get();
      if (retained) {
        log.warn({ messageId }, 'refusing to remove a retained conversation session');
        return;
      }
    }
    const done = sessionId ? opencode.deleteSession({ sessionId, directory: dir }) : Promise.resolve();
    const task = done
      .then(() => {
        rmSync(dir, { recursive: true, force: true });
        db.delete(temporary).where(byId(messageId)).run();
      })
      .catch(() => log.warn({ messageId }, 'private session cleanup will be retried'))
      .finally(() => {
        deleting.delete(messageId);
      });
    deleting.set(messageId, task);
  }
  return {
    path,
    scrub,
    prepare(ownerId: string, turnId: number, messageId: string) {
      const dir = path(messageId);
      mkdirSync(root, { recursive: true, mode: 0o700 });
      mkdirSync(dir, { mode: 0o700 });
      db.insert(temporary).values({ messageId, turnId, ownerId }).run();
      active.add(messageId);
      return dir;
    },
    bind(messageId: string, sessionId: string) {
      db.update(temporary).set({ sessionId }).where(byId(messageId)).run();
    },
    finish(messageId: string) {
      active.delete(messageId);
      const row = db.select().from(temporary).where(byId(messageId)).get();
      if (row) clean(row);
    },
    sweep(ownerId?: string) {
      const rows = db
        .select()
        .from(temporary)
        .where(ownerId === undefined ? undefined : eq(temporary.ownerId, ownerId))
        .all();
      for (const row of rows) clean(row);
    },
    async dispose() {
      for (const id of active) scrub(id);
      await Promise.allSettled(deleting.values());
    },
  };
}
