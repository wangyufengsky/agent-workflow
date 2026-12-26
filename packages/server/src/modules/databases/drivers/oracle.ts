import { AppError, DB_CONNECT_TIMEOUT_MS, DB_QUERY_TIMEOUT_MS, DbTlsMode, ErrorCode } from '@aw/shared';
import { execa } from 'execa';
import { z } from 'zod';
import type { DbDriver, DbTarget } from '../databases.driver.ts';
import { type OracleSettings, resolveOracleJdbc } from './oracle-jdbc.ts';

/** Introspection is small; the limit for the user's statements comes from the call. */
const INTROSPECTION_TIMEOUT_MS = 30_000;

/** Strict whitelist prevents Easy Connect Plus URL parameter injection (e.g. `?ssl_server_dn_match=false`). */
export const ORACLE_SERVICE_NAME_PATTERN = /^[A-Za-z0-9_.-]+$/;

const columnNames = z.array(z.string());
const resultRow = z.array(z.union([z.string(), z.number(), z.boolean(), z.null()]));

function connectionError(message: string) {
  return new AppError(ErrorCode.DbConnectionFailed, message);
}

async function executeBridge(
  env: NodeJS.ProcessEnv,
  getSettings: () => OracleSettings,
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
    throw connectionError('Oracle TCPS requires certificate verification when TLS is enabled');
  }
  const hostname = target.host.includes(':') && !target.host.startsWith('[') ? `[${target.host}]` : target.host;
  if (!/^(?:[a-z\d_.-]+|\[[a-f\d:]+\])$/i.test(hostname)) {
    throw connectionError('Invalid Oracle host');
  }
  if (!ORACLE_SERVICE_NAME_PATTERN.test(target.database)) {
    throw connectionError('Invalid Oracle service name');
  }
  const protocol = target.tlsMode === DbTlsMode.Off ? '' : 'tcps';
  const url = `jdbc:oracle:thin:@${protocol ? `${protocol}://` : '//'}${hostname}:${target.port}/${target.database}`;
  const { java, classpath } = await resolveOracleJdbc(getSettings(), env);
  const input = [
    url,
    target.username,
    target.password,
    DB_CONNECT_TIMEOUT_MS,
    timeoutMs + 2000,
    timeoutMs,
    maxRows,
    sql,
    table !== undefined,
    ...(table === undefined ? [] : [table]),
  ]
    .map((value) => Buffer.from(String(value)).toString('base64'))
    .join('\n');
  const result = await execa(java, ['-cp', classpath, 'OracleBridge'], {
    env,
    extendEnv: false,
    input: `${input}\n`,
    reject: false,
    timeout: DB_CONNECT_TIMEOUT_MS + timeoutMs + 2000,
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  });
  if (result.failed) {
    const driverMessage = result.stderr.trim() ? { driverMessage: result.stderr.trim() } : {};
    if (probe || result.exitCode === 10) {
      throw new AppError(ErrorCode.DbConnectionFailed, 'Oracle JDBC could not connect or initialize', driverMessage);
    }
    if (result.timedOut || result.exitCode === 11) {
      throw new AppError(ErrorCode.DbQueryTimeout, 'The statement ran out of time', driverMessage);
    }
    if (result.exitCode === 12) {
      throw new AppError(ErrorCode.DbQueryRejected, 'The statement tried to write', driverMessage);
    }
    throw new AppError(ErrorCode.DbQueryFailed, 'The statement failed', driverMessage);
  }
  try {
    const lines = result.stdout.split(/\r?\n/);
    const truncated = z.boolean().parse(JSON.parse(lines.pop() ?? ''));
    const serverVersion = z.string().parse(JSON.parse(lines.shift() ?? ''));
    const columns = columnNames.parse(JSON.parse(lines.shift() ?? ''));
    return { columns, rows: lines.map((line) => resultRow.parse(JSON.parse(line))), serverVersion, truncated };
  } catch {
    throw new AppError(ErrorCode.DbQueryFailed, 'Invalid response from Oracle JDBC');
  }
}

const tableRowSchema = z.tuple([z.string(), z.string().nullable(), z.string().nullable()]);
const columnRowSchema = z
  .tuple([
    z.string(),
    z.string(),
    z.string(),
    z.string().nullable(),
    z.string().nullable(),
    z.string().nullable(),
    z.string().nullable(),
    z.string().nullable(),
    z.string(),
    z.string().nullable(),
    z.string().nullable(),
    z.coerce.number(),
  ])
  .transform(
    ([
      tableName,
      name,
      dataType,
      dataLength,
      charLength,
      charUsed,
      dataPrecision,
      dataScale,
      nullable,
      defaultValue,
      comment,
      isPrimary,
    ]) => ({
      tableName,
      name,
      dataType,
      dataLength,
      charLength,
      charUsed,
      dataPrecision,
      dataScale,
      nullable,
      defaultValue,
      comment,
      isPrimary,
    }),
  );
