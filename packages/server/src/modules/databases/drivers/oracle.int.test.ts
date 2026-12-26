import { copyFile, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  checkOracleDriverOp,
  createDbConnectionOp,
  DbTlsMode,
  DbType,
  dbSchemaOp,
  ErrorCode,
  queryDbOp,
  SETTING_DEFAULTS,
  testDbConnectionOp,
  updateDbConnectionOp,
  updateSettingsOp,
} from '@aw/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import artifacts from '../../../../jdbc/oracle-artifacts.json' with { type: 'json' };
import { createTestApp, type TestApp } from '../../../../test/helpers/app.ts';
import { testCipher } from '../../../../test/helpers/cipher.ts';
import { resolveOracleJdbc } from './oracle-jdbc.ts';

const hasOracleDriver = await resolveOracleJdbc(SETTING_DEFAULTS, process.env).then(
  () => true,
  () => false,
);

/** Oracle connection and driver resolution rules that need no server. */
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

  it.each(['FREEPDB1?ssl_server_dn_match=false', 'a/b', 'a@b', 'bad service'])(
    '拒绝非法服务名防止 Easy Connect Plus 注入：%s',
    async (database) => {
      expect((await t.call(createDbConnectionOp, oracleInput('bad', { database }))).body).toMatchObject({
        error: { code: ErrorCode.ValidationFailed },
      });
    },
  );

  it('创建时拒绝 no_verify', async () => {
    expect(
      (await t.call(createDbConnectionOp, oracleInput('no-verify', { tlsMode: DbTlsMode.NoVerify }))).body,
    ).toMatchObject({ error: { code: ErrorCode.ValidationFailed } });
  });

  it('更新时清空服务名、非法服务名或改用 no_verify 被拒绝且不落库', async () => {
    const { id } = (await t.call(createDbConnectionOp, oracleInput('shop-db'))).body;
    expect((await t.call(updateDbConnectionOp, { id, database: '' })).body).toMatchObject({
      error: { code: ErrorCode.ValidationFailed },
    });
    expect((await t.call(updateDbConnectionOp, { id, database: 'FREEPDB1?wallet_location=/tmp' })).body).toMatchObject({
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

  it('单次浏览或查询禁止传入不同服务名覆盖连接目标', async () => {
    const { id } = (await t.call(createDbConnectionOp, oracleInput('shop-db'))).body;
    expect((await t.call(dbSchemaOp, { id, database: 'OTHERPDB' })).body).toMatchObject({
      error: { code: ErrorCode.ValidationFailed },
    });
    expect(
      (await t.call(queryDbOp, { id, database: 'FREEPDB1?ssl_server_dn_match=false', sql: 'SELECT 1 FROM DUAL' })).body,
    ).toMatchObject({
      error: { code: ErrorCode.ValidationFailed },
    });
  });
});

describe('Oracle JDBC 驱动解析（24）', () => {
  const driverUnavailable = { error: { code: ErrorCode.DbOracleDriverUnavailable } };
  const baseConnection = {
    name: 'ora',
    type: DbType.Oracle,
    host: '127.0.0.1',
    port: 1521,
    database: 'FREEPDB1',
    username: 'shop',
    password: 'secret',
    tlsMode: DbTlsMode.Off,
  };

  it('没有本地 JDBC 时阻止测试连接、表结构和查询', async () => {
    const home = await mkdtemp(join(tmpdir(), 'aw-oracle-no-driver-'));
    const t = await createTestApp({ cipher: testCipher, env: { ...process.env, HOME: home, USERPROFILE: home } });
    try {
      const { body } = await t.call(createDbConnectionOp, baseConnection);
      expect((await t.call(testDbConnectionOp, { id: body.id })).body).toMatchObject(driverUnavailable);
      expect((await t.call(dbSchemaOp, { id: body.id })).body).toMatchObject(driverUnavailable);
      expect((await t.call(queryDbOp, { id: body.id, sql: 'SELECT 1 FROM DUAL' })).body).toMatchObject(
        driverUnavailable,
      );
    } finally {
      await t.close();
    }
  });

  it('校验路径格式、缺失/不匹配原因以及 settings.xml 环境变量脱敏', async () => {
    const home = await mkdtemp(join(tmpdir(), 'aw-oracle-maven-'));
    const env = { ...process.env, HOME: home, USERPROFILE: home, MAVEN_DIR: join(home, 'secret-location') };
    const t = await createTestApp({ cipher: testCipher, env });
    try {
      const { body } = await t.call(createDbConnectionOp, baseConnection);
      const repoKey = 'databases.oracleMavenRepository';
      const jarKey = 'databases.oracleJdbcJar';
      expect((await t.call(updateSettingsOp, { [repoKey]: 'https://example.org/maven' })).body).toMatchObject({
        error: { code: ErrorCode.ValidationFailed },
      });
      expect((await t.call(updateSettingsOp, { [jarKey]: 'relative/ojdbc8.jar' })).body).toMatchObject({
        error: { code: ErrorCode.ValidationFailed },
      });
      const repo = join(home, '本地仓库');
      expect((await t.call(updateSettingsOp, { [repoKey]: repo })).body[repoKey]).toBe(repo);
      const path = join(repo, artifacts.driver.path);
      const test = async () => (await t.call(testDbConnectionOp, { id: body.id })).body.error;
      expect(await test()).toMatchObject({
        code: ErrorCode.DbOracleDriverUnavailable,
        details: { reason: 'MISSING', path },
      });
      expect((await t.call(checkOracleDriverOp, { [jarKey]: null, [repoKey]: repo })).body).toMatchObject({
        error: { details: { reason: 'MISSING', path } },
      });
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, 'wrong driver');
      expect(await test()).toMatchObject({ details: { reason: 'MISMATCH', path } });
      await t.call(updateSettingsOp, { [repoKey]: null });
      await mkdir(join(home, '.m2'));
      const settings = join(home, '.m2', 'settings.xml');
      await writeFile(settings, '<settings>invalid');
      expect(await test()).toMatchObject({ details: { reason: 'SETTINGS', path: settings } });
      const reference = `\${env.MAVEN_DIR}`;
      await writeFile(settings, `<settings><localRepository>${reference}</localRepository></settings>`);
      expect(await test()).toMatchObject({ details: { path: join(reference, artifacts.driver.path) } });
    } finally {
      await t.close();
    }
  });

  it.runIf(hasOracleDriver)('显式 JAR 优先于本地仓库并返回 driverPath 与 java', async () => {
    const home = await mkdtemp(join(tmpdir(), 'aw-oracle-valid-'));
    const { location } = await resolveOracleJdbc(SETTING_DEFAULTS, process.env);
    const custom = join(home, 'custom-ojdbc8.jar');
    await copyFile(location.file, custom);
    const t = await createTestApp({ cipher: testCipher, env: { ...process.env, HOME: home, USERPROFILE: home } });
    try {
      const checked = await t.call(checkOracleDriverOp, {
        'databases.oracleJdbcJar': custom,
        'databases.oracleMavenRepository': join(home, 'missing-repo'),
      });
      expect(checked.status).toBe(200);
      expect(checked.body.driverPath).toBe(custom);
      expect(checked.body.java).toBeTruthy();
    } finally {
      await t.close();
    }
  });
});
