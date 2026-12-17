import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  checkClickhouseDriverOp,
  createDbConnectionOp,
  DbTlsMode,
  DbType,
  dbSchemaOp,
  ErrorCode,
  listDbConnectionsOp,
  queryDbOp,
  SETTING_DEFAULTS,
  testDbConnectionOp,
  updateDbConnectionOp,
  updateSettingsOp,
} from '@aw/shared';
import { expect, it } from 'vitest';
import artifacts from '../../../../jdbc/artifacts.json' with { type: 'json' };
import { createTestApp } from '../../../../test/helpers/app.ts';
import { testCipher } from '../../../../test/helpers/cipher.ts';
import { createClickhouseDriver } from './clickhouse.ts';
import { resolveClickhouseJdbc } from './clickhouse-jdbc.ts';

const clickhousePort = process.env.AW_TEST_CLICKHOUSE_PORT;
const hasJdbcFixtures = clickhousePort !== undefined || process.env.AW_TEST_CLICKHOUSE_JDBC === '1';
const clickhouseDriver = createClickhouseDriver(() => SETTING_DEFAULTS, process.env);
const target = {
  host: '127.0.0.1',
  database: 'default',
  username: 'tester',
  password: 'fixture',
  tlsMode: DbTlsMode.Off,
};

function binaryString(value: string): Buffer {
  const bytes = Buffer.from(value);
  return Buffer.concat([Buffer.from([bytes.length]), bytes]);
}

it.runIf(hasJdbcFixtures)('从本机 Maven 仓库加载 JDBC，读满后立即关闭流并保留截断结果', async () => {
  const requests: Array<{ readonly: string | null; timeout: string | null; database: string | string[] | undefined }> =
    [];
  const disconnected = Promise.withResolvers<void>();
  const server = createServer((request, response) => {
    const params = new URL(request.url ?? '/', 'http://127.0.0.1').searchParams;
    requests.push({
      readonly: params.get('readonly'),
      timeout: params.get('max_execution_time'),
      database: request.headers['x-clickhouse-database'],
    });
    const rows = Buffer.concat([
      Buffer.from([1]),
      binaryString('label'),
      binaryString('String'),
      ...Array.from({ length: 128 }, () => binaryString('测试')),
    ]);
    response.once('close', disconnected.resolve);
    response.writeHead(200, {
      'x-clickhouse-format': 'RowBinaryWithNamesAndTypes',
      'x-clickhouse-timezone': 'UTC',
      'content-length': rows.byteLength + binaryString('额外行').byteLength,
    });
    // 服务端保留未发送的尾部，直到客户端关闭连接。
    response.write(rows);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing test HTTP address');
    const result = await clickhouseDriver.readOnlyQuery({ ...target, port: address.port }, "SELECT '测试' AS label", {
      maxRows: 1,
      timeoutMs: 3000,
    });
    expect(result).toEqual({ columns: ['label'], rows: [['测试']], truncated: true });
    expect(requests).toEqual([{ readonly: '1', timeout: null, database: 'default' }]);
    await disconnected.promise;
  } finally {
    server.close();
    server.closeAllConnections();
    await once(server, 'close');
  }
});

it.runIf(clickhousePort !== undefined)('ClickHouse 只读账号可读取版本、表结构和截断查询结果', async () => {
  const port = Number(clickhousePort);
  const url = `http://${target.host}:${port}`;
  for (const sql of [
    'CREATE DATABASE other',
    'CREATE TABLE other.more_items (id Int32) ENGINE = MergeTree ORDER BY id',
    'CREATE TABLE aw_items (id Int32) ENGINE = MergeTree ORDER BY id',
    'INSERT INTO aw_items VALUES (1), (2), (3)',
    "CREATE USER aw_reader IDENTIFIED BY 'aw-reader-fixture' SETTINGS readonly = 1, max_execution_time = 5",
    'GRANT SELECT ON default.aw_items TO aw_reader',
    'GRANT SELECT ON other.more_items TO aw_reader',
    'GRANT SELECT ON system.tables TO aw_reader',
    'GRANT SELECT ON system.columns TO aw_reader',
  ]) {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'x-clickhouse-user': target.username, 'x-clickhouse-key': target.password },
      body: sql,
    });
    expect(response.status, await response.text()).toBe(200);
  }
  const reader = { ...target, port, username: 'aw_reader', password: 'aw-reader-fixture' };
  expect(await clickhouseDriver.probe({ ...reader, database: '' })).toMatchObject({
    serverVersion: expect.stringMatching(/^\d+\.\d+\.\d+/),
    database: 'default',
  });
  expect(await clickhouseDriver.catalogs(reader)).toEqual(expect.arrayContaining(['default', 'other']));
  const other = { ...reader, database: 'other' };
  expect(await clickhouseDriver.tables(other)).toMatchObject([{ name: 'more_items' }]);
  expect(
    (await clickhouseDriver.readOnlyQuery(other, 'SELECT currentDatabase()', { maxRows: 1, timeoutMs: 3000 })).rows,
  ).toEqual([['other']]);
  expect(await clickhouseDriver.tables(reader)).toContainEqual({ name: 'aw_items', rows: 3 });
  expect(await clickhouseDriver.columns(reader, 'aw_items')).toEqual([
    { table: 'aw_items', name: 'id', type: 'Int32', nullable: false, key: 'PRI' },
  ]);
  expect(await clickhouseDriver.indexes(reader, 'aw_items')).toEqual([
    { name: 'PRIMARY', columns: ['id'], unique: false },
  ]);
  await expect(
    clickhouseDriver.readOnlyQuery(reader, 'SELECT id FROM aw_items ORDER BY id', { maxRows: 2, timeoutMs: 3000 }),
  ).resolves.toEqual({ columns: ['id'], rows: [[1], [2]], truncated: true });
});