type OracleColumnRow = z.infer<typeof columnRowSchema>;
const indexRowSchema = z.tuple([z.string(), z.string().nullable(), z.string()]);

const NATIONAL_CHARACTER_TYPES: ReadonlySet<string> = new Set(['NCHAR', 'NVARCHAR2']);
const CHARACTER_TYPES: ReadonlySet<string> = new Set(['CHAR', 'VARCHAR2']);

/** The full declared column type recovered from the Oracle data dictionary, e.g. `VARCHAR2(64)`, `NUMBER(10,2)`. */
function columnType(row: OracleColumnRow): string {
  const { dataType, dataLength, charLength, charUsed, dataPrecision, dataScale } = row;
  // NCHAR / NVARCHAR2 store byte length in DATA_LENGTH (doubled under AL16UTF16) and NULL in CHAR_USED.
  if (NATIONAL_CHARACTER_TYPES.has(dataType) && charLength !== null) {
    return `${dataType}(${charLength})`;
  }
  if (CHARACTER_TYPES.has(dataType)) {
    const length = charUsed === 'C' ? charLength : dataLength;
    if (length !== null) return `${dataType}(${length})`;
  }
  if (dataType === 'RAW' && dataLength !== null) return `RAW(${dataLength})`;
  if (dataType === 'NUMBER' && dataPrecision !== null) {
    return dataScale !== null && dataScale !== '0'
      ? `NUMBER(${dataPrecision},${dataScale})`
      : `NUMBER(${dataPrecision})`;
  }
  if (dataType === 'FLOAT' && dataPrecision !== null) return `FLOAT(${dataPrecision})`;
  if (/^TIMESTAMP(?:\s|$)/.test(dataType) && !dataType.includes('(') && dataScale !== null) {
    return dataType.replace(/^TIMESTAMP/, `TIMESTAMP(${dataScale})`);
  }
  return dataType;
}

