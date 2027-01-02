import { AppError, ErrorCode, type SshConfig, type SshHostKey } from '@aw/shared';
import { asc, eq } from 'drizzle-orm';
import type { Db } from '../../core/db/database.ts';
import { projectSshServersTable as links, sshServersTable as servers } from './ssh.table.ts';

export type StoredServer = typeof servers.$inferSelect;
export function sshRepo(db: Db) {
  const get = (id: string) => {
    const row = db.select().from(servers).where(eq(servers.id, id)).get();
    if (!row) throw new AppError(ErrorCode.NotFound, 'SSH server not found');
    return row;
  };
  return {
    get,
    hasServers: () => !!db.select({ id: servers.id }).from(servers).limit(1).get(),
    list: () => db.select().from(servers).orderBy(asc(servers.createdAt)).all(),
    projects: (id: string) =>
      db
        .select()
        .from(links)
        .where(eq(links.serverId, id))
        .all()
        .map((l) => l.projectId),
    save(
      { projectIds, ...config }: SshConfig,
      id: string,
      createdAt: number,
      updatedAt: number,
      credentialId: string | null,
      hostKey: SshHostKey | null,
    ) {
      const row = { ...config, jumpServerId: config.jumpServerId ?? null, credentialId, hostKey, updatedAt };
      db.insert(servers)
        .values({ ...row, id, createdAt })
        .onConflictDoUpdate({ target: servers.id, set: row })
        .run();
      db.delete(links).where(eq(links.serverId, id)).run();
      for (const projectId of new Set(projectIds)) db.insert(links).values({ projectId, serverId: id }).run();
    },
    verify(id: string, hostKey: SshHostKey, credentialId: string | null) {
      db.update(servers).set({ hostKey, credentialId }).where(eq(servers.id, id)).run();
    },
    remove: (id: string) => db.delete(servers).where(eq(servers.id, id)).run(),
  };
}
