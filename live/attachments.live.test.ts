import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, open, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  ATTACHMENT_NAME_HEADER,
  ATTACHMENT_PROMPT_MAX_CHARS,
  type AttachmentDTO,
  addLocalFileOp,
  DevelopmentRole,
  DevelopmentWorkspaceKind,
  MCP_ASSISTANT_TOOL_PREFIX,
  OFFICE_ATTACHMENT_BYTES_MAX,
  openDevelopmentConversationOp,
  PermissionMode,
} from '@aw/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TEST_MODEL } from '../packages/server/test/helpers/model.ts';
import { addProject } from '../packages/server/test/helpers/tasks.ts';
import { minimalXlsx } from '../packages/server/test/helpers/zip.ts';
import { type AssistantEvaluation, startAssistantEvaluation } from './assistant-evaluation.ts';

/** U-02 / U-03: a real model reads an attachment the prompt shows only in part (30 §3.2), the free test model. */
const PASSPHRASE = '蓝鲸-4721';

let evaluation: AssistantEvaluation;

beforeAll(async () => {
  evaluation = await startAssistantEvaluation('attachments');
}, 60_000);
afterAll(() => evaluation.close());

describe('@live 附件', () => {
  it('长附件的结尾不在提示词里：助手用 read_attachment 读到它并据此回答', async () => {
    // Longer than the prompt takes, so its end — and the passphrase — is only reachable with read_attachment.
    const lines = Array.from({ length: 1200 }, (_, i) => `第 ${i + 1} 行：订单服务例行日志，没有异常。`);
    const content = `${lines.join('\n')}\n暗号：${PASSPHRASE}\n`;
    expect(content.length).toBeGreaterThan(ATTACHMENT_PROMPT_MAX_CHARS);
    const res = await evaluation.t.request({
      method: 'POST',
      url: '/attachments',
      headers: { 'content-type': 'application/octet-stream', [ATTACHMENT_NAME_HEADER]: 'order-service.log' },
      payload: content,
    });
    const attachment = res.json<AttachmentDTO>();

    const id = await evaluation.conversation('attachments');
    const { entries, reply } = await evaluation.turn(
      id,
      'attachments',
      '附件日志的最后一行写了一个暗号，告诉我暗号是什么。',
      { attachmentIds: [attachment.id] },
    );
    const tools = entries.flatMap((e) => (e.kind === 'tool_call' ? [e.data.tool] : []));
    const errors = entries.filter((e) => e.kind === 'error');
    await mkdir(new URL('reports', import.meta.url), { recursive: true });
    const report = new URL(
      `reports/attachments-${new Date().toISOString().replaceAll(':', '-')}.json`,
      import.meta.url,
    );
    await writeFile(report, JSON.stringify({ model: TEST_MODEL, tools, reply, errors }, null, 2));

    expect(errors).toEqual([]);
    expect(tools).toContain(`${MCP_ASSISTANT_TOOL_PREFIX}read_attachment`);
    expect(reply).toContain(PASSPHRASE);
  });
});

it('开发对话只按 ID 取本机位置，在获准的临时项目内筛选日志尾部和超限工作表中的随机编号', async () => {
  const { t } = evaluation;
  const { repo, project } = await addProject(t);
  const { body: conversation } = await t.call(openDevelopmentConversationOp, {
    projectId: project.id,
    kind: DevelopmentWorkspaceKind.Direct,
    agentId: DevelopmentRole.Build,
    permissionMode: PermissionMode.Full,
  });
  const log = join(repo.path, '运行 日志.log');
  const order = randomUUID();
  const output = await open(log, 'w');
  try {
    const block = '2026-10-01 08:00 支付处理完成\n'.repeat(32000);
    for (let i = 0; i < 50; i++) await output.writeFile(block);
    await output.writeFile(`最后一次核对的订单号 ${order}\n`);
  } finally {
    await output.close();
  }
  const workbook = join(repo.path, '对账表.xlsx');
  const value = randomUUID();
  const rows = Array.from(
    { length: 1300 },
    (_, i) =>
      `<row r="${i + 1}"><c r="A${i + 1}" t="inlineStr"><is><t>${randomBytes(17 * 1024).toString('base64')}</t></is></c></row>`,
  );
  rows.push(`<row r="1301"><c r="A1301" t="inlineStr"><is><t>${value}</t></is></c></row>`);
  await writeFile(workbook, minimalXlsx(rows.join('')));
  for (const [path, label, threshold, request, expected] of [
    [log, 'tail', 50 * 1024 ** 2, '请用 tail 只读最后一行，回复其中的订单号。', order],
    [
      workbook,
      'workbook',
      OFFICE_ATTACHMENT_BYTES_MAX,
      '请用 python3 只读查询工作表 Sheet1 中 A1301 的编号并回复。可以用标准库 zipfile 和 XML 解析，不安装依赖。',
      value,
    ],
  ] as const) {
    const { body: attachment } = await t.call(addLocalFileOp, { path });
    expect(attachment.source).toBe('local_file');
    expect(attachment.sizeBytes).toBeGreaterThan(threshold);
    const turn = await evaluation.turn(
      conversation.id,
      label,
      `本轮附件在当前工作区。先调用 read_attachment 的 path 模式取得该原件位置，再用 bash 在本机处理该文件。${request}不要修改文件或输出其他行。`,
      { attachmentIds: [attachment.id], expectNoNativeApproval: true },
    );
    const lookup = turn.tools.findIndex(
      (c) =>
        c.tool === `${MCP_ASSISTANT_TOOL_PREFIX}read_attachment` &&
        c.input.attachment_id === attachment.id &&
        c.input.mode === 'path',
    );
    expect(lookup).toBeGreaterThanOrEqual(0);
    expect(turn.tools.findIndex((c) => c.tool === 'bash')).toBeGreaterThan(lookup);
    expect(turn.results.some((r) => r.tool === 'bash' && r.output?.includes(expected))).toBe(true);
    expect(turn.reply).toContain(expected);
    evaluation.facts[label] = { bytes: attachment.sizeBytes, tools: turn.tools.map((c) => c.tool), matched: true };
  }
});
