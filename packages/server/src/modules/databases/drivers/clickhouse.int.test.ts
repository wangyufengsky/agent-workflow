import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import {
  createDbConnectionOp,
  DbTlsMode,
  DbType,
  ErrorCode,
  listDbConnectionsOp,
  updateDbConnectionOp,
} from '@aw/shared';
import { expect, it } from 'vitest';
import { createTestApp } from '../../../../test/helpers/app.ts';
import { testCipher } from '../../../../test/helpers/cipher.ts';
import { clickhouseDriver } from './clickhouse.ts';

const bridge = new URL('../../../../jdbc/build/ClickHouseBridge.class', import.meta.url);
const clickhousePort = process.env.AW_TEST_CLICKHOUSE_PORT;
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

it.runIf(clickhousePort !== undefined || existsSync(bridge))('JDBC 读满后立即关闭流，保留截断结果', async () => {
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
    'CREATE TABLE aw_items (id Int32) ENGINE = MergeTree ORDER BY id',
    'INSERT INTO aw_items VALUES (1), (2), (3)',
    "CREATE USER aw_reader IDENTIFIED BY 'aw-reader-fixture' SETTINGS readonly = 1, max_execution_time = 5",
    'GRANT SELECT ON default.aw_items TO aw_reader',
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
  expect(await clickhouseDriver.serverVersion(reader)).toMatch(/^\d+\.\d+\.\d+/);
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
