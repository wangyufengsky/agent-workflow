import {
  type ModelEffort,
  SETTING_DEFAULTS,
  SETTING_KEYS,
  ServerEventType,
  type SettingKey,
  type Settings,
  type SettingsPatch,
  settingsSchema,
} from '@aw/shared';
import type { Clock } from '../../core/clock.ts';
import type { Db } from '../../core/db/database.ts';
import type { EventBus } from '../../core/event-bus.ts';
import { createSettingsRepo } from './settings.repo.ts';

export type SettingsServiceDeps = {
  db: Db;
  events: EventBus;
  clock: Clock;
  /** Checks only the backend can make (a certificate parses, D164); throws VALIDATION_FAILED before anything is saved. */
  validateEffort: (effort: ModelEffort, selectedModel: () => string | null) => Promise<void>;
  validate: (patch: SettingsPatch) => void;
};

export function createSettingsService({ db, events, clock, validate }: SettingsServiceDeps) {
  const repo = createSettingsRepo(db);

  function getAll(): Settings {
    // Stored JSON is a boundary: parse it with the same schema the API validates against.
    // 旧库保留历史偏好供回退使用，其他未知键仍由严格契约拒绝。
    const { 'ui.mode': _obsoleteMode, ...stored } = repo.readAll();
    return settingsSchema.parse({ ...SETTING_DEFAULTS, ...stored });
  }

  return {
    getAll,
    get<K extends SettingKey>(key: K): Settings[K] {
      return getAll()[key];
    },
    update(patch: SettingsPatch): Settings {
      validate(patch);
      if (
        patch['ai.defaultModel'] !== undefined &&
        patch['ai.defaultModel'] !== getAll()['ai.defaultModel'] &&
        patch['ai.defaultEffort'] === undefined
      )
        patch = { ...patch, 'ai.defaultEffort': null };
      const keys = SETTING_KEYS.filter((key) => patch[key] !== undefined);
      const now = clock.now();
      db.transaction((tx) => {
        const txRepo = createSettingsRepo(tx);
        for (const key of keys) txRepo.upsert(key, patch[key], now);
      });
      if (keys.length > 0) events.publish({ type: ServerEventType.SettingsUpdated, data: { keys } });
      return getAll();
    },
  };
}
export type SettingsService = ReturnType<typeof createSettingsService>;
