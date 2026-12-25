import { Platform, startupEnvironmentInputSchema } from '@aw/shared';
import { expect, it } from 'vitest';
import { applyStartupEnvironment, scopedStartupEnvironment } from './startup-environment.ts';

it('replaces all Windows spellings of changed names and suppresses inherited copies of deferred secrets', () => {
  const shell = {
    Path: 'system',
    path: 'duplicate',
    Example_Key: 'inherited',
    example_key: 'duplicate',
    OTHER: 'kept',
  };
  const env = scopedStartupEnvironment(shell);
  applyStartupEnvironment(env, { PATH: 'saved' }, ['EXAMPLE_KEY'], Platform.Win32);
  expect(env).toEqual({ PATH: 'saved', OTHER: 'kept' });
  applyStartupEnvironment(env, { EXAMPLE_KEY: 'unlocked' }, [], Platform.Win32);
  expect(env).toEqual({ PATH: 'saved', EXAMPLE_KEY: 'unlocked', OTHER: 'kept' });
  expect(shell).toMatchObject({ Path: 'system', Example_Key: 'inherited' });
});

it('does not fold unrelated Unix environment variable spellings', () => {
  const env = scopedStartupEnvironment({ Path: 'legacy', PATH: 'system', Example_Key: 'other' });
  applyStartupEnvironment(env, { PATH: 'saved' }, ['EXAMPLE_KEY'], Platform.Linux);
  expect(env).toEqual({ Path: 'legacy', PATH: 'saved', Example_Key: 'other' });
});

it('启动与凭据解锁不会把外部 Git 检出定位带给任务、终端或原生工具', () => {
  const inherited = {
    GIT_DIR: 'outside',
    GIT_COMMON_DIR: 'outside',
    GIT_INDEX_FILE: 'outside',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'core.worktree',
    GIT_CONFIG_VALUE_0: 'outside',
    GIT_CONFIG_GLOBAL: 'global',
    GIT_SSH_COMMAND: 'ssh',
    PATH: 'bin',
    GIT_AUTHOR_NAME: 'author',
  };
  const env = scopedStartupEnvironment(inherited);
  const expected = { PATH: 'bin', GIT_CONFIG_GLOBAL: 'global', GIT_SSH_COMMAND: 'ssh', GIT_AUTHOR_NAME: 'author' };
  expect(env).toEqual(expected);
  applyStartupEnvironment(env, { GIT_WORK_TREE: 'old', Git_Dir: 'old' }, [], Platform.Win32);
  applyStartupEnvironment(env, { GIT_INDEX_FILE: 'unlocked' }, []);
  expect(env).toEqual(expected);
  expect(inherited.GIT_INDEX_FILE).toBe('outside');
  for (const name of ['GIT_DIR', 'Git_Work_Tree', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_CONFIG_VALUE_12']) {
    expect(
      startupEnvironmentInputSchema.safeParse({ items: [{ name, secret: false, value: 'redirect' }] }).success,
    ).toBe(false);
  }
});