export function createOracleDriver(getSettings: () => OracleSettings, env: NodeJS.ProcessEnv): DbDriver {
  const execute = executeBridge.bind(undefined, env, getSettings);
  return {
    async probe(target) {
      const { rows, serverVersion } = await execute(
        target,
        `SELECT SYS_CONTEXT('USERENV', 'SERVICE_NAME') AS "database" FROM DUAL`,
        { probe: true, maxRows: 1, timeoutMs: INTROSPECTION_TIMEOUT_MS },
      );
      const value = rows[0]?.[0];
      const database = typeof value === 'string' && value !== '' ? value : target.database;
      return { serverVersion, database };
    },

    async catalogs(target) {
      const { rows } = await execute(target, `SELECT SYS_CONTEXT('USERENV', 'SERVICE_NAME') AS "database" FROM DUAL`, {
        maxRows: 1,
        timeoutMs: INTROSPECTION_TIMEOUT_MS,
      });
      const value = rows[0]?.[0];
      return [typeof value === 'string' && value !== '' ? value : target.database];
    },

    async tables(target) {
      // Materialized views appear in ALL_OBJECTS as both TABLE and MATERIALIZED VIEW; select TABLE/VIEW only and
      // join ALL_TAB_COMMENTS by TABLE_TYPE plus ALL_MVIEW_COMMENTS to avoid duplicate rows while keeping comments.
      const { rows } = await execute(
        target,
        `SELECT o.OBJECT_NAME AS "name",
                COALESCE(tc.COMMENTS, mc.COMMENTS) AS "comment",
                t.NUM_ROWS AS "rowEstimate"
           FROM ALL_OBJECTS o
           LEFT JOIN ALL_TAB_COMMENTS tc
             ON tc.OWNER = o.OWNER AND tc.TABLE_NAME = o.OBJECT_NAME AND tc.TABLE_TYPE = o.OBJECT_TYPE
           LEFT JOIN ALL_MVIEW_COMMENTS mc
             ON mc.OWNER = o.OWNER AND mc.MVIEW_NAME = o.OBJECT_NAME AND o.OBJECT_TYPE = 'TABLE'
           LEFT JOIN ALL_TABLES t
             ON t.OWNER = o.OWNER AND t.TABLE_NAME = o.OBJECT_NAME
          WHERE o.OWNER = SYS_CONTEXT('USERENV', 'CURRENT_SCHEMA')
            AND o.OBJECT_TYPE IN ('TABLE', 'VIEW')
            AND o.GENERATED = 'N'
            AND o.SECONDARY = 'N'
            AND o.OBJECT_NAME NOT LIKE 'BIN$%'
            AND (t.DROPPED IS NULL OR t.DROPPED = 'NO')
          ORDER BY o.OBJECT_NAME`,
        { timeoutMs: INTROSPECTION_TIMEOUT_MS },
      );
      return z
        .array(tableRowSchema)
        .parse(rows)
        .map(([name, comment, rowEstimate]) => ({
          name,
          ...(comment ? { comment } : {}),
          ...(rowEstimate === null || !Number.isSafeInteger(Number(rowEstimate)) ? {} : { rows: Number(rowEstimate) }),
        }));
    },

    async columns(target, table) {
      const { rows } = await execute(
        target,
        `SELECT c.TABLE_NAME AS "tableName", c.COLUMN_NAME AS "name", c.DATA_TYPE AS "dataType",
            c.DATA_LENGTH AS "dataLength", c.CHAR_LENGTH AS "charLength", c.CHAR_USED AS "charUsed",
            c.DATA_PRECISION AS "dataPrecision", c.DATA_SCALE AS "dataScale", c.NULLABLE AS "nullable",
            c.DATA_DEFAULT AS "defaultValue", cc.COMMENTS AS "comment",
            CASE WHEN pk.COLUMN_NAME IS NULL THEN 0 ELSE 1 END AS "isPrimary"
           FROM ALL_TAB_COLUMNS c
           LEFT JOIN ALL_COL_COMMENTS cc
             ON cc.OWNER = c.OWNER AND cc.TABLE_NAME = c.TABLE_NAME AND cc.COLUMN_NAME = c.COLUMN_NAME
           LEFT JOIN (
             SELECT DISTINCT k.OWNER, k.TABLE_NAME, k.COLUMN_NAME
               FROM ALL_CONSTRAINTS con
               JOIN ALL_CONS_COLUMNS k
                 ON k.OWNER = con.OWNER AND k.CONSTRAINT_NAME = con.CONSTRAINT_NAME
                AND k.TABLE_NAME = con.TABLE_NAME
              WHERE con.CONSTRAINT_TYPE = 'P' AND con.STATUS = 'ENABLED'
           ) pk
             ON pk.OWNER = c.OWNER AND pk.TABLE_NAME = c.TABLE_NAME AND pk.COLUMN_NAME = c.COLUMN_NAME
          WHERE c.OWNER = SYS_CONTEXT('USERENV', 'CURRENT_SCHEMA')
            AND c.TABLE_NAME NOT LIKE 'BIN$%'
            ${table === undefined ? '' : 'AND c.TABLE_NAME = ?'}
          ORDER BY c.TABLE_NAME, c.COLUMN_ID`,
        { ...(table === undefined ? {} : { table }), timeoutMs: INTROSPECTION_TIMEOUT_MS },
      );
      return z
        .array(columnRowSchema)
        .parse(rows)
        .map((row) => {
          const defaultValue = row.defaultValue?.trim() ?? '';
          return {
            table: row.tableName,
            name: row.name,
            type: columnType(row),
            nullable: row.nullable === 'Y',
            ...(row.isPrimary === 1 ? { key: 'PRI' } : {}),
            ...(defaultValue === '' ? {} : { default: defaultValue }),
            ...(row.comment ? { comment: row.comment } : {}),
          };
        });
    },

    async indexes(target, table) {
      const { rows } = await execute(
        target,
        `SELECT i.INDEX_NAME AS "name", ic.COLUMN_NAME AS "columnName", i.UNIQUENESS AS "uniqueness"
           FROM ALL_INDEXES i
           JOIN ALL_IND_COLUMNS ic
             ON ic.INDEX_OWNER = i.OWNER
            AND ic.INDEX_NAME = i.INDEX_NAME
            AND ic.TABLE_OWNER = i.TABLE_OWNER
            AND ic.TABLE_NAME = i.TABLE_NAME
          WHERE i.TABLE_OWNER = SYS_CONTEXT('USERENV', 'CURRENT_SCHEMA') AND i.TABLE_NAME = ?
          ORDER BY i.INDEX_NAME, ic.COLUMN_POSITION`,
        { table, timeoutMs: INTROSPECTION_TIMEOUT_MS },
      );
      const byName = new Map<string, { name: string; columns: string[]; unique: boolean }>();
      for (const [name, columnName, uniqueness] of z.array(indexRowSchema).parse(rows)) {
        const index = byName.get(name) ?? { name, columns: [], unique: uniqueness === 'UNIQUE' };
        if (columnName !== null) index.columns.push(columnName);
        byName.set(name, index);
      }
      return [...byName.values()];
    },

    async readOnlyQuery(target, sql, { maxRows, timeoutMs }) {
      const { columns, rows, truncated } = await execute(target, sql, { maxRows, timeoutMs });
      return { columns, rows, truncated };
    },
  };
}
