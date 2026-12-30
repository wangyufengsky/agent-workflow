import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PermissionMode, SshAuthKind, ThemeId } from '@aw/shared';
import { type APIRequestContext, expect } from '@playwright/test';
import { startSsh } from '../packages/server/test/helpers/ssh.ts';
import { desktop } from './collaboration-desktop.ts';
import { createRepo } from './helpers.ts';

export async function sshDesktop(
  request: APIRequestContext,
  mode: PermissionMode = PermissionMode.Full,
  setup: 'selected' | 'known' | 'password' = 'selected',
) {
  const model = process.env.AW_OC_TEST_MODEL;
  if (!model || !/^opencode\/[\w.-]+-free$/.test(model))
    throw new Error('Set AW_OC_TEST_MODEL to a verified free OpenCode model');
  const root = await mkdtemp(join(tmpdir(), 'aw-live-ssh-'));
  const known = setup === 'known';
  const keyPath = join(root, 'login');
  if (known) execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', keyPath]);
  const session = await desktop(root, join(root, 'profile'), '', request, {
    model,
    ...(setup !== 'selected' && { home: root }),
  });
  const { page, patch, post, origin } = session;
  const remote = await startSsh(known ? { publicKey: await readFile(`${keyPath}.pub`, 'utf8') } : {});
  const dispose = async () => {
    try {
      await session.app.close();
    } finally {
      await remote.stop();
    }
  };
  try {
    await expect(page.getByTestId('check-可用的模型')).toContainText('已就绪', { timeout: 60_000 });
    await patch('/settings', { 'ui.theme': ThemeId.Codex, 'ai.defaultModel': model });
    await post('/projects', { repoPath: createRepo() });
    const { id } = (await (
      await post('/assistant/conversations', { title: '远程发布核验', permissionMode: mode })
    ).json()) as { id: string };
    const config = remote.config;
    if (known) {
      config.authKind = SshAuthKind.PrivateKey;
      config.keyPath = keyPath;
      const key = await remote.exec('cat', '/tmp/hostkey.pub');
      await mkdir(join(root, '.ssh'), { recursive: true });
      await writeFile(join(root, '.ssh', 'known_hosts'), `[${config.host}]:${config.port} ${key}`);
    }
    const { id: serverId } = (await (await post('/ssh/servers', { config })).json()) as { id: string };
    if (setup === 'selected')
      await post(`/ssh/servers/${serverId}/connect`, {
        secret: remote.password,
        trustedHost: { algorithm: 'ssh-ed25519', fingerprint: await remote.fingerprint() },
      });
    await page.goto(`${origin}/?conversation=${id}`);
    await expect(page.getByRole('link', { name: 'OpenCode 运行中', exact: true })).toBeVisible({ timeout: 60_000 });
    const input = page.getByLabel('告诉助手，或开始任务', { exact: true });
    if (setup === 'selected') {
      await input.fill(`@${remote.config.name}`);
      await page.getByRole('option', { name: /发布验证/ }).click();
      await expect(page.getByTestId('ssh-current')).toBeVisible();
    }
    return { ...session, id, serverId, remote, dispose, input, root };
  } catch (error) {
    await dispose();
    throw error;
  }
}
