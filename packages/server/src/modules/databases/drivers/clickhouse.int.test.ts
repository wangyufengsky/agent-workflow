import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { DbTlsMode } from '@aw/shared';
import { expect, it } from 'vitest';
import { clickhouseDriver } from './clickhouse.ts';

const bridge = new URL('../../../../jdbc/build/ClickHouseBridge.class', import.meta.url);

function binaryString(value: string): Buffer {
  const bytes = Buffer.from(value);
  return Buffer.concat([Buffer.from([bytes.length]), bytes]);
}

it.runIf(existsSync(bridge))('通过 JDBC 发送只读请求并截断结果', async () => {
  const requests: Array<{ readonly: string | null; timeout: string | null; database: string | string[] | undefined }> =
    [];
  const server = createServer((request, response) => {
    const params = new URL(request.url ?? '/', 'http://127.0.0.1').searchParams;
    requests.push({
      readonly: params.get('readonly'),
      timeout: params.get('max_execution_time'),
      database: request.headers['x-clickhouse-database'],
    });
    response.writeHead(200, {
      'x-clickhouse-format': 'RowBinaryWithNamesAndTypes',
      'x-clickhouse-timezone': 'UTC',
    });
    response.end(
      Buffer.concat([
        Buffer.from([1]),
        binaryString('label'),
        binaryString('String'),
        binaryString('测试'),
        binaryString('额外行'),
      ]),
    );
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing test HTTP address');
    const result = await clickhouseDriver.readOnlyQuery(
      {
        host: '127.0.0.1',
        port: address.port,
        database: 'example',
        username: 'tester',
        password: 'fixture',
        tlsMode: DbTlsMode.Off,
      },
      "SELECT '测试' AS label",
      { maxRows: 1, timeoutMs: 3000 },
    );
    expect(result).toEqual({ columns: ['label'], rows: [['测试']], truncated: true });
    expect(requests).toEqual([{ readonly: '1', timeout: '3.0', database: 'example' }]);
  } finally {
    server.close();
    await once(server, 'close');
  }
});
