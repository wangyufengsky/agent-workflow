import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  ASSISTANT_DIR,
  ASSISTANT_FILES_DIR,
  ATTACHMENT_NAME_HEADER,
  type AttachmentDTO,
  createXlsxInputSchema,
  getConversationOp,
  MCP_ASSISTANT_TOOL_PREFIX,
} from '@aw/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readDocx } from '../packages/server/src/modules/office/office.docx.ts';
import { writeXlsx } from '../packages/server/src/modules/office/office.write.ts';
import { TEST_MODEL } from '../packages/server/test/helpers/model.ts';
import { type AssistantEvaluation, startAssistantEvaluation } from './assistant-evaluation.ts';
import { completedOperations } from './assistant-tool-evidence.ts';
import { unexpectedWrites } from './unified-usage.ts';

/** OF-07 (39 §14): a real model totals an Excel attachment with the sheet tools and writes a Word report. */
const TURN_TIMEOUT_MS = 8 * 60_000;
const REGIONS = ['华东', '华北', '华南'] as const;
const ROWS = 300;

let evaluation: AssistantEvaluation;

beforeAll(async () => {
  evaluation = await startAssistantEvaluation('office');
}, 60_000);
afterAll(() => evaluation.close());

/**
 * More rows than the prompt's overview shows (its first 10 and last 2), so the totals can only come from the sheet
 * tools. Whole amounts, so the report's numbers are compared without rounding.
 */
async function salesWorkbook(): Promise<{ bytes: Buffer; totals: Record<string, number> }> {
  const totals: Record<string, number> = Object.fromEntries(REGIONS.map((r) => [r, 0]));
  const rows = Array.from({ length: ROWS }, (_, i) => {
    const region = REGIONS[(i * 7) % REGIONS.length] as string;
    const amount = 100 + ((i * 37) % 900);
    totals[region] = (totals[region] ?? 0) + amount;
    return [{ date: `2026-09-${String((i % 30) + 1).padStart(2, '0')}` }, region, `P${i % 5}`, amount];
  });
  const { sheets } = createXlsxInputSchema.parse({
    file: '九月销售.xlsx',
    sheets: [
      {
        name: '明细',
        columns: [
          { header: '日期', type: 'date' },
          { header: '区域' },
          { header: '产品' },
          { header: '金额', type: 'number' },
        ],
        rows,
      },
    ],
  });
  return { bytes: await writeXlsx(sheets, async () => undefined), totals };
}

/** The first number after each mention of `region`, before any other figure: 「华东 | 54,550」, 「华东金额最高（54550 元）」. */
function amountsAfter(text: string, region: string): number[] {
  const plain = text.replace(/(\d),(?=\d{3})/g, '$1');
  return [...plain.matchAll(new RegExp(`${region}[^\\d\\n]{0,20}?(\\d+(?:\\.\\d+)?)`, 'g'))].map((m) => Number(m[1]));
}

describe('@live Word 与 Excel', () => {
  it('助手用表格工具按区域汇总 Excel 附件，并把结果写成 Word 报告', async () => {
    const { t } = evaluation;
    const { bytes, totals } = await salesWorkbook();
    const res = await t.request({
      method: 'POST',
      url: '/attachments',
      headers: {
        'content-type': 'application/octet-stream',
        [ATTACHMENT_NAME_HEADER]: encodeURIComponent('九月销售.xlsx'),
      },
      payload: bytes,
    });
    expect(res.statusCode).toBe(201);
    const attachment = res.json<AttachmentDTO>();

    const id = await evaluation.conversation('九月销售汇总');
    const turn = await evaluation.turn(
      id,
      'report',
      '按区域汇总附件里的金额，然后写一份 Word 报告，文件名用「九月销售报告.docx」，报告里列出每个区域的合计金额。',
      { attachmentIds: [attachment.id], expectNoNativeApproval: true, timeoutMs: TURN_TIMEOUT_MS },
    );
    const { body: outcome } = await t.call(getConversationOp, { id });
    const entries = await evaluation.entries(id);
    const tools = entries.flatMap((e) => (e.kind === 'tool_call' ? [e.data.tool] : []));
    const files = entries.flatMap((e) => (e.kind === 'attachment' ? [e.data.path] : []));
    const errors = entries.filter((e) => e.kind === 'error');
    const report = '九月销售报告.docx';
    const doc = files.includes(report)
      ? await readFile(join(t.dataDir, ASSISTANT_DIR, ASSISTANT_FILES_DIR, id, report))
      : undefined;
    const text = doc === undefined ? '' : (await readDocx(doc)).text;
    await mkdir(new URL('reports', import.meta.url), { recursive: true });
    await writeFile(
      new URL(`reports/office-${new Date().toISOString().replaceAll(':', '-')}.json`, import.meta.url),
      JSON.stringify(
        {
          model: TEST_MODEL,
          tools,
          files,
          totals,
          report: text,
          errors,
          permissions: outcome.pendingPermissions.map((item) => item.permission),
        },
        null,
        2,
      ),
    );

    expect(outcome.pendingPermissions).toHaveLength(0);
    expect(outcome.pendingConfirmationIds).toHaveLength(0);
    expect(
      unexpectedWrites('create_docx', [{ role: 'main', calls: turn.attempts.map(({ name }) => ({ tool: name })) }]),
    ).toEqual([]);
    const [created] = completedOperations(turn.entries, 'create_docx');
    if (!created) throw new Error('Missing Word creation receipt');
    expect(created.input.file).toBe(report);
    expect(created.output).toMatchObject({ file: report, size: doc?.length, lost: [] });
    expect(
      completedOperations(turn.entries, 'read_sheet', 'query_sheet').some(
        (read) =>
          read.received < created.sent &&
          read.input.attachment_id === attachment.id &&
          read.output.attachment_id === attachment.id &&
          read.output.sheet === '明细',
      ),
    ).toBe(true);
    expect(errors).toEqual([]);
    expect(tools.some((tool) => /(query|read)_sheet$/.test(tool))).toBe(true);
    expect(tools.filter((tool) => tool === `${MCP_ASSISTANT_TOOL_PREFIX}create_docx`)).toHaveLength(1);
    expect(files).toEqual([report]);
    // Each region with its own total: the first amount after the region's name (digits grouped or not), somewhere.
    for (const [region, total] of Object.entries(totals)) expect(amountsAfter(text, region)).toContain(total);
  });
});
