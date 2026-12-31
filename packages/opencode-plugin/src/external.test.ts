import type { PluginInput } from '@opencode-ai/plugin';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const disk = vi.hoisted(() => new Map<string, string>());
const opened = vi.hoisted(() => [] as string[]);
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  return {
    ...fs,
    readFileSync(path: URL, encoding: BufferEncoding) {
      if (path instanceof URL && path.pathname.includes('/agent-workflow/')) {
        return disk.get(path.pathname.split('/').at(-1) ?? '');
      }
      return fs.readFileSync(path, encoding);
    },
  };
});
vi.mock('node:child_process', () => ({
  spawn(executable: string) {
    opened.push(executable);
    return { on() {}, unref() {} };
  },
}));

const profile = {
  owner: 'agent-workflow-local',
  port: 4100,
  autoLaunch: true,
  agent: { 'aw-assistant': { hidden: true } },
  command: { 'aw-explicit': { template: '$ARGUMENTS' } },
  servers: ['agent-workflow-app'],
  skills: { paths: ['/app/skills'] },
  skillNames: ['aw-submit'],
};
const target = 'http://127.0.0.1:4100';
const load = async (url = target, directory = '/repo') => {
  const plugin = (await import('./external.ts')).default;
  return plugin.server({ serverUrl: new URL(url), directory } as PluginInput);
};

beforeEach(() => {
  vi.resetModules();
  disk.clear();
  opened.length = 0;
  vi.stubGlobal('AW_DESKTOP', { executable: process.execPath, args: [] });
  vi.stubEnv('AW_BUILTIN_SKILLS_DIR', undefined);
  disk.set('profile.json', JSON.stringify(profile));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it('只跟随配置的回环服务，同进程多个工作目录只打开一次', async () => {
  const plugin = (await import('./external.ts')).default;
  expect(await plugin.server({ directory: '/repo' } as PluginInput)).toEqual({});
  for (const address of [
    'http://localhost:4096',
    'http://127.0.0.1:4096',
    'http://example.invalid:4100',
    'https://127.0.0.1:4100',
  ]) {
    expect(await load(address)).toEqual({});
  }
  expect(opened).toEqual([]);
  await Promise.all([load(), load(), load()]);
  expect(opened).toEqual([process.execPath]);
});

it('AW 已经打开时不抢焦点，主动退出后不随下一个目录重复弹出', async () => {
  disk.set('active.json', JSON.stringify({ owner: profile.owner, pid: process.pid, port: 4100 }));
  await load();
  disk.delete('active.json');
  await load();
  expect(opened).toEqual([]);
});

it('关闭跟随只影响桌面启动，托管的子进程完全跳过外部插件', async () => {
  disk.set('profile.json', JSON.stringify({ ...profile, autoLaunch: false }));
  expect((await load()).config).toBeDefined();
  vi.stubEnv('AW_BUILTIN_SKILLS_DIR', '/app/skills');
  expect(await load()).toEqual({});
  expect(opened).toEqual([]);
});

it('配置不完整时不阻塞原服务，也不会打开桌面', async () => {
  for (const invalid of [
    { port: 4100, autoLaunch: true },
    { ...profile, agent: { bad: null } },
    { ...profile, command: { bad: {} } },
    { ...profile, servers: ['*'] },
    { ...profile, skillNames: ['*'] },
    { ...profile, skills: { paths: ['relative'] } },
  ]) {
    disk.set('profile.json', JSON.stringify(invalid));
    expect(await load()).toEqual({});
  }
  expect(opened).toEqual([]);
});

it('碰到同名角色、命令、工具授权或 MCP 时保留用户配置', async () => {
  const hooks = await load();
  for (const data of [
    { agent: { 'aw-assistant': { description: 'original' } } },
    { command: { 'aw-explicit': { template: 'original' } } },
    { mcp: { 'agent-workflow-app': { type: 'local' as const, command: ['existing'], enabled: false } } },
    { mcp: { 'agent-workflow-app.extra': { type: 'local' as const, command: ['existing'] } } },
    { permission: { edit: 'ask' as const, 'agent-workflow-app_*': 'allow' as const } },
    { permission: { edit: 'ask' as const, skill: { 'aw-submit': 'allow' as const } } },
  ]) {
    const config = structuredClone(data);
    await hooks.config?.(config);
    expect(config).toEqual(data);
  }
});

it('只为当前 AW 的私有产物目录补充窗口策略，保留共享仓库和用户的显式设置', async () => {
  const live = { owner: profile.owner, pid: process.pid, port: profile.port, pipe: 'active', filesRoot: '/files' };
  disk.set('active.json', JSON.stringify(live));
  const defaults = { auto: true, prune: true, tail_turns: 3 };
  for (const dir of ['/repo', '/files/owned']) {
    const explicit = { model: 'fixture/custom', compaction: { ...defaults } };
    await (await load(target, dir)).config?.(explicit);
    expect(explicit.compaction).toEqual(defaults);
  }
  const privateConfig = {};
  await (await load(target, '/files/owned')).config?.(privateConfig);
  expect(privateConfig).toMatchObject({ compaction: { auto: false, prune: false, tail_turns: 0 } });
  for (const dir of ['/repo', '/files-next/other', '/files/owned/nested']) {
    const project = {};
    await (await load(target, dir)).config?.(project);
    expect(project).not.toHaveProperty('compaction');
  }
  disk.delete('active.json');
  const inactive = {};
  await (await load(target, '/files/owned')).config?.(inactive);
  expect(inactive).not.toHaveProperty('compaction');
});
