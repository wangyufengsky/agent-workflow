import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// `os.tmpdir()` reads TMPDIR on macOS and Linux, TEMP and TMP on Windows.
const KEYS = ['TMPDIR', 'TEMP', 'TMP'] as const;

/**
 * Makes a directory in the current temporary directory and points `os.tmpdir()` at it, for this process and the ones
 * it starts afterwards, so that whatever tests create with `mkdtemp(join(tmpdir(), …))` lands inside it and goes with
 * it (07 §7).
 */
export function redirectTmpdir(prefix: string): { dir: string; cleanup(): void } {
  const previous = KEYS.map((key) => process.env[key]);
  const dir = mkdtempSync(join(tmpdir(), prefix));
  for (const key of KEYS) process.env[key] = dir;
  function cleanup() {
    process.off('exit', cleanup);
    try {
      rmSync(dir, { recursive: true, force: true });
    } finally {
      KEYS.forEach((key, i) => {
        const value = previous[i];
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      });
    }
  }
  // 加载失败时可能没有 teardown。进程正常退出时仍清除本次创建的目录。
  process.once('exit', cleanup);
  return { dir, cleanup };
}
