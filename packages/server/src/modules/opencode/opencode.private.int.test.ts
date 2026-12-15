import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pino } from 'pino';
import { expect, it } from 'vitest';
import { createRuntimeClient } from './opencode.client.ts';
import type { OpencodeRuntime } from './opencode.runtime.ts';

it('自动会话使用运行时默认模型时同样禁用分享和自动压缩', async () => {
  const runtime = {
    onEvent: () => () => undefined,
    onLost: () => () => undefined,
    sdk: () => ({ config: { get: async () => ({ data: {} }) } }),
  } as unknown as OpencodeRuntime;
  const client = createRuntimeClient(runtime, pino({ level: 'silent' }));
  const dir = await mkdtemp(join(tmpdir(), 'aw-private-'));
  try {
    const result = await client.prepareDelegationModel({
      sourceDirectory: dir,
      sourceSessionId: null,
      targetDirectory: dir,
      privateSession: true,
      model: null,
    });
    expect(result).toBeNull();
    const file = join(dir, 'opencode.json');
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({
      share: 'disabled',
      autoshare: false,
      compaction: { auto: false, prune: false },
    });
    expect((await stat(file)).mode & 0o077).toBe(0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
