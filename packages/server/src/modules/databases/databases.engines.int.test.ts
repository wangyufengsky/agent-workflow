import {
  createDbConnectionOp,
  type DbColumn,
  type DbIndex,
  DbTlsMode,
  DbType,
  dbSchemaOp,
  ErrorCode,
  setProjectDbConnectionsOp,
  testDbConnectionOp,
  updateDbConnectionOp,
} from '@aw/shared';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { testCipher } from '../../../test/helpers/cipher.ts';
import {
  DB_IMAGE,
  imageAvailable,
  startOpenGauss,
  startOracle,
  startPostgres,
  startSqlServer,
  type TestDatabase,
} from '../../../test/helpers/db-containers.ts';
import { callTool, connectMcp } from '../../../test/helpers/mcp.ts';
import { addProject, createTask, nodeReaches } from '../../../test/helpers/tasks.ts';

/** Short enough for a test, long enough for the small queries that must pass. */
const QUERY_TIMEOUT_MS = 1500;

/**
 * The same table on every engine (24 §6): `items` with a comment, a commented column, an index, five rows. MySQL and
 * GoldenDB are covered by databases.int.test.ts.
 */
type Engine = {
  type: DbType;
  image: string;
  start(): Promise<TestDatabase>;
  /** `no_verify` for a server with a self-signed certificate (D166). */
  tlsMode: DbTlsMode;
  /** Statements creating the fixture, one `exec` each. */
  fixture: string[];
  version: RegExp;
  columns: DbColumn[];
  indexes: DbIndex[];
  /** The first two rows of `SELECT id, name, price, created, data FROM items ORDER BY id`. */
  rows: unknown[][];
  /** Column labels of that query; Oracle folds unquoted names to upper case. */
  queryColumns?: string[];
  /** The table name as stored; Oracle folds unquoted names to upper case. */
  tableName?: string;
  /** A large integer that must come back as a string, not a rounded JavaScript number. */
  bigNumber?: { sql: string; expected: unknown[] };
  sleep: string;
  unknownColumn: string;
  /** A statement the check lets through that tries to write; the server rejects it. */
  serverRejected?: { sql: string; message: string };
  /** A table whose primary key carries a non-key `INCLUDE` column (PostgreSQL 11+, openGauss). */
  includedColumnTable?: string;
};

const POSTGRES_FIXTURE = [
  `CREATE TABLE items (
     id SERIAL PRIMARY KEY,
     name VARCHAR(64) NOT NULL,
     price NUMERIC(10, 2),
     created DATE,
     data BYTEA
   );
   COMMENT ON TABLE items IS '商品';
   COMMENT ON COLUMN items.name IS '名称';
   CREATE INDEX idx_name ON items (name);
   INSERT INTO items (name, price, created, data) VALUES
     ('a', 1.50, '2026-01-02', '\\x0102'), ('b', 2, NULL, NULL), ('c', 3, NULL, NULL), ('d', 4, NULL, NULL),
     ('e', 5, NULL, NULL);`,
  // A row estimate exists once the table was analyzed; openGauss runs ANALYZE only on its own.
  'ANALYZE items',
  // A function that writes: only the read-only transaction stops it.
  `CREATE FUNCTION bump() RETURNS integer LANGUAGE plpgsql AS $$
   BEGIN INSERT INTO items (name) VALUES ('bumped'); RETURN 1; END $$;`,
];

const postgresFamily = {
  fixture: POSTGRES_FIXTURE,
  columns: [
    { name: 'id', type: 'integer', nullable: false, key: 'PRI', default: "nextval('items_id_seq'::regclass)" },
    { name: 'name', type: 'character varying(64)', nullable: false, comment: '名称' },
    { name: 'price', type: 'numeric(10,2)', nullable: true },
    { name: 'created', type: 'date', nullable: true },
    { name: 'data', type: 'bytea', nullable: true },
  ],
  indexes: [
    { name: 'idx_name', columns: ['name'], unique: false },
    { name: 'items_pkey', columns: ['id'], unique: true },
  ],
  rows: [
    [1, 'a', '1.50', '2026-01-02', '0x0102'],
    [2, 'b', '2.00', null, null],
  ],
  sleep: 'SELECT pg_sleep(5)',
  unknownColumn: 'column "nope" does not exist',
  serverRejected: { sql: 'SELECT bump()', message: 'read-only transaction' },
  includedColumnTable: 'CREATE TABLE tags (id INTEGER, label VARCHAR(16), PRIMARY KEY (id) INCLUDE (label))',
};

