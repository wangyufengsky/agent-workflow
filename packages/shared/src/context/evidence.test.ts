import { expect, it } from 'vitest';
import { sensitiveContext } from './evidence.ts';

it.each([
  'Bearer test-key',
  'Authorization: key',
  'cookie=private',
  '-----BEGIN RSA PRIVATE KEY-----',
  '<reasoning>',
  '/tmp/.env',
  'https://host/private?signature=value',
])('敏感内容不能作为可公开的回查证据（%s）', (text) => {
  expect(sensitiveContext.test(text)).toBe(true);
});