const driverUnavailable = { error: { code: ErrorCode.DbClickhouseDriverUnavailable } };

it('没有本地 JDBC 时阻止测试连接、表结构和查询', async () => {
  const home = await mkdtemp(join(tmpdir(), 'aw-clickhouse-no-driver-'));
  const t = await createTestApp({ cipher: testCipher, env: { ...process.env, HOME: home, USERPROFILE: home } });
  try {
    const { body } = await t.call(createDbConnectionOp, { ...target, type: DbType.Clickhouse, name: 'ch', port: 8123 });
    expect((await t.call(testDbConnectionOp, { id: body.id })).body).toMatchObject(driverUnavailable);
    expect((await t.call(dbSchemaOp, { id: body.id })).body).toMatchObject(driverUnavailable);
    expect((await t.call(queryDbOp, { id: body.id, sql: 'SELECT 1' })).body).toMatchObject(driverUnavailable);
  } finally {
    await t.close();
  }
});

it('仓库目录可以单独设置，找不到文件时给出实际检查的路径', async () => {
  const home = await mkdtemp(join(tmpdir(), 'aw-clickhouse-maven-'));
  const env = { ...process.env, HOME: home, USERPROFILE: home, MAVEN_DIR: join(home, 'private-location') };
  const t = await createTestApp({ cipher: testCipher, env });
  try {
    const { body } = await t.call(createDbConnectionOp, { ...target, type: DbType.Clickhouse, name: 'ch', port: 8123 });
    const repo = join(home, '本地仓库');
    const key = 'databases.clickhouseMavenRepository';
    expect((await t.call(updateSettingsOp, { [key]: 'https://example.org/maven' })).body).toMatchObject({
      error: { code: ErrorCode.ValidationFailed },
    });
    expect((await t.call(updateSettingsOp, { [key]: repo })).body[key]).toBe(repo);
    const test = async () => (await t.call(testDbConnectionOp, { id: body.id })).body.error;
    const path = join(repo, artifacts.driver.path);
    expect(await test()).toMatchObject({
      code: ErrorCode.DbClickhouseDriverUnavailable,
      details: { reason: 'MISSING', path },
    });
    expect(
      (await t.call(checkClickhouseDriverOp, { 'databases.clickhouseJdbcJar': null, [key]: repo })).body,
    ).toMatchObject({ error: { details: { reason: 'MISSING', path } } });
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, 'wrong driver');
    expect(await test()).toMatchObject({ details: { reason: 'MISMATCH', path } });
    await t.call(updateSettingsOp, { [key]: null });
    expect(await test()).toMatchObject({ details: { path: join(home, '.m2', 'repository', artifacts.driver.path) } });
    await mkdir(join(home, '.m2'));
    const reference = `\${env.MAVEN_DIR}`;
    await writeFile(
      join(home, '.m2', 'settings.xml'),
      `<settings><localRepository>${reference}</localRepository></settings>`,
    );
    expect(await test()).toMatchObject({ details: { path: join(reference, artifacts.driver.path) } });
  } finally {
    await t.close();
  }
});