const ENGINES: Engine[] = [
  {
    type: DbType.Postgresql,
    image: DB_IMAGE.postgres,
    start: startPostgres,
    tlsMode: DbTlsMode.NoVerify,
    version: /^PostgreSQL 17\./,
    ...postgresFamily,
  },
  {
    type: DbType.Opengauss,
    image: DB_IMAGE.opengauss,
    start: startOpenGauss,
    tlsMode: DbTlsMode.Off,
    version: /^openGauss 7\./,
    ...postgresFamily,
    // openGauss databases default to Oracle compatibility, where DATE carries a time of day.
    columns: postgresFamily.columns.map((c) =>
      c.name === 'created' ? { ...c, type: 'timestamp(0) without time zone' } : c,
    ),
    rows: [
      [1, 'a', '1.50', '2026-01-02 00:00:00', '0x0102'],
      [2, 'b', '2.00', null, null],
    ],
    // INCLUDE needs the ubtree index of the in-place-update storage engine.
    includedColumnTable: `${postgresFamily.includedColumnTable} WITH (STORAGE_TYPE = USTORE)`,
  },
  {
    type: DbType.Sqlserver,
    image: DB_IMAGE.sqlserver,
    start: startSqlServer,
    tlsMode: DbTlsMode.NoVerify,
    fixture: [
      `CREATE TABLE items (
         id INT IDENTITY PRIMARY KEY,
         name NVARCHAR(64) NOT NULL,
         price DECIMAL(10, 2) NULL,
         created DATE NULL,
         data VARBINARY(16) NULL
       );
       CREATE INDEX idx_name ON items (name);
       INSERT INTO items (name, price, created, data) VALUES
         (N'a', 1.50, '2026-01-02', 0x0102), (N'b', 2, NULL, NULL), (N'c', 3, NULL, NULL), (N'd', 4, NULL, NULL),
         (N'e', 5, NULL, NULL);`,
      `EXEC sp_addextendedproperty 'MS_Description', N'商品', 'SCHEMA', 'dbo', 'TABLE', 'items';
       EXEC sp_addextendedproperty 'MS_Description', N'名称', 'SCHEMA', 'dbo', 'TABLE', 'items', 'COLUMN', 'name';`,
    ],
    version: /^16\./,
    columns: [
      { name: 'id', type: 'int', nullable: false, key: 'PRI' },
      { name: 'name', type: 'nvarchar(64)', nullable: false, comment: '名称' },
      { name: 'price', type: 'decimal(10,2)', nullable: true },
      { name: 'created', type: 'date', nullable: true },
      { name: 'data', type: 'varbinary(16)', nullable: true },
    ],
    indexes: [
      { name: 'idx_name', columns: ['name'], unique: false },
      // SQL Server names an unnamed primary key PK__<table>__<hash>.
      { name: expect.stringMatching(/^PK__items__/), columns: ['id'], unique: true },
    ],
    // tedious gives DECIMAL as a JavaScript number (24 §5).
    rows: [
      [1, 'a', 1.5, '2026-01-02', '0x0102'],
      [2, 'b', 2, null, null],
    ],
    sleep: "SELECT 1 WAITFOR DELAY '00:00:05'",
    unknownColumn: "Invalid column name 'nope'",
  },
  {
    type: DbType.Oracle,
    image: DB_IMAGE.oracle,
    start: startOracle,
    tlsMode: DbTlsMode.Off,
    fixture: [
      `CREATE TABLE ITEMS (
         ID NUMBER(10) CONSTRAINT PK_ITEMS PRIMARY KEY,
         NAME VARCHAR2(64) NOT NULL,
         PRICE NUMBER(10, 2),
         CREATED DATE,
         DATA RAW(16)
       );
       COMMENT ON TABLE ITEMS IS '商品';
       COMMENT ON COLUMN ITEMS.NAME IS '名称';
       CREATE INDEX IDX_NAME ON ITEMS (NAME);
       INSERT INTO ITEMS (ID, NAME, PRICE, CREATED, DATA) VALUES
         (1, 'a', 1.50, DATE '2026-01-02', HEXTORAW('0102')), (2, 'b', 2, NULL, NULL), (3, 'c', 3, NULL, NULL),
         (4, 'd', 4, NULL, NULL), (5, 'e', 5, NULL, NULL);`,
      'ANALYZE TABLE ITEMS COMPUTE STATISTICS;',
      `CREATE OR REPLACE FUNCTION BUMP RETURN NUMBER AS
       BEGIN INSERT INTO ITEMS (ID, NAME) VALUES (99, 'bumped'); RETURN 1; END;
/`,
      `CREATE OR REPLACE FUNCTION SLOW_WAIT RETURN NUMBER AS
       BEGIN DBMS_SESSION.SLEEP(5); RETURN 1; END;
/`,
    ],
    version: /23\.26\.4\.0\.0/,
    columns: [
      { name: 'ID', type: 'NUMBER(10)', nullable: false, key: 'PRI' },
      { name: 'NAME', type: 'VARCHAR2(64)', nullable: false, comment: '名称' },
      { name: 'PRICE', type: 'NUMBER(10,2)', nullable: true },
      { name: 'CREATED', type: 'DATE', nullable: true },
      { name: 'DATA', type: 'RAW(16)', nullable: true },
    ],
    indexes: [
      { name: 'IDX_NAME', columns: ['NAME'], unique: false },
      { name: 'PK_ITEMS', columns: ['ID'], unique: true },
    ],
    queryColumns: ['ID', 'NAME', 'PRICE', 'CREATED', 'DATA'],
    tableName: 'ITEMS',
    bigNumber: { sql: 'SELECT 9007199254740993 AS n FROM DUAL', expected: ['9007199254740993'] },
    rows: [
      ['1', 'a', '1.5', '2026-01-02 00:00:00', '0x0102'],
      ['2', 'b', '2', null, null],
    ],
    sleep: 'SELECT SLOW_WAIT() FROM DUAL',
    unknownColumn: 'ORA-00904',
    serverRejected: { sql: 'SELECT BUMP() FROM DUAL', message: 'ORA-14551' },
  },
];

