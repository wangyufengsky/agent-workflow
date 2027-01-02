import { describe, expect, it } from 'vitest';
import { isProductionSshEnvironment } from './ssh.ts';

describe('isProductionSshEnvironment', () => {
  it('recognizes common production labels', () => {
    for (const label of [
      'PROD',
      'prod-1',
      'production',
      'PRD',
      'live',
      'online_cn',
      '生产',
      '交易生产',
      '正式',
      '正式环境',
    ]) {
      expect(isProductionSshEnvironment(label), label).toBe(true);
    }
  });

  it('excludes non-production and staging labels', () => {
    for (const label of ['', '  ', 'DEV', 'SIT', 'UAT', 'staging', 'pre-prod', 'preprod', '预生产', '非生产']) {
      expect(isProductionSshEnvironment(label), label).toBe(false);
    }
  });
});
