import type { ExternalMcpTransport } from '@aw/shared';
import { index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';
import { credentialsTable } from '../credentials/credentials.table.ts';

/** 应用自管的外部 MCP 服务器；敏感环境变量与请求头密文存 credentials 表，不改用户本机 opencode 配置。 */
export const managedMcpServersTable = sqliteTable(
  'managed_mcp_servers',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    transport: text('transport').$type<ExternalMcpTransport>().notNull(),
    /** JSON `string[]` for local stdio servers. */
    command: text('command'),
    cwd: text('cwd'),
    url: text('url'),
    /** JSON `string[]` of configured environment variable names (values live in credentials). */
    envKeys: text('env_keys').notNull().default('[]'),
    envCredentialId: text('env_credential_id').references(() => credentialsTable.id, { onDelete: 'set null' }),
    /** JSON `string[]` of configured HTTP header names (values live in credentials). */
    headerKeys: text('header_keys').notNull().default('[]'),
    headerCredentialId: text('header_credential_id').references(() => credentialsTable.id, { onDelete: 'set null' }),
    timeoutMs: integer('timeout_ms'),
    enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [
    uniqueIndex('managed_mcp_servers_name_idx').on(t.name),
    index('managed_mcp_servers_updated_idx').on(t.updatedAt),
  ],
);
