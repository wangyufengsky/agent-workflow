import { realpath } from 'node:fs/promises';
import { Platform } from '@aw/shared';
import { expect, it } from 'vitest';
import { host, platformRules } from './platform.ts';

it('只读查询真实进程目录，不支持的平台没有当前位置', async () => {
  expect(await platformRules(Platform.Win32).processDirectory(process.pid)).toBeUndefined();
  if (host.os !== Platform.Win32) expect(await host.processDirectory(process.pid)).toBe(await realpath(process.cwd()));
});
