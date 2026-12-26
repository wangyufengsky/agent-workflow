import { createHash, randomUUID } from 'node:crypto';
import {
  AppError,
  type CreateDbConnectionRequest,
  CredentialKind,
  DB_QUERY_MAX_ROWS,
  type DbCatalogs,
  type DbConnectionDTO,
  type DbDescribeInput,
  type DbDescribeOutput,
  type DbQueryOutput,
  type DbSchemaDTO,
  type DbTestResultDTO,
  DbTlsMode,
  DbType,
  ErrorCode,
  type UpdateDbConnectionRequest,
} from '@aw/shared';
import type { Clock } from '../../core/clock.ts';
import type { Db } from '../../core/db/database.ts';
import type { Logger } from '../../core/logger.ts';
import type { CredentialsService } from '../credentials/index.ts';
import type { DbDriver, DbTarget } from './databases.driver.ts';
import { createDatabasesRepo, type DbConnection } from './databases.repo.ts';
import { assertReadOnlySql } from './databases.sql.ts';
import { type ClickhouseSettings, resolveClickhouseJdbc } from './drivers/clickhouse-jdbc.ts';
import { ORACLE_SERVICE_NAME_PATTERN } from './drivers/oracle.ts';
import { type OracleSettings, resolveOracleJdbc } from './drivers/oracle-jdbc.ts';

export type DatabasesServiceDeps = {
  env: NodeJS.ProcessEnv;
  db: Db;
  clock: Clock;
  log: Logger;
  credentials: CredentialsService;
  /** The driver of each database type (24 §1). */
  drivers: Readonly<Record<DbType, DbDriver>>;
  /** `DB_QUERY_TIMEOUT_MS` in production; tests shorten it. */
  queryTimeoutMs: number;
};

const toDto = ({ credentialId: _credential, ...connection }: DbConnection): DbConnectionDTO => connection;

function assertConnectionTls(type: DbType, tlsMode: DbTlsMode): void {
  if (tlsMode !== DbTlsMode.NoVerify) return;
  if (type === DbType.Clickhouse) {
    throw new AppError(ErrorCode.ValidationFailed, 'ClickHouse requires certificate verification when TLS is enabled', {
      issues: [{ path: ['tlsMode'], message: 'Use TLS with certificate verification or disable TLS' }],
    });
  }
  if (type === DbType.Oracle) {
    throw new AppError(ErrorCode.ValidationFailed, 'Oracle requires certificate verification when TLS is enabled', {
      issues: [{ path: ['tlsMode'], message: 'Use TLS with certificate verification or disable TLS' }],
    });
  }
}

function assertConnectionDatabase(type: DbType, database: string): void {
  if (type !== DbType.Oracle) return;
  const trimmed = database.trim();
  if (trimmed === '') {
    throw new AppError(ErrorCode.ValidationFailed, 'Oracle requires a service name', {
      issues: [{ path: ['database'], message: 'Enter the Oracle service name, for example FREEPDB1' }],
    });
  }
  if (!ORACLE_SERVICE_NAME_PATTERN.test(trimmed)) {
    throw new AppError(ErrorCode.ValidationFailed, 'Invalid Oracle service name', {
      issues: [{ path: ['database'], message: 'Use letters, digits, underscores, dots or hyphens only' }],
    });
  }
}

/**
 * Project databases (D07, 11 §9): connections with their password in the credentials module, project links, schema
 * browsing, and the read-only access of the AI's database tools (12 §6.9–6.11).
 */