for (const engine of ENGINES) {
  const available = await imageAvailable(engine.image);

  describe.skipIf(!available)(`${engine.type}（24）`, () => {
    let server: TestDatabase;
    let t: TestApp;
    let mcp: Client;
    let session: string;
    let connectionId: string;

    beforeAll(async () => {
      server = await engine.start();
      for (const sql of engine.fixture) await server.exec(sql);
    }, 300_000);
    afterAll(() => server?.stop());

    /** An execute attempt of a task whose project is linked to `shop-db`. */
    beforeEach(async () => {
      t = await createTestApp({ cipher: testCipher, dbQueryTimeoutMs: QUERY_TIMEOUT_MS });
      const { body: shop } = await t.call(createDbConnectionOp, {
        name: 'shop-db',
        type: engine.type,
        host: server.host,
        port: server.port,
        database: server.database,
        username: server.username,
        password: server.password,
        tlsMode: engine.tlsMode,
      });
      const { project } = await addProject(t);
      connectionId = shop.id;
      await t.call(setProjectDbConnectionsOp, { id: project.id, connectionIds: [shop.id] });
      t.fake.enqueue(script().hang(), { title: '· 定位根因' });
      const running = nodeReaches(t, 'locate', 'running');
      await createTask(t, { projectId: project.id, workflow: 'bugfix' });
      await running;
      const [first] = t.fake.sessions;
      if (first === undefined) throw new Error('No session');
      session = first.id;
      mcp = await connectMcp(t.mcpUrl, t.app.mcpToken);
    });
    afterEach(async () => {
      await mcp.close();
      await t.close();
    });

    const call = (name: string, args: Record<string, unknown>) =>
      callTool(mcp, name, { connection: 'shop-db', ...args, __aw_session: session });

    // Oracle requires a service name, so there is no default entry to fall back to.
    it.runIf(engine.type !== DbType.Oracle)('清空库名后连接到默认入口，返回实际库名', async () => {
      expect((await t.call(updateDbConnectionOp, { id: connectionId, database: '' })).status).toBe(200);
      const database = engine.type === DbType.Sqlserver ? 'master' : 'postgres';
      expect((await t.call(testDbConnectionOp, { id: connectionId })).body).toMatchObject({ ok: true, database });
      expect((await call('db_describe', { listDatabases: true })).body).toMatchObject({
        database,
        databases: expect.arrayContaining([database, server.database]),
      });
      expect((await call('db_describe', { database: server.database })).body).toMatchObject({
        tables: [{ name: engine.tableName ?? 'items' }],
      });
      expect(
        (await call('db_query', { database: server.database, sql: 'SELECT id FROM items WHERE id=1' })).body,
      ).toMatchObject({ rows: [[1]] });
      expect((await t.call(dbSchemaOp, { id: connectionId, database: server.database })).body.tables[0]?.name).toBe(
        engine.tableName ?? 'items',
      );
      expect((await t.call(testDbConnectionOp, { id: connectionId })).body).toMatchObject({ database });
    });

    if (engine.type === DbType.Sqlserver) {
      it('SQL Server 采用登录账号配置的业务库，过滤无权限的库', async () => {
        const username = 'aw_reader';
        await server.exec(
          `CREATE LOGIN aw_reader WITH PASSWORD = '${server.password}', DEFAULT_DATABASE = [${server.database}]`,
        );
        await server.exec('CREATE USER aw_reader FOR LOGIN aw_reader');
        await server.exec('CREATE DATABASE aw_private');
        await t.call(updateDbConnectionOp, { id: connectionId, database: '', username });
        const { body } = await call('db_describe', { listDatabases: true });
        expect(body).toMatchObject({ database: server.database, databases: expect.arrayContaining([server.database]) });
        expect(body).toMatchObject({ databases: expect.not.arrayContaining(['aw_private']) });
        expect((await call('db_query', { database: 'aw_private', sql: 'SELECT 1' })).body).toMatchObject({
          code: ErrorCode.DbConnectionFailed,
        });
      });
    }

    it('测试连接、浏览表结构、查看表与索引', async () => {
      expect((await t.call(testDbConnectionOp, { id: connectionId })).body).toMatchObject({
        ok: true,
        serverVersion: expect.stringMatching(engine.version),
        error: null,
      });
      if (engine.tlsMode === DbTlsMode.NoVerify) {
        await t.call(updateDbConnectionOp, { id: connectionId, tlsMode: DbTlsMode.Verify });
        expect((await t.call(testDbConnectionOp, { id: connectionId })).body).toMatchObject({ ok: false });
        await t.call(updateDbConnectionOp, { id: connectionId, tlsMode: engine.tlsMode });
      }
      expect((await t.call(dbSchemaOp, { id: connectionId })).body.tables).toEqual([
        { name: engine.tableName ?? 'items', comment: '商品', rows: 5, columns: engine.columns },
      ]);
      expect((await call('db_describe', {})).body).toEqual({
        tables: [{ name: engine.tableName ?? 'items', comment: '商品', rows: 5 }],
      });
      expect((await call('db_describe', { table: engine.tableName ?? 'items' })).body).toEqual({
        columns: engine.columns,
        indexes: engine.indexes,
      });
    });

    it('只读查询：值可序列化，按 limit 截断', async () => {
      const sql = 'SELECT id, name, price, created, data FROM items ORDER BY id';
      expect((await call('db_query', { sql, limit: 2 })).body).toMatchObject({
        columns: engine.queryColumns ?? ['id', 'name', 'price', 'created', 'data'],
        rows: engine.rows,
        truncated: true,
      });
      expect((await call('db_query', { sql })).body).toMatchObject({ truncated: false, rows: { length: 5 } });
      // A large integer comes back as a string: it may exceed what JSON numbers hold.
      const big = engine.bigNumber ?? { sql: 'SELECT CAST(5 AS BIGINT) AS n', expected: ['5'] };
      expect((await call('db_query', { sql: big.sql })).body).toMatchObject({ rows: [big.expected] });
    });

    it('拒绝写语句；超时 DB_QUERY_TIMEOUT；SQL 错误 DB_QUERY_FAILED', async () => {
      expect(await call('db_query', { sql: 'DELETE FROM items' })).toMatchObject({
        isError: true,
        body: { code: ErrorCode.DbQueryRejected },
      });
      if (engine.serverRejected !== undefined) {
        expect((await call('db_query', { sql: engine.serverRejected.sql })).body).toMatchObject({
          code: ErrorCode.DbQueryRejected,
          details: { driverMessage: expect.stringContaining(engine.serverRejected.message) },
        });
      }
      expect((await call('db_query', { sql: engine.sleep })).body).toMatchObject({ code: ErrorCode.DbQueryTimeout });
      expect((await call('db_query', { sql: 'SELECT nope FROM items' })).body).toMatchObject({
        code: ErrorCode.DbQueryFailed,
        details: { driverMessage: expect.stringContaining(engine.unknownColumn) },
      });
    });

    // Regression: INCLUDE columns follow the key columns in indkey but are not part of the primary key.
    it.runIf(engine.includedColumnTable !== undefined)('主键的 INCLUDE 列不标为主键', async () => {
      await server.exec(engine.includedColumnTable ?? '');
      try {
        expect((await call('db_describe', { table: 'tags' })).body).toEqual({
          columns: [
            { name: 'id', type: 'integer', nullable: false, key: 'PRI' },
            { name: 'label', type: 'character varying(16)', nullable: true },
          ],
          indexes: [{ name: 'tags_pkey', columns: ['id'], unique: true }],
        });
      } finally {
        await server.exec('DROP TABLE tags');
      }
    });

    it.runIf(engine.type === DbType.Oracle)(
      'Oracle：默认值、NVARCHAR2 长度、时区时间戳、LOB 预览、视图与物化视图去重、尾分号与跨服务限制',
      async () => {
        await server.exec(`
          CREATE TABLE RICH_TYPES (
            ID NUMBER(10) DEFAULT 1 PRIMARY KEY,
            LABEL NVARCHAR2(32) DEFAULT N'ok' NOT NULL,
            TS TIMESTAMP(3),
            TS_TZ TIMESTAMP(3) WITH TIME ZONE,
            TS_LTZ TIMESTAMP(3) WITH LOCAL TIME ZONE,
            NOTE CLOB,
            PAYLOAD BLOB
          );
          CREATE VIEW RICH_VIEW AS SELECT ID, LABEL FROM RICH_TYPES;
          COMMENT ON TABLE RICH_VIEW IS '视图注释';
          CREATE MATERIALIZED VIEW RICH_MV AS SELECT ID, LABEL FROM RICH_TYPES;
          COMMENT ON MATERIALIZED VIEW RICH_MV IS '物化视图注释';
          CREATE TABLE DROPPED_TMP (ID NUMBER(10));
          DROP TABLE DROPPED_TMP;
          INSERT INTO RICH_TYPES (ID, LABEL, TS, TS_TZ, TS_LTZ, NOTE, PAYLOAD) VALUES (
            1,
            N'中文',
            TIMESTAMP '2026-01-02 03:04:05.678',
            TIMESTAMP '2026-01-02 03:04:05.678 +02:00',
            TIMESTAMP '2026-01-02 03:04:05.678 +00:00',
            'long text',
            UTL_RAW.COPIES(HEXTORAW('AB'), 80)
          );
        `);
        try {
          const tableList = (await call('db_describe', {})).body.tables as Array<{ name: string; comment?: string }>;
          expect(tableList.filter((item) => item.name === 'RICH_MV')).toEqual([
            { name: 'RICH_MV', comment: '物化视图注释' },
          ]);
          expect(tableList.filter((item) => item.name === 'RICH_VIEW')).toEqual([
            { name: 'RICH_VIEW', comment: '视图注释' },
          ]);
          expect(tableList.some((item) => item.name.startsWith('BIN$'))).toBe(false);

          const described = (await call('db_describe', { table: 'RICH_TYPES' })).body;
          expect(described.columns).toMatchObject([
            { name: 'ID', type: 'NUMBER(10)', nullable: false, key: 'PRI', default: '1' },
            { name: 'LABEL', type: 'NVARCHAR2(32)', nullable: false, default: "N'ok'" },
            { name: 'TS', type: 'TIMESTAMP(3)', nullable: true },
            { name: 'TS_TZ', type: 'TIMESTAMP(3) WITH TIME ZONE', nullable: true },
            { name: 'TS_LTZ', type: 'TIMESTAMP(3) WITH LOCAL TIME ZONE', nullable: true },
            { name: 'NOTE', type: 'CLOB', nullable: true },
            { name: 'PAYLOAD', type: 'BLOB', nullable: true },
          ]);

          expect(
            (
              await call('db_query', {
                sql: 'SELECT ID, LABEL, TS, TS_TZ, TS_LTZ, NOTE, PAYLOAD FROM RICH_TYPES WHERE ID = 1;',
              })
            ).body,
          ).toMatchObject({
            rows: [
              [
                '1',
                '中文',
                '2026-01-02 03:04:05.678',
                '2026-01-02T01:04:05.678Z',
                '2026-01-02T03:04:05.678Z',
                'long text',
                `0x${'ab'.repeat(64)}…`,
              ],
            ],
          });

          expect((await call('db_describe', { listDatabases: true })).body).toEqual({
            database: 'FREEPDB1',
            databases: ['FREEPDB1'],
          });
          expect((await call('db_query', { database: 'OTHERPDB', sql: 'SELECT 1 FROM DUAL' })).body).toMatchObject({
            code: ErrorCode.ValidationFailed,
          });
        } finally {
          await server.exec('DROP MATERIALIZED VIEW RICH_MV;');
          await server.exec('DROP VIEW RICH_VIEW;');
          await server.exec('DROP TABLE RICH_TYPES PURGE;');
          await server.exec('PURGE RECYCLEBIN;');
        }
      },
    );
  });
}
