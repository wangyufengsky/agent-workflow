import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  CredentialKind,
  DEFAULT_OPENCODE_CONNECTION,
  getOpencodeConnectionOp,
  getSettingsOp,
  OpencodeMode,
  setOpencodeConnectionOp,
} from '@aw/shared';
import { expect, it } from 'vitest';
import { createTestApp } from '../../../test/helpers/app.ts';
import { testCipher } from '../../../test/helpers/cipher.ts';
import { DATABASE_FILE } from '../../core/db/database.ts';

it('连接设置默认优先复用并随本机服务启动，密码单独加密，关闭跟随不重置凭据，变更目标不复用原凭据', async () => {
  const t = await createTestApp({ cipher: testCipher });
  const db = new DatabaseSync(join(t.dataDir, DATABASE_FILE), { readOnly: true });
  const stored = () =>
    db.prepare('select ciphertext from credentials where kind = ?').all(CredentialKind.OpencodeServer);
  try {
    const password = randomUUID();
    const read = async () => (await t.call(getOpencodeConnectionOp, {})).body;
    expect(await read()).toEqual({
      mode: OpencodeMode.Auto,
      port: 4096,
      username: 'opencode',
      autoLaunch: true,
      hasPassword: false,
      allowDefaultPassword: true,
    });
    const prefs = { ...DEFAULT_OPENCODE_CONNECTION, port: 5101 };
    const saved = await t.call(setOpencodeConnectionOp, { ...prefs, password });
    expect(saved.status).toBe(200);
    expect(saved.body).toEqual({ ...prefs, hasPassword: true });
    expect(stored()).toHaveLength(1);
    expect(Buffer.from(stored()[0]?.ciphertext as Uint8Array).toString('utf8')).not.toContain(password);
    const off = { ...prefs, autoLaunch: false };
    await t.call(setOpencodeConnectionOp, off);
    expect(await read()).toEqual({ ...off, hasPassword: true });
    expect(Object.keys((await t.call(getSettingsOp, {})).body)).not.toContain('opencode.connection');
    expect(JSON.stringify(t.logs)).not.toContain(password);
    for (const change of [{ port: 5102 }, { username: 'different' }, { password: null }]) {
      await t.call(setOpencodeConnectionOp, { ...prefs, password });
      await t.call(setOpencodeConnectionOp, { ...prefs, ...change });
      expect((await read()).hasPassword).toBe(false);
      expect(stored()).toHaveLength(0);
    }
  } finally {
    db.close();
    await t.close();
  }
});

it('默认密码仅限首次默认目标，切换跟随保留预设，主动清除、换目标或手动填写后不会恢复', async () => {
  for (const change of [{ password: null }, { port: 5102 }, { username: 'another' }, { password: randomUUID() }]) {
    const t = await createTestApp({ cipher: testCipher });
    try {
      const save = async (input: typeof DEFAULT_OPENCODE_CONNECTION & { password?: string | null }) =>
        (await t.call(setOpencodeConnectionOp, input)).body;
      expect(await save({ ...DEFAULT_OPENCODE_CONNECTION, autoLaunch: false })).toMatchObject({
        allowDefaultPassword: true,
        hasPassword: false,
      });
      expect(await save({ ...DEFAULT_OPENCODE_CONNECTION, ...change })).not.toHaveProperty('allowDefaultPassword');
      expect(await save(DEFAULT_OPENCODE_CONNECTION)).not.toHaveProperty('allowDefaultPassword');
    } finally {
      await t.close();
    }
  }
});

it('不允许指定远程地址、无效端口或含分隔符的用户名', async () => {
  const t = await createTestApp();
  try {
    for (const change of [
      { url: 'https://example.invalid' },
      { port: 0 },
      { port: 65536 },
      { username: 'user:pass' },
    ]) {
      const result = await t.request({
        method: 'PUT',
        url: '/system/opencode-connection',
        payload: { ...DEFAULT_OPENCODE_CONNECTION, ...change },
      });
      expect(result.statusCode).toBe(400);
    }
  } finally {
    await t.close();
  }
});
