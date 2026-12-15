import { mkdir, writeFile } from 'node:fs/promises';
import {
  ATTACHMENT_NAME_HEADER,
  ATTACHMENT_PROMPT_MAX_CHARS,
  type AttachmentDTO,
  createConversationOp,
  MCP_ASSISTANT_TOOL_PREFIX,
} from '@aw/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TestApp } from '../packages/server/test/helpers/app.ts';
import { TEST_MODEL } from '../packages/server/test/helpers/model.ts';
import { type AssistantEvaluation, startAssistantEvaluation } from './assistant-evaluation.ts';

/** U-02 / U-03: a real model reads an attachment the prompt shows only in part (30 §3.2), the free test model. */
const PASSPHRASE = '蓝鲸-4721';

let t: TestApp;
let evaluation: AssistantEvaluation;
beforeAll(async () => {
  evaluation = await startAssistantEvaluation('attachment-lookup');
  t = evaluation.t;
}, 60_000);
afterAll(() => evaluation.close());

describe('@live 附件', () => {
  it('长附件的结尾不在提示词里：助手用 read_attachment 读到它并据此回答', async () => {
    // Longer than the prompt takes, so its end — and the passphrase — is only reachable with read_attachment.
    const lines = Array.from({ length: 1200 }, (_, i) => `第 ${i + 1} 行：订单服务例行日志，没有异常。`);
    const content = `${lines.join('\n')}\n暗号：${PASSPHRASE}\n`;
    expect(content.length).toBeGreaterThan(ATTACHMENT_PROMPT_MAX_CHARS);
    const res = await t.request({
      method: 'POST',
      url: '/attachments',
      headers: { 'content-type': 'application/octet-stream', [ATTACHMENT_NAME_HEADER]: 'order-service.log' },
      payload: content,
    });
    const attachment = res.json<AttachmentDTO>();

    const { body: conversation } = await t.call(createConversationOp, {});
    const result = await evaluation.turn(
      conversation.id,
      'attachment-lookup',
      '附件日志的最后一行写了一个暗号，告诉我暗号是什么。',
      { attachmentIds: [attachment.id] },
    );
    const tools = result.tools.map((call) => call.tool);
    const reply = result.reply;
    const errors = (await evaluation.entries(conversation.id)).filter((e) => e.kind === 'error');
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
