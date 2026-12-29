import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat, truncate, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PermissionMode, TranscriptEntryKind, transcriptPageSchema } from '@aw/shared';
import { expect, test } from '@playwright/test';
import { drop } from './drop-files.ts';
import { sshDesktop } from './ssh-live.ts';

test.skip(!process.env.AW_OC_TEST_MODEL, '需显式选择已核实的免费模型 AW_OC_TEST_MODEL');
test('免费模型用附件引用上传 86 MiB 安装包，检查后只下载一张报告，下一轮跟随读取', async ({ request }, info) => {
  test.setTimeout(10 * 60_000);
  const { root, input, page, remote, id, serverId, read, fetchFile, dispose } = await sshDesktop(
    request,
    PermissionMode.Ask,
  );
  try {
    const token = randomUUID();
    const file = join(root, 'trade-api.jar');
    const payload = join(root, 'payload.bin');
    await writeFile(payload, 'AW package');
    await truncate(payload, 86 * 1024 ** 2);
    await writeFile(join(root, 'receipt.txt'), token + '\n');
    execFileSync('jar', ['--create', '--file', file, '--no-compress', 'receipt.txt', 'payload.bin'], { cwd: root });
    const size = (await stat(file)).size;
    const hash = createHash('sha256');
    for await (const part of createReadStream(file)) hash.update(part);
    const path = '/tmp/trade-api.jar';
    const report = '/tmp/receipt.txt';
    const command = `unzip -p ${path} receipt.txt > ${report} && cat ${report}`;
    const panel = page.getByTestId('ssh-panel');
    const history = page.getByTestId('home-messages');
    const cards = page.getByTestId('confirmation-card');
    const approve = () => cards.last().getByRole('button', { name: '确认', exact: true }).click();
    await drop(page, input, [file]);
    await expect(input.locator('xpath=ancestor::form')).toContainText('本地文件');
    await expect(panel).toHaveCount(0);
    await input.fill(
      `在所选 SIT 发布验证上依次完成以下三步。用 app_tools 发现并用 app_call 调用专用 SSH 工具。第一步用 ssh_upload 直接以本条消息中的附件 ID 上传到 ${path}，不要读取原件或执行其他检查。第二步用 ssh_exec 严格按原文执行这条命令生成并检查报告：${command}\n第三步用 ssh_download 下载 ${report} 到本对话，保留原名。每步只执行一次，遇到审批请等待，确认返回成功后继续。全部完成只回复「报告已取回」。`,
    );
    await input.press('ControlOrMeta+Enter');
    await expect(cards.last()).toContainText('上传执行时的文件', { timeout: 180_000 });
    await expect(cards.last()).toContainText('目标存在时将覆盖');
    await expect(panel).toHaveCount(0);
    await approve();
    const progress = panel.getByRole('progressbar');
    await expect(progress).toBeVisible({ timeout: 25000 });
    await expect
      .poll(async () => Number(await progress.getAttribute('value')), { intervals: [30, 60, 100] })
      .toBeGreaterThan(0);
    expect(Number(await progress.getAttribute('value'))).toBeLessThan(size);
    await page.screenshot({ scale: 'css', path: info.outputPath('ssh-live-progress.png') });
    await page.getByRole('button', { name: '收起工作台', exact: true }).first().click();
    await expect(cards.last()).toContainText(command, { timeout: 180_000 });
    await expect(panel).toHaveCount(0);
    expect((await remote.exec('sha256sum', path)).split(' ')[0]).toBe(hash.digest('hex'));
    await approve();
    await expect(history.getByText(`发布验证 · ${report}`, { exact: true })).toHaveCount(1, { timeout: 180_000 });
    await expect(panel).toHaveCount(0);
    await expect(cards).toHaveCount(2);
    const base = `/assistant/conversations/${id}`;
    expect(await (await fetchFile(base + '/files/raw?path=receipt.txt')).text()).toBe(token + '\n');
    const log = transcriptPageSchema.parse(await read(base + '/transcript'));
    const call = log.entries.find((e) => e.kind === TranscriptEntryKind.ToolCall && e.data.tool.endsWith('ssh_upload'));
    if (call?.kind !== TranscriptEntryKind.ToolCall) throw new Error('Missing upload call');
    expect(Object.keys(call.data.input).sort()).toEqual(['attachment_id', 'path', 'serverId']);
    expect(call.data.input).toMatchObject({ serverId, path });
    expect(
      log.entries.filter((e) => e.kind === TranscriptEntryKind.Attachment && e.data.path === 'receipt.txt'),
    ).toHaveLength(1);
    await expect(history.getByText('报告已取回', { exact: true }).last()).toBeVisible({ timeout: 120_000 });
    await input.fill(
      `现在请专门调用一次 ssh_read_file 读取所选服务器上的 ${report} 最新原文，按原文回复，不能复用上次结果。`,
    );
    await input.press('ControlOrMeta+Enter');
    await expect(panel.getByTestId('ssh-preview')).toContainText(token, { timeout: 180_000 });
    const { activities } = await read(`/ssh/conversations/${id}`);
    expect(activities.map((a: { kind: string }) => a.kind)).toEqual(['upload', 'exec', 'download', 'read']);
    await page.screenshot({ scale: 'css', path: info.outputPath('ssh-live-report.png') });
  } finally {
    await dispose();
  }
});
