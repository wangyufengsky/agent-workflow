import {
  CredentialKind,
  DEFAULT_OPENCODE_CONNECTION,
  type OpencodeConnectionInfo,
  type OpencodeConnectionInput,
  opencodeConnectionSchema,
} from '@aw/shared';
import { z } from 'zod';
import type { Clock } from '../../core/clock.ts';
import type { Db } from '../../core/db/database.ts';
import type { CredentialsService } from '../credentials/index.ts';
import { CONNECTION_KEY, createSettingsRepo } from './settings.repo.ts';

const stored = opencodeConnectionSchema.extend({
  credentialId: z.string().nullable(),
  // 旧记录无法区分主动清除与从未填写，保留用户已有的选择。
  allowDefaultPassword: z.boolean().default(false),
});

/** 凭据与端口、用户名绑定。改目标时不向另一服务重放原密码。 */
export function createOpencodePreferences(db: Db, clock: Clock, credentials: CredentialsService) {
  function read() {
    const value = createSettingsRepo(db).connection();
    return value === undefined
      ? { ...DEFAULT_OPENCODE_CONNECTION, credentialId: null, allowDefaultPassword: true }
      : stored.parse(value);
  }
  return {
    get(): OpencodeConnectionInfo {
      const { credentialId, allowDefaultPassword, ...preferences } = read();
      return {
        ...preferences,
        hasPassword: credentialId !== null,
        ...(allowDefaultPassword && { allowDefaultPassword: true }),
      };
    },
    rejectDefaultPassword() {
      const current = read();
      // 认证期间用户可能已经换了目标或填入了新密码。
      if (!current.allowDefaultPassword) return;
      createSettingsRepo(db).upsert(CONNECTION_KEY, { ...current, allowDefaultPassword: false }, clock.now());
    },
    async password() {
      const { credentialId } = read();
      return credentialId === null ? undefined : credentials.reveal(credentialId);
    },
    async set({ password, ...preferences }: OpencodeConnectionInput) {
      const next = password == null ? undefined : await credentials.prepare(CredentialKind.OpencodeServer, password);
      return db.transaction((tx) => {
        const current = read();
        const changed = current.port !== preferences.port || current.username !== preferences.username;
        const retain = password === undefined && !changed;
        const credentialId = retain ? current.credentialId : (next?.id ?? null);
        const allowDefaultPassword = retain && current.allowDefaultPassword;
        next?.save(tx);
        createSettingsRepo(tx).upsert(
          CONNECTION_KEY,
          { ...preferences, credentialId, allowDefaultPassword },
          clock.now(),
        );
        if (!retain && current.credentialId !== null) credentials.remove(current.credentialId, tx);
        return (
          changed ||
          current.mode !== preferences.mode ||
          current.credentialId !== credentialId ||
          current.allowDefaultPassword !== allowDefaultPassword
        );
      });
    },
  };
}

export type OpencodePreferences = ReturnType<typeof createOpencodePreferences>;
