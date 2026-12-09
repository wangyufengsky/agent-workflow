import { stat } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AppError, DB_CONNECT_TIMEOUT_MS, DB_QUERY_TIMEOUT_MS, DbTlsMode, ErrorCode } from '@aw/shared';
import { execa } from 'execa';
import { z } from 'zod';
import { host } from '../../../core/platform.ts';
import type { DbDriver, DbTarget } from '../databases.driver.ts';
import { clickhouseJdbcJars } from './clickhouse-jdbc.ts';

const sourceDir = fileURLToPath(new URL('../../../../jdbc/build/', import.meta.url));
const columnNames = z.array(z.string());
const resultRow = z.array(z.union([z.string(), z.number(), z.boolean(), z.null()]));

function connectionError(message: string) {
  return new AppError(ErrorCode.DbConnectionFailed, message);
}

async function executeBridge(
  env: NodeJS.ProcessEnv,
  getJdbcJar: () => string | null,
  target: DbTarget,
  sql: string,
  {
    maxRows = 0,
    timeoutMs = DB_QUERY_TIMEOUT_MS,
    table,
    probe = false,
  }: {
    maxRows?: number;
    timeoutMs?: number;
    table?: string;
    probe?: boolean;
  } = {},
) {
  if (target.tlsMode === DbTlsMode.NoVerify) {
    throw connectionError('ClickHouse JDBC requires certificate verification when TLS is enabled');
  }
  const hostname = target.host.includes(':') && !target.host.startsWith('[') ? `[${target.host}]` : target.host;
  if (!/^(?:[a-z\d_.-]+|\[[a-f\d:]+\])$/i.test(hostname)) {
    throw connectionError('Invalid ClickHouse host');
  }
  const protocol = target.tlsMode === DbTlsMode.Off ? 'http' : 'https';
  const url = `jdbc:clickhouse:${protocol}://${hostname}:${target.port}`;
  const jars = await clickhouseJdbcJars(getJdbcJar(), env);
  const dir = env.AW_CLICKHOUSE_BRIDGE_DIR ?? sourceDir;
  try {
    await stat(join(dir, 'ClickHouseBridge.class'));
  } catch {
    throw new AppError(ErrorCode.DbClickhouseDriverUnavailable, 'ClickHouse bridge class is missing');
  }
  const javaHome = host.envValue(env, 'JAVA_HOME');
  const java = host.findExecutable('java', [...(javaHome ? [join(javaHome, 'bin')] : []), ...host.pathDirs(env)]);
  if (!java) throw new AppError(ErrorCode.DbClickhouseDriverUnavailable, 'Java is required for ClickHouse JDBC');
  const input = [
    url,
    target.database,
    target.username,
    target.password,
    DB_CONNECT_TIMEOUT_MS,
    timeoutMs,
    maxRows,
    sql,
    table !== undefined,
    table ?? '',
  ]
    .map((value) => Buffer.from(String(value)).toString('base64'))
    .join('\n');
  const classpath = [dir, ...jars].join(delimiter);
  const result = await execa(java, ['-cp', classpath, 'ClickHouseBridge'], {
    env,
    extendEnv: false,
    input: `${input}\n`,
    reject: false,
    timeout: DB_CONNECT_TIMEOUT_MS + timeoutMs + 2000,
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  });
  if (result.failed) {
    if (probe || result.exitCode === 10 || result.exitCode === 1) {
      throw connectionError('ClickHouse JDBC could not connect or initialize');
    }
    if (result.timedOut || result.exitCode === 11) {
      throw new AppError(ErrorCode.DbQueryTimeout, 'The ClickHouse query timed out');
    }
    if (result.exitCode === 12) {
      throw new AppError(ErrorCode.DbQueryRejected, 'ClickHouse rejected the query in read-only mode');
    }
    throw new AppError(ErrorCode.DbQueryFailed, 'The ClickHouse query failed');
  }
  try {
    const lines = result.stdout.split(/\r?\n/);
    const truncated = z.boolean().parse(JSON.parse(lines.pop() ?? ''));
    const columns = columnNames.parse(JSON.parse(lines.shift() ?? ''));
    return { columns, rows: lines.map((line) => resultRow.parse(JSON.parse(line))), truncated };
  } catch {
    throw new AppError(ErrorCode.DbQueryFailed, 'Invalid response from ClickHouse JDBC');
  }
}

export function createClickhouseDriver(getJdbcJar: () => string | null, env: NodeJS.ProcessEnv): DbDriver {
  const execute = executeBridge.bind(undefined, env, getJdbcJar);
  return {
    async serverVersion(target) {
      const { rows } = await execute(target, 'SELECT version()', { probe: true, maxRows: 1 });
      return z.string().parse(rows[0]?.[0]);
    },
    async tables(target) {
      const { rows } = await execute(
        target,
        `SELECT name, comment, total_rows FROM system.tables
      WHERE database = currentDatabase() AND is_temporary = 0 ORDER BY name`,
      );
      return z
        .array(z.tuple([z.string(), z.string(), z.string().nullable()]))
        .parse(rows)
        .map(([name, comment, count]) => ({
          name,
          ...(comment ? { comment } : {}),
          ...(count !== null && Number.isSafeInteger(Number(count)) ? { rows: Number(count) } : {}),
        }));
    },
    async columns(target, table) {
      const { rows } = await execute(
        target,
        `SELECT table, name, type, default_expression, comment,
      is_in_primary_key FROM system.columns WHERE database = currentDatabase()
      ${table === undefined ? '' : 'AND table = ?'} ORDER BY table, position`,
        table === undefined ? {} : { table },
      );
      const schema = z.tuple([z.string(), z.string(), z.string(), z.string(), z.string(), z.coerce.number()]);
      return z
        .array(schema)
        .parse(rows)
        .map(([table, name, type, expression, comment, primary]) => ({
          table,
          name,
          type,
          nullable: /^(?:LowCardinality\()?Nullable\(/.test(type),
          ...(expression ? { default: expression } : {}),
          ...(comment ? { comment } : {}),
          ...(primary ? { key: 'PRI' } : {}),
        }));
    },
    async indexes(target, table) {
      const { rows } = await execute(
        target,
        `SELECT primary_key FROM system.tables
      WHERE database = currentDatabase() AND name = ?`,
        { table },
      );
      const expression = rows[0]?.[0];
      return typeof expression === 'string' && expression !== ''
        ? [{ name: 'PRIMARY', columns: [expression], unique: false }]
        : [];
    },
    readOnlyQuery: (target, sql, limits) => execute(target, sql, limits),
  };
}
