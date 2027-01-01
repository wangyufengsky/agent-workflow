import { realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { DEFAULT_OPENCODE_CONNECTION, OpencodeMode, RuntimeStatus, setOpencodeConnectionOp } from '@aw/shared';
import { execa } from 'execa';
import { expect } from 'vitest';
import { createTestApp, type TestApp, type TestAppOptions } from './app.ts';

export function isolatedHome(fixture: NodeJS.ProcessEnv, home: string) {
  return {
    ...fixture,
    OPENCODE_TEST_HOME: home,
    HOME: home,
    USERPROFILE: home,
    OPENCODE_DISABLE_SHARE: '1',
    OPENCODE_DISABLE_AUTOUPDATE: '1',
    OPENCODE_DISABLE_LSP_DOWNLOAD: '1',
    OPENCODE_DISABLE_EXTERNAL_SKILLS: '1',
    npm_config_registry: 'http://127.0.0.1:1/',
    npm_config_cache: join(home, '.npm'),
    npm_config_offline: 'true',
    npm_config_fetch_retries: '0',
  };
}

export async function startService(env: NodeJS.ProcessEnv, cwd: string) {
  const child = execa('opencode', ['serve', '--hostname', '127.0.0.1', '--port', '0'], {
    cwd,
    env,
    extendEnv: false,
    buffer: false,
    reject: false,
    stdin: 'ignore',
    killDescendants: true,
  });
  child.stderr?.resume();
  for await (const line of createInterface({ input: child.stdout })) {
    const address = /listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(line)?.[1];
    if (address)
      return {
        address,
        port: Number(new URL(address).port),
        async stop() {
          child.kill();
          await child;
        },
      };
  }
  throw new Error('OpenCode failed to listen');
}

/** 同一份脚本模型和业务断言，只改变 OpenCode 的启动方。配置目录均由当前测试创建。 */
export async function createScriptedApp(
  config: string,
  {
    externalSkills,
    ...options
  }: Pick<TestAppOptions, 'cipher' | 'dataDir' | 'routes' | 'browserHost'> & { externalSkills?: boolean } = {},
): Promise<TestApp> {
  const home = await realpath(dirname(config));
  const env = isolatedHome(
    {
      ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:AW_|OPENCODE_)/i.test(key))),
      OPENCODE_CONFIG: config,
      OPENCODE_DISABLE_MODELS_FETCH: '1',
      OPENCODE_DB: join(home, 'opencode.db'),
      ...Object.fromEntries(['DATA', 'CONFIG', 'STATE', 'CACHE'].map((key) => [`XDG_${key}_HOME`, join(home, key)])),
    },
    home,
  );
  const reuse = process.env.AW_TEST_OPENCODE_REUSE === '1';
  const t = await createTestApp({
    ...options,
    realOpencode: true,
    env,
    ...(reuse && { configEnv: { AW_DESKTOP_EXECUTABLE: process.execPath } }),
  });
  let service: Awaited<ReturnType<typeof startService>> | undefined;
  async function close() {
    try {
      await t.close();
    } finally {
      await service?.stop();
    }
  }
  try {
    if (reuse) {
      // 只有测试自己启动的外部服务会读取合成的 ~/.agents。独立托管仍按产品默认策略。
      service = await startService(externalSkills ? { ...env, OPENCODE_DISABLE_EXTERNAL_SKILLS: '0' } : env, home);
      const saved = await t.call(setOpencodeConnectionOp, {
        ...DEFAULT_OPENCODE_CONNECTION,
        mode: OpencodeMode.External,
        port: service.port,
        autoLaunch: false,
      });
      expect(saved.status).toBe(200);
    }
    await t.app.start(t.port);
    const runtime = await t.app.services.runtime.snapshot();
    expect(runtime).toMatchObject({
      status: RuntimeStatus.Ready,
      ...(service && { external: true, url: service.address }),
    });
    return { ...t, close };
  } catch (error) {
    await close();
    throw error;
  }
}
