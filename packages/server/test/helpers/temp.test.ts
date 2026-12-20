import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { setup } from '../setup/temp-root.ts';

it('运行结束后删除未执行文件钩子的工作目录，并恢复外层临时目录', () => {
  const parent = tmpdir();
  const cleanup = setup();
  const root = tmpdir();
  const nested = mkdtempSync(join(root, 'aw-test-'));
  writeFileSync(join(nested, 'fixture'), 'test');
  cleanup();
  expect(existsSync(root)).toBe(false);
  expect(tmpdir()).toBe(parent);
});

it('未执行 teardown 的独立脚本退出时只删除自己的目录', () => {
  const url = new URL('./temp.ts', import.meta.url).href;
  const dir = execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import { redirectTmpdir } from ${JSON.stringify(url)}; console.log(redirectTmpdir('aw-review-').dir);`,
    ],
    { encoding: 'utf8' },
  ).trim();
  expect(dir).toContain('aw-review-');
  expect(existsSync(dir)).toBe(false);
  expect(existsSync(tmpdir())).toBe(true);
});
