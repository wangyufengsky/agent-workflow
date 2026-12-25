import { createDbConnectionOp, DbTlsMode, DbType, ErrorCode, updateDbConnectionOp } from '@aw/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestApp, type TestApp } from '../../../../test/helpers/app.ts';
import { testCipher } from '../../../../test/helpers/cipher.ts';

/** Oracle connection rules that need no server: a service name is required and `no_verify` is refused. */
describe('Oracle 连接校验（24）', () => {
  let t: TestApp;
  beforeEach(async () => {
    t = await createTestApp({ cipher: testCipher });
  });
  afterEach(() => t.close());

  const oracleInput = (name: string, overrides: Record<string, unknown> = {}) => ({
    name,
    type: DbType.Oracle,
    host: '127.0.0.1',
    port: 1521,
    database: 'FREEPDB1',
    username: 'shop',
    password: 'secret',
    tlsMode: DbTlsMode.Off,
    ...overrides,
  });

  it('创建时服务名必填', async () => {
    expect((await t.call(createDbConnectionOp, oracleInput('no-service', { database: '' }))).body).toMatchObject({
      error: { code: ErrorCode.ValidationFailed },
    });
    expect((await t.call(createDbConnectionOp, oracleInput('blank-service', { database: '  ' }))).body).toMatchObject({
      error: { code: ErrorCode.ValidationFailed },
    });
    expect((await t.call(createDbConnectionOp, oracleInput('ok'))).status).toBe(201);
  });

  it('创建时拒绝 no_verify', async () => {
    expect(
      (await t.call(createDbConnectionOp, oracleInput('no-verify', { tlsMode: DbTlsMode.NoVerify }))).body,
    ).toMatchObject({ error: { code: ErrorCode.ValidationFailed } });
  });

  it('更新时清空服务名或改用 no_verify 被拒绝且不落库', async () => {
    const { id } = (await t.call(createDbConnectionOp, oracleInput('shop-db'))).body;
    expect((await t.call(updateDbConnectionOp, { id, database: '' })).body).toMatchObject({
      error: { code: ErrorCode.ValidationFailed },
    });
    expect((await t.call(updateDbConnectionOp, { id, tlsMode: DbTlsMode.NoVerify })).body).toMatchObject({
      error: { code: ErrorCode.ValidationFailed },
    });
    expect((await t.call(updateDbConnectionOp, { id, name: 'shop-db-renamed' })).body).toMatchObject({
      database: 'FREEPDB1',
      tlsMode: DbTlsMode.Off,
    });
  });

  it('已有连接切到 Oracle 时同样校验服务名与 TLS', async () => {
    const { id } = (await t.call(createDbConnectionOp, { ...oracleInput('mysql-db'), type: DbType.Mysql })).body;
    expect((await t.call(updateDbConnectionOp, { id, type: DbType.Oracle, database: '' })).body).toMatchObject({
      error: { code: ErrorCode.ValidationFailed },
    });
    expect(
      (await t.call(updateDbConnectionOp, { id, type: DbType.Oracle, tlsMode: DbTlsMode.NoVerify })).body,
    ).toMatchObject({ error: { code: ErrorCode.ValidationFailed } });
    expect((await t.call(updateDbConnectionOp, { id, name: 'mysql-db-renamed' })).body).toMatchObject({
      type: DbType.Mysql,
    });
  });
});