export function createDatabasesService({
  env,
  db,
  clock,
  log,
  credentials,
  drivers,
  queryTimeoutMs,
}: DatabasesServiceDeps) {
  const repo = createDatabasesRepo(db);
  const grantListeners = new Set<() => void>();
  const grantChanged = () => {
    for (const listener of grantListeners) listener();
  };

  function get(id: string): DbConnection {
    const connection = repo.find(id);
    if (connection === undefined) {
      throw new AppError(ErrorCode.DbConnectionNotFound, `Database connection ${id} not found`, { id });
    }
    return connection;
  }

  function assertNameFree(name: string, id?: string): void {
    const existing = repo.findByName(name);
    if (existing !== undefined && existing.id !== id) {
      throw new AppError(ErrorCode.DbConnectionAlreadyExists, `A connection named ${name} exists`, { name });
    }
  }

  /** The connection's driver and where to connect, with its password. */
  async function access(connection: DbConnection, database?: string): Promise<{ driver: DbDriver; target: DbTarget }> {
    if (connection.type === DbType.Oracle && database !== undefined && database !== connection.database) {
      throw new AppError(ErrorCode.ValidationFailed, 'Oracle connections cannot switch service per request', {
        issues: [
          { path: ['database'], message: 'Edit the connection service name to connect to another Oracle service' },
        ],
      });
    }
    const target = {
      host: connection.host,
      port: connection.port,
      database: database ?? connection.database,
      username: connection.username,
      password: await credentials.reveal(connection.credentialId),
      tlsMode: connection.tlsMode,
    };
    return { driver: drivers[connection.type], target };
  }

  /** A connection the project's AI sessions may use, by its name. */
  function linked(projectId: string, name: string): DbConnection {
    const connection = repo.listByProject(projectId).find((c) => c.name === name);
    if (connection === undefined) {
      throw new AppError(ErrorCode.DbConnectionNotFound, `No database connection ${name} for this project`, {
        connection: name,
      });
    }
    return connection;
  }

  async function readOnlyQuery(connection: DbConnection, sql: string, limit: number | undefined, database?: string) {
    const preparedSql = assertReadOnlySql(sql, connection.type);
    const { driver, target } = await access(connection, database);
    const started = clock.now();
    const result = await driver.readOnlyQuery(target, preparedSql, {
      maxRows: limit ?? DB_QUERY_MAX_ROWS,
      timeoutMs: queryTimeoutMs,
    });
    return { ...result, elapsedMs: clock.now() - started };
  }

  function linkedById(projectId: string, id: string): DbConnection {
    const connection = repo.listByProject(projectId).find((record) => record.id === id);
    if (!connection) throw new AppError(ErrorCode.DbConnectionNotFound, 'Database is no longer linked to this project');
    return connection;
  }

  async function catalogs(connection: DbConnection): Promise<DbCatalogs> {
    const { driver, target } = await access(connection);
    const [{ database }, databases] = await Promise.all([driver.probe(target), driver.catalogs(target)]);
    return { database, databases };
  }

  function schemaAccess(connection: DbConnection, database?: string) {
    const selected = database ?? connection.database;
    if (!selected && (connection.type === DbType.Mysql || connection.type === DbType.Goldendb)) {
      throw new AppError(ErrorCode.ValidationFailed, 'Select a database before browsing tables', {
        issues: [{ path: ['database'], message: 'List visible databases first and pass database to browse tables' }],
      });
    }
    if (!selected && connection.type === DbType.Oracle) {
      throw new AppError(ErrorCode.ValidationFailed, 'Set an Oracle service name before browsing tables', {
        issues: [{ path: ['database'], message: 'Enter the Oracle service name in the connection settings' }],
      });
    }
    return access(connection, database);
  }

  async function describe(
    connection: DbConnection,
    { table, database, listDatabases }: Omit<DbDescribeInput, 'connection'>,
  ): Promise<DbDescribeOutput> {
    if (listDatabases) {
      if (table !== undefined || database !== undefined)
        throw new AppError(ErrorCode.ValidationFailed, 'Omit database and table when listing databases');
      return catalogs(connection);
    }
    const { driver, target } = await schemaAccess(connection, database);
    if (table === undefined) return { tables: await driver.tables(target) };
    const [columns, indexes] = await Promise.all([driver.columns(target, table), driver.indexes(target, table)]);
    if (columns.length === 0) {
      throw new AppError(ErrorCode.ValidationFailed, `Table ${table} does not exist`, {
        issues: [{ path: ['table'], message: 'no such table; call db_describe without table to list them' }],
      });
    }
    return { columns: columns.map(({ table: _table, ...column }) => column), indexes };
  }

  return {
    async checkClickhouseDriver(settings: ClickhouseSettings) {
      const { location, java } = await resolveClickhouseJdbc(settings, env);
      return { driverPath: location.label, java };
    },
    async checkOracleDriver(settings: OracleSettings) {
      const { location, java } = await resolveOracleJdbc(settings, env);
      return { driverPath: location.label, java };
    },
    list: (): DbConnectionDTO[] => repo.list().map(toDto),
    get: (id: string): DbConnectionDTO => toDto(get(id)),

    async create({ password, database = '', ...fields }: CreateDbConnectionRequest): Promise<DbConnectionDTO> {
      assertConnectionTls(fields.type, fields.tlsMode);
      assertConnectionDatabase(fields.type, database);
      assertNameFree(fields.name);
      const credentialId = await credentials.create(CredentialKind.DbPassword, password);
      const now = clock.now();
      const id = randomUUID();
      repo.insert({ ...fields, database, id, credentialId, createdAt: now, updatedAt: now });
      log.info({ connectionId: id }, 'database connection added');
      return toDto(get(id));
    },

    async update({ id, password, ...changes }: UpdateDbConnectionRequest): Promise<DbConnectionDTO> {
      const connection = get(id);
      const type = changes.type ?? connection.type;
      assertConnectionTls(type, changes.tlsMode ?? connection.tlsMode);
      assertConnectionDatabase(type, changes.database ?? connection.database);
      if (changes.name !== undefined) assertNameFree(changes.name, id);
      if (password !== undefined) await credentials.replace(connection.credentialId, password);
      repo.update(id, { ...changes, updatedAt: Math.max(clock.now(), connection.updatedAt + 1) });
      grantChanged();
      return toDto(get(id));
    },

    /** Projects lose the connection with it (cascade); its password is deleted. */
    delete(id: string): void {
      const connection = get(id);
      db.transaction((tx) => createDatabasesRepo(tx).delete(id));
      credentials.remove(connection.credentialId);
      grantChanged();
      log.info({ connectionId: id }, 'database connection deleted');
    },

    /** A failed connection is the answer here, not an error. */
    async test(id: string): Promise<DbTestResultDTO> {
      const { driver, target } = await access(get(id));
      try {
        return { ok: true, ...(await driver.probe(target)), error: null };
      } catch (err) {
        if (!(err instanceof AppError && err.code === ErrorCode.DbConnectionFailed)) throw err;
        const message = err.details?.driverMessage;
        return {
          ok: false,
          serverVersion: null,
          database: null,
          error: typeof message === 'string' ? message : err.message,
        };
      }
    },

    catalogs: (id: string) => catalogs(get(id)),

    async schema(id: string, database?: string): Promise<DbSchemaDTO> {
      const { driver, target } = await schemaAccess(get(id), database);
      const [tables, columns] = await Promise.all([driver.tables(target), driver.columns(target)]);
      const byTable = Map.groupBy(columns, (c) => c.table);
      return {
        tables: tables.map((table) => ({
          ...table,
          columns: (byTable.get(table.name) ?? []).map(({ table: _table, ...column }) => column),
        })),
      };
    },

    linkedIds: (projectId: string): string[] => repo.listByProject(projectId).map((c) => c.id),
    /** Connections the project's AI sessions may query (12 §6.9). */
    forProject: (projectId: string): DbConnectionDTO[] => repo.listByProject(projectId).map(toDto),
    setProjectLinks(projectId: string, connectionIds: readonly string[]): void {
      for (const id of connectionIds) get(id);
      db.transaction((tx) => createDatabasesRepo(tx).setProjectLinks(projectId, connectionIds));
      grantChanged();
    },
    onInvestigationGrantChanged(listener: () => void) {
      grantListeners.add(listener);
      return () => grantListeners.delete(listener);
    },
    investigationGrant(projectId: string, name: string) {
      const match = repo.investigationGrant(projectId, name);
      if (!match) return undefined;
      const { c, grantId } = match;
      const fingerprint = createHash('sha256')
        .update(JSON.stringify([projectId, c.id, grantId, c.updatedAt]))
        .digest('hex');
      return { id: c.id, name: c.name, type: c.type, fingerprint };
    },

    /** `db_describe` (12 §6.10): the tables, or one table's columns and indexes. */
    describe: (
      projectId: string,
      name: string,
      input: Omit<DbDescribeInput, 'connection'>,
    ): Promise<DbDescribeOutput> => describe(linked(projectId, name), input),
    describeByLink: (
      projectId: string,
      id: string,
      input: Omit<DbDescribeInput, 'connection'>,
    ): Promise<DbDescribeOutput> => describe(linkedById(projectId, id), input),

    /** `db_query` (12 §6.11): one read-only statement, row and time limited. */
    query: (
      projectId: string,
      name: string,
      sql: string,
      limit: number | undefined,
      database?: string,
    ): Promise<DbQueryOutput> => readOnlyQuery(linked(projectId, name), sql, limit, database),

    queryByLink: (
      projectId: string,
      id: string,
      sql: string,
      limit: number | undefined,
      database?: string,
    ): Promise<DbQueryOutput> => readOnlyQuery(linkedById(projectId, id), sql, limit, database),

    /** The same read-only query on any connection, for the user's assistant (`databases.query`, 15 §3). */
    queryById: (id: string, sql: string, limit: number | undefined, database?: string): Promise<DbQueryOutput> =>
      readOnlyQuery(get(id), sql, limit, database),
  };
}
export type DatabasesService = ReturnType<typeof createDatabasesService>;
