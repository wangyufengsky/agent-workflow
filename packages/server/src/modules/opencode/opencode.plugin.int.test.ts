import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_OPENCODE_CONNECTION,
  getOpencodeConnectionOp,
  OpencodeIssue,
  OpencodeMode,
  setOpencodeConnectionOp,
  setOpencodeHeadersOp,
} from '@aw/shared';
import { expect, it } from 'vitest';
import { createTestApp } from '../../../test/helpers/app.ts';
import { testCipher } from '../../../test/helpers/cipher.ts';
import { isolatedEnv } from '../../../test/helpers/executables.ts';

async function fixture() {
  const home = await mkdtemp(join(tmpdir(), 'aw-home-'));
  const dir = join(home, '.opencode');
  const plugins = join(dir, 'plugins');
  const file = join(plugins, 'agent-workflow.js');
  const source = join(home, 'external.js');
  await mkdir(plugins, { recursive: true });
  await writeFile(source, 'export default {}');
  const env = await isolatedEnv(home, home, { git: false });
  const start = () =>
    createTestApp({
      env,
      realOpencode: true,
      cipher: testCipher,
      configEnv: { AW_DESKTOP_EXECUTABLE: process.execPath, AW_OPENCODE_PLUGIN_FILE: join(home, 'bridge.js') },
    });
  return { start, dir, file, source };
}

it('插件首次安装和自动更新只写 AW 自有文件，关闭跟随后保留插件，退出清理运行状态', async () => {
  const { start, dir, file, source } = await fixture();
  const profile = join(dir, 'agent-workflow', 'profile.json');
  const active = join(dir, 'agent-workflow', 'active.json');
  const original = join(dir, 'opencode.jsonc');
  const config = '// original\n{"plugin":["test"]}';
  await writeFile(original, config);
  const t = await start();
  const password = randomUUID();
  const prefs = { ...DEFAULT_OPENCODE_CONNECTION, mode: OpencodeMode.Managed };
  try {
    await t.call(setOpencodeConnectionOp, { ...prefs, password });
    await t.call(setOpencodeHeadersOp, { items: [{ name: 'X-Test', value: password, secret: true }] });
    await Promise.all([t.app.start(t.port), t.app.services.runtime.snapshot(), t.app.services.runtime.snapshot()]);
    expect((await t.call(getOpencodeConnectionOp, {})).body).toEqual({ ...prefs, hasPassword: true });
    expect(await readFile(file, 'utf8')).toContain('export default {}');
    expect(JSON.parse(await readFile(profile, 'utf8'))).toMatchObject({ port: 0 });
    await writeFile(source, 'export default {id:"updated"}');
    await t.call(setOpencodeConnectionOp, { ...prefs, autoLaunch: false });
    expect(await readFile(file, 'utf8')).toContain('id:"updated"');
    expect(JSON.parse(await readFile(profile, 'utf8'))).toMatchObject({ autoLaunch: false });
    for (const path of [file, profile, active]) {
      const text = await readFile(path, 'utf8');
      for (const privateValue of [password, t.app.mcpToken, t.app.assistantMcpToken])
        expect(text).not.toContain(privateValue);
    }
  } finally {
    await t.close();
  }
  await expect(readFile(active)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await readFile(original, 'utf8')).toBe(config);
  expect(await readFile(file, 'utf8')).toContain('id:"updated"');
});

it('安装遇到预存同名文件时保留原文并报告冲突，托管方式仍可选择', async () => {
  const { start, file } = await fixture();
  const plugin = 'export default {id:"my-plugin"}';
  await writeFile(file, plugin);
  const t = await start();
  try {
    await t.call(setOpencodeConnectionOp, { ...DEFAULT_OPENCODE_CONNECTION, mode: OpencodeMode.Managed });
    await t.app.start(t.port);
    expect((await t.call(getOpencodeConnectionOp, {})).body.pluginIssue).toBe(OpencodeIssue.Conflict);
    expect(await readFile(file, 'utf8')).toBe(plugin);
  } finally {
    await t.close();
  }
});

it('另一份 AW 数据目录不能覆盖正在使用的本机插件入口和活动记录', async () => {
  const { start, dir, file, source } = await fixture();
  const a = await start();
  const b = await start();
  const active = join(dir, 'agent-workflow', 'active.json');
  const profile = join(dir, 'agent-workflow', 'profile.json');
  const files = () => Promise.all([active, file, profile].map((path) => readFile(path, 'utf8')));
  const settings = { ...DEFAULT_OPENCODE_CONNECTION, mode: OpencodeMode.Managed };
  try {
    await a.call(setOpencodeConnectionOp, settings);
    await a.app.start(a.port);
    const before = await files();
    await writeFile(source, 'export default {id:"another"}');
    try {
      await b.call(setOpencodeConnectionOp, { ...settings, autoLaunch: false });
      await b.app.start(b.port);
      expect((await b.call(getOpencodeConnectionOp, {})).body.pluginIssue).toBe(OpencodeIssue.Conflict);
    } finally {
      await b.close();
    }
    expect(await files()).toEqual(before);
  } finally {
    await a.close();
  }
});
