import { z } from 'zod';
import { settingsSchema } from '../constants/settings.ts';
import {
  createDbConnectionRequestSchema,
  dbCatalogsSchema,
  dbConnectionSchema,
  dbSchemaSchema,
  dbSelectionSchema,
  dbTestResultSchema,
  updateDbConnectionRequestSchema,
} from '../contracts/api/databases.ts';
import { databaseInvestigationSchema } from '../contracts/mcp/database-investigation.ts';
import { dbQueryInputSchema, dbQueryOutputSchema } from '../contracts/mcp/db-tools.ts';
import { EntityKind, InputRef } from '../enums/entity.ts';
import { OperationRisk } from '../enums/system.ts';
import { defineOperationContract } from './define.ts';

const byId = z.object({ id: z.string() });
const common = { expose: { palette: false, assistant: true } } as const;

export const checkClickhouseDriverOp = defineOperationContract({
  id: 'databases.checkClickhouseDriver',
  title: 'op.databases.checkClickhouseDriver',
  description: 'Check local JDBC files and locate Java without connecting to a database',
  input: settingsSchema.pick({ 'databases.clickhouseJdbcJar': true, 'databases.clickhouseMavenRepository': true }),
  output: z.object({ driverPath: z.string(), java: z.string() }),
  risk: OperationRisk.Read,
  http: { method: 'POST', path: '/databases/clickhouse/check-driver' },
  expose: { palette: false, assistant: false },
  credentialFields: [],
});

export const checkOracleDriverOp = defineOperationContract({
  id: 'databases.checkOracleDriver',
  title: 'op.databases.checkOracleDriver',
  description: 'Check local ojdbc8 files and locate Java without connecting to a database',
  input: settingsSchema.pick({ 'databases.oracleJdbcJar': true, 'databases.oracleMavenRepository': true }),
  output: z.object({ driverPath: z.string(), java: z.string() }),
  risk: OperationRisk.Read,
  http: { method: 'POST', path: '/databases/oracle/check-driver' },
  expose: { palette: false, assistant: false },
  credentialFields: [],
});

export const listDbConnectionsOp = defineOperationContract({
  ...common,
  id: 'databases.list',
  title: 'op.databases.list',
  description: 'Database connections (without passwords)',
  input: z.object({}),
  output: z.object({ items: z.array(dbConnectionSchema) }),
  risk: OperationRisk.Read,
  http: { method: 'GET', path: '/db-connections' },
  credentialFields: [],
});

export const createDbConnectionOp = defineOperationContract({
  ...common,
  id: 'databases.create',
  title: 'op.databases.create',
  description:
    'Add a database connection (MySQL, PostgreSQL, openGauss / GaussDB, SQL Server, GoldenDB, ClickHouse, Oracle) that AI sessions of linked projects may query read-only',
  input: createDbConnectionRequestSchema,
  output: dbConnectionSchema,
  risk: OperationRisk.Write,
  http: { method: 'POST', path: '/db-connections', status: 201 },
  credentialFields: ['password'],
  produces: { kind: EntityKind.DbConnection, ref: (connection) => ({ id: connection.id, title: connection.name }) },
});

export const updateDbConnectionOp = defineOperationContract({
  ...common,
  id: 'databases.update',
  refs: { id: InputRef.DbConnection },
  title: 'op.databases.update',
  description: 'Change a database connection; the password changes only when given',
  input: updateDbConnectionRequestSchema,
  output: dbConnectionSchema,
  risk: OperationRisk.Write,
  http: { method: 'PATCH', path: '/db-connections/:id' },
  credentialFields: ['password'],
});

export const deleteDbConnectionOp = defineOperationContract({
  ...common,
  id: 'databases.delete',
  refs: { id: InputRef.DbConnection },
  title: 'op.databases.delete',
  description: 'Delete a database connection and its stored password; projects lose it',
  input: byId,
  output: z.void(),
  risk: OperationRisk.Critical,
  http: { method: 'DELETE', path: '/db-connections/:id' },
  credentialFields: [],
});

export const testDbConnectionOp = defineOperationContract({
  ...common,
  id: 'databases.test',
  title: 'op.databases.test',
  description: 'Connect to the database and report the server version and actual database or the error',
  input: byId,
  output: dbTestResultSchema,
  risk: OperationRisk.Read,
  http: { method: 'POST', path: '/db-connections/:id/test' },
  credentialFields: [],
});

export const dbCatalogsOp = defineOperationContract({
  ...common,
  id: 'databases.catalogs',
  title: 'op.databases.catalogs',
  description: 'List databases visible to the connection account and the initial database (null when none selected)',
  input: byId,
  output: dbCatalogsSchema,
  risk: OperationRisk.Read,
  http: { method: 'GET', path: '/db-connections/:id/catalogs' },
  credentialFields: [],
});

export const dbSchemaOp = defineOperationContract({
  ...common,
  id: 'databases.schema',
  title: 'op.databases.schema',
  description: 'Tables and columns of the requested database. Use databases.catalogs to list choices.',
  input: byId.extend({ database: dbSelectionSchema }),
  output: dbSchemaSchema,
  risk: OperationRisk.Read,
  http: { method: 'GET', path: '/db-connections/:id/schema' },
  credentialFields: [],
});

export const queryDbOp = defineOperationContract({
  ...common,
  id: 'databases.query',
  title: 'op.databases.query',
  description:
    "Run one read-only statement in the connection's dialect (SELECT, and SHOW / DESCRIBE / EXPLAIN where the database has them) on a connection; rows and time are limited",
  input: z.object({
    id: z.string(),
    database: dbSelectionSchema,
    sql: dbQueryInputSchema.shape.sql,
    limit: dbQueryInputSchema.shape.limit,
  }),
  output: dbQueryOutputSchema,
  risk: OperationRisk.Read,
  http: { method: 'POST', path: '/db-connections/:id/query' },
  credentialFields: [],
});

/** 读取当前任务或助手会话的调查记录，供活动详情展示。 */
export const listDatabaseInvestigationsOp = defineOperationContract({
  id: 'databases.investigations',
  title: 'op.databases.investigations',
  description: 'Read database investigation activity for a task or assistant conversation',
  input: z.object({ kind: z.enum(['task', 'assistant']), id: z.string() }),
  output: z.object({ items: z.array(databaseInvestigationSchema) }),
  risk: OperationRisk.Read,
  http: { method: 'GET', path: '/database-investigations/:kind/:id' },
  expose: { palette: false, assistant: false },
  credentialFields: [],
});
