import { mkdir, mkdtemp, realpath, rename, stat, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { attachmentSchema, ThemeId } from '@aw/shared';
import { expect, type Locator, type Page, test } from '@playwright/test';
import { WHITE_PNG_BASE64 } from '../packages/server/test/fixtures/white-png.ts';
import { desktop } from './collaboration-desktop.ts';
import { collaborationModel } from './collaboration-model.ts';
import { addFromMenu, createRepo } from './helpers.ts';

async function drop(page: Page, input: Locator, files: string[]) {
  const client = await page.context().newCDPSession(page);
  try {
    const box = await input.boundingBox();
    if (!box) throw new Error('Missing draft field');
    const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    for (const type of ['dragEnter', 'dragOver', 'drop'] as const) {
      await client.send('Input.dispatchDragEvent', {
        type,
        ...point,
        data: { items: [], files, dragOperationsMask: 1 },
      });
    }
  } finally {
    await client.detach();
  }
}

test('桌面拖入大文件，选择同名原件，粘贴无路径截图，发送后按需定位和补选', async ({ request }, info) => {
  test.setTimeout(150000);
  const root = await mkdtemp(join(tmpdir(), 'aw-local-files-'));
  const profile = join(root, 'profile');
  const log = join(root, '应用 日志.log');
  const jar = join(root, '服务.jar');
  const other = join(root, '另一份', '服务.jar');
  await mkdir(join(root, '另一份'));
  for (const [path, size] of [
    [log, 2 * 1024 ** 3],
    [jar, 86 * 1024 ** 2],
    [other, 128],
  ] as const) {
    await writeFile(path, '');
    await truncate(path, size);
  }
  const model = collaborationModel({ projectId: '', workflowId: '' }, () => '收到所选资料。');
  await new Promise<void>((resolve) => model.server.listen(0, '127.0.0.1', resolve));
  const address = model.server.address();
  if (!address || typeof address === 'string') throw new Error('Missing test address');
  let session: Awaited<ReturnType<typeof desktop>> | undefined;
  try {
    session = await desktop(root, profile, `http://127.0.0.1:${address.port}`, request);
    const { page, origin, post, patch } = session;
    await expect(page.getByTestId('check-可用的模型')).toContainText('已就绪', { timeout: 60000 });
    await post('/projects', { repoPath: createRepo() });
    await patch('/settings', { 'ai.defaultModel': 'local/chat', 'ui.theme': ThemeId.Codex });
    await page.goto(`${origin}/?assistant=true`);
    const input = page.getByLabel('告诉助手，或开始任务', { exact: true });
    const draft = input.locator('xpath=ancestor::form');
    const history = page.getByTestId('home-messages');
    const added: string[] = [];
    const lookups: string[] = [];
    page.on('request', (r) => {
      const url = new URL(r.url());
      if (url.pathname.endsWith('/attachments/local-file')) {
        expect(Object.keys(r.postDataJSON())).toEqual(['path']);
        added.push(r.postDataJSON().path);
      }
      if (r.method() === 'GET' && /\/attachments\/[^/]+$/.test(url.pathname)) lookups.push(url.pathname);
    });
    await input.fill('请核对这次发布的资料');
    await drop(page, input, [log, jar]);
    await expect(draft.getByText(/本地文件/)).toHaveCount(2);
    const chooser = page.waitForEvent('filechooser');
    await addFromMenu(page, '上传文件…');
    await (await chooser).setFiles(other);
    await expect(draft.getByText(/本地文件/)).toHaveCount(3);
    expect(added.sort()).toEqual([log, jar, other].sort());
    const pasted = page.waitForResponse((r) => r.url().endsWith('/attachments') && r.request().method() === 'POST');
    await input.evaluate((element, image) => {
      const clipboardData = new DataTransfer();
      clipboardData.items.add(
        new File([Uint8Array.from(atob(image), (c) => c.charCodeAt(0))], '截图.png', { type: 'image/png' }),
      );
      element.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData }));
    }, WHITE_PNG_BASE64);
    const photo = attachmentSchema.parse(await (await pasted).json());
    expect(photo.format).toBe('png');
    await expect(draft.getByRole('button', { name: '查看 截图.png' })).toBeVisible();
    await draft.getByRole('button', { name: '移除 截图.png' }).click();
    for (const theme of [ThemeId.Codex, ThemeId.Default]) {
      await patch('/settings', { 'ui.theme': theme });
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      await page.screenshot({ path: info.outputPath(`local-${theme}.png`), scale: 'css', animations: 'disabled' });
    }
    const sent = page.waitForRequest((r) => r.method() === 'POST' && r.url().endsWith('/messages'));
    await input.press('ControlOrMeta+Enter');
    const message = (await sent).postDataJSON();
    expect(message.attachmentIds).toHaveLength(3);
    expect(JSON.stringify(message)).not.toContain(root);
    await expect(history).toContainText('收到所选资料。', { timeout: 60000 });
    await page.reload();
    const same = history.getByRole('button', { name: '查看 服务.jar' });
    await expect(same).toHaveCount(2);
    expect(lookups).toEqual([]);
    await same.first().focus();
    await expect(same.first()).toHaveAttribute('title', await realpath(jar));
    await same.last().hover();
    await expect(same.last()).toHaveAttribute('title', await realpath(other));
    expect(lookups).toHaveLength(2);
    await input.fill('保留下一条问题');
    await rename(other, join(root, '新文件.jar'));
    await same.last().click();
    const dialog = page.getByRole('dialog', { name: '服务.jar' });
    await expect(dialog).toContainText('无法读取这份本地文件');
    const replacement = page.waitForEvent('filechooser');
    await dialog.getByRole('button', { name: '重新选择' }).click();
    await (await replacement).setFiles(join(root, '新文件.jar'));
    await expect(draft.getByRole('button', { name: '查看 新文件.jar' })).toBeVisible();
    await expect(same).toHaveCount(2);
    await expect(input).toHaveValue('保留下一条问题');
    expect((await stat(log)).size).toBe(2 * 1024 ** 3);
  } finally {
    await session?.app.close();
    model.server.close();
  }
});
