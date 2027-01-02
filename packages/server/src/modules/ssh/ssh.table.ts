import type { SshAuthKind, SshHostKey } from '@aw/shared';
import { integer, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { credentialsTable } from '../credentials/credentials.table.ts';
import { projectsTable } from '../projects/projects.table.ts';

export const sshServersTable = sqliteTable('ssh_servers', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  environment: text('environment').notNull(),
  host: text('host').notNull(),
  port: integer('port').notNull(),
  username: text('username').notNull(),
  authKind: text('auth_kind').$type<SshAuthKind>().notNull(),
  keyPath: text('key_path').notNull(),
  credentialId: text('credential_id').references(() => credentialsTable.id),
  initialDirectory: text('initial_directory').notNull(),
  notes: text('notes').notNull(),
  jumpServerId: text('jump_server_id'),
  hostKey: text('host_key', { mode: 'json' }).$type<SshHostKey>(),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
});

export const projectSshServersTable = sqliteTable(
  'project_ssh_servers',
  {
    projectId: text('project_id')
      .notNull()
      .references(() => projectsTable.id, { onDelete: 'cascade' }),
    serverId: text('server_id')
      .notNull()
      .references(() => sshServersTable.id, { onDelete: 'cascade' }),
  },
  (t) => [primaryKey({ columns: [t.projectId, t.serverId] })],
);