it.runIf(hasJdbcFixtures)('只需主 JAR，按指定文件、指定仓库、settings.xml 的顺序即时切换', async () => {
  const home = await mkdtemp(join(tmpdir(), 'aw-clickhouse-'));
  const localRepo = join(home, 'local repo');
  const { location } = await resolveClickhouseJdbc(SETTING_DEFAULTS, process.env);
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  const t = await createTestApp({ cipher: testCipher, env });
  const port = Number(clickhousePort) || 8123;
  try {
    const { body } = await t.call(createDbConnectionOp, { ...target, type: DbType.Clickhouse, name: 'ch', port });
    const connect = async () => (await t.call(testDbConnectionOp, { id: body.id })).body;
    await mkdir(join(home, '.m2'));
    const settings = join(home, '.m2', 'settings.xml');
    await writeFile(settings, '<settings>invalid');
    const localDriver = join(localRepo, artifacts.driver.path);
    await mkdir(dirname(localDriver), { recursive: true });
    await copyFile(location.file, localDriver);
    const input = { 'databases.clickhouseJdbcJar': null, 'databases.clickhouseMavenRepository': localRepo };
    expect((await t.call(checkClickhouseDriverOp, input)).body.driverPath).toBe(localDriver);
    await t.call(updateSettingsOp, input);
    if (clickhousePort !== undefined) expect((await connect()).ok).toBe(true);
    const custom = join(home, 'external driver.jar');
    await copyFile(location.file, custom);
    await t.call(updateSettingsOp, { 'databases.clickhouseJdbcJar': custom });
    if (clickhousePort !== undefined) expect((await connect()).ok).toBe(true);
    await writeFile(custom, 'wrong driver');
    expect(await connect()).toMatchObject({ error: { details: { reason: 'MISMATCH', path: custom } } });
    await t.call(updateSettingsOp, {
      'databases.clickhouseJdbcJar': null,
      'databases.clickhouseMavenRepository': null,
    });
    expect(await connect()).toMatchObject({ error: { details: { reason: 'SETTINGS', path: settings } } });
    await writeFile(settings, `<settings><localRepository>\${user.home}/local repo</localRepository></settings>`);
    expect(
      (
        await t.call(checkClickhouseDriverOp, {
          'databases.clickhouseJdbcJar': null,
          'databases.clickhouseMavenRepository': null,
        })
      ).body.driverPath,
    ).toBe(localDriver);
    if (clickhousePort !== undefined) expect((await connect()).ok).toBe(true);
  } finally {
    await t.close();
  }
});

it('创建和部分更新连接时拒绝 ClickHouse 的免校验 TLS', async () => {
  const t = await createTestApp({ cipher: testCipher });
  const input = { ...target, name: 'db', port: 8123, type: DbType.Clickhouse, tlsMode: DbTlsMode.NoVerify };
  const error = { error: { code: ErrorCode.ValidationFailed } };
  try {
    expect((await t.call(createDbConnectionOp, input)).body).toMatchObject(error);
    const mysql = await t.call(createDbConnectionOp, { ...input, type: DbType.Mysql });
    const clickhouse = await t.call(createDbConnectionOp, { ...input, name: 'ch', tlsMode: DbTlsMode.Verify });
    expect((await t.call(updateDbConnectionOp, { id: mysql.body.id, type: DbType.Clickhouse })).body).toMatchObject(
      error,
    );
    expect(
      (await t.call(updateDbConnectionOp, { id: clickhouse.body.id, tlsMode: DbTlsMode.NoVerify })).body,
    ).toMatchObject(error);
    expect((await t.call(listDbConnectionsOp, {})).body.items).toEqual([mysql.body, clickhouse.body]);
  } finally {
    await t.close();
  }
});
