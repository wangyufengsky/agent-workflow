import { mkdir, readFile, writeFile } from 'node:fs/promises';
import {
  createSkillOp,
  EXCEL_TEMPLATE_FILE,
  ExcelVisibility,
  getRuntimeOp,
  previewSkillOp,
  reviseTaskArtifactOp,
  startTaskOp,
  TaskStatus,
  updateSettingsOp,
} from '@aw/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EXCEL_COPY } from '../apps/web/src/copy/excel-script.ts';
import { createTestApp, type TestApp } from '../packages/server/test/helpers/app.ts';
import { newWorkbook, skillFile, uploadExcel } from '../packages/server/test/helpers/excel.ts';
import {
  compareRequest,
  javaExcelArchive,
  messageWorkbook,
  wideMessageWorkbook,
} from '../packages/server/test/helpers/excel-skill.ts';
import { TEST_MODEL } from '../packages/server/test/helpers/model.ts';

import { createExcelTask, processWorkbook, reports } from './excel-session.ts';

let t: TestApp;
beforeAll(async () => {
  t = await createTestApp({ realOpencode: true });
  await t.app.start(t.port);
  await t.app.services.runtime.startIfDown();
  expect((await t.call(getRuntimeOp, {})).body.status).toBe('ready');
  await t.call(updateSettingsOp, { 'ai.defaultModel': TEST_MODEL });
  await mkdir(reports, { recursive: true });
}, 90_000);
afterAll(() => t.close());

describe('@live 模型编写 Excel 脚本', () => {
  describe('示例转换动作', () => {
    let skillId: string;
    beforeAll(async () => {
      const archive = await javaExcelArchive();
      const filename = 'message-normalizer.zip';
      await writeFile(new URL(filename, reports), archive);
      const { body: preview } = await t.call(previewSkillOp, { input: { zip: archive.toString('base64'), filename } });
      const [draft] = preview.items;
      if (draft?.name !== 'message-normalizer') throw new Error('Expected the sample Skill in ZIP preview');
      const { body: skill, status } = await t.call(createSkillOp, draft);
      expect(status).toBe(201);
      skillId = skill.id;
    }, 60_000);
    it(
      '真实模型通过 Skill → Python → Java CLI 转换 1,051 条报文，按原行号回填 526 个目标单元格',
      async () => {
        const { book: source, expected, records } = messageWorkbook();
        const attachment = await uploadExcel(t, source, ExcelVisibility.Structure, '报文.xlsx');
        await writeFile(new URL('messages-input.xlsx', reports), attachment.bytes);
        const { book, receipt } = await processWorkbook(t, 'messages', compareRequest, [attachment.id], [skillId]);
        expect(receipt.actions).toMatchObject([
          { skill: 'message-normalizer', version: 1, records, missing: 1, errors: 1, batches: 2 },
        ]);
        expect(receipt.inputs).toMatchObject([{ sheet: '报文', rows: expected.size, hidden: 1 }]);
        expect(receipt.written).toBe(2 * expected.size);
        expect(receipt.issues).toBe(2);
        for (const [i, column] of ['E', 'F'].entries()) {
          const counted = receipt.counts.find((result) => result.column === column);
          expect(counted?.other).toBe(0);
          for (const label of ['一致', '差异', '转换失败', '缺失']) {
            expect(counted?.labels.find((item) => item.label === label)?.count ?? 0).toBe(
              [...expected.values()].filter((pair) => pair[i] === label).length,
            );
          }
        }
        const sheet = book.getWorksheet('报文');
        if (!sheet) throw new Error('Missing source sheet');
        const actual = Array.from(expected.keys(), (row) => [
          sheet.getCell(`E${row}`).value,
          sheet.getCell(`F${row}`).value,
        ]);
        expect(actual).toEqual([...expected.values()]);
        expect(sheet.getRow(3).hidden).toBe(true);
        expect(sheet.getCell('A2').font.bold).toBe(true);
        expect(sheet.getCell('E5').value).toBe('跳过');
        expect(sheet.getCell('F5').value).toBe('保留');
        expect(book.getWorksheet('说明')?.getCell('A1').value).toBe('这是合成测试数据');
        source.getWorksheet('报文')?.eachRow((row) =>
          row.eachCell((cell, col) => {
            expect(sheet.getCell(row.number, col).value).toEqual(cell.value);
          }),
        );
        expect(
          (await readFile(t.app.services.attachments.excelSource(attachment.id).path)).equals(attachment.bytes),
        ).toBe(true);

        // 使用界面实际生成的说明和模板，在新会话中重新绑定小一批、数值变化的输入。
        const saved = await t.call(createSkillOp, {
          source: EXCEL_COPY.templateSource(receipt),
          files: [skillFile(EXCEL_TEMPLATE_FILE, JSON.stringify(receipt.template))],
        });
        expect(saved.status).toBe(201);
        const next = messageWorkbook(17);
        const detail = next.book.getWorksheet('报文');
        if (!detail) throw new Error('Missing source sheet');
        detail.getCell('C2').value = '009|00100|new';
        next.expected.set(2, ['差异', '一致']);
        const replacement = await uploadExcel(t, next.book, ExcelVisibility.Structure, '下一批.xlsx');
        await writeFile(new URL('replay-input.xlsx', reports), replacement.bytes);
        const replay = await processWorkbook(
          t,
          'replay',
          `请严格复用已选的 ${saved.body.name} 模板处理新附件「下一批.xlsx」，同时启用 message-normalizer 做转换。原样复用 A/C→E、B/D→F 的比对和异常继续规则，标签用“一致”“差异”“缺失”“转换失败”，禁止改写脚本，另存为「新批次核对.xlsx」，完成后汇报数量。`,
          [replacement.id],
          [saved.body.id, skillId],
        );
        expect(replay.receipt.scriptHash).toBe(receipt.scriptHash);
        expect(replay.receipt.inputHash).not.toBe(receipt.inputHash);
        expect(replay.receipt.actions).toMatchObject([
          { version: 1, batches: 1, records: next.records, errors: 1, missing: 1 },
        ]);
        const resultSheet = replay.book.getWorksheet('报文');
        expect(
          Array.from(next.expected.keys(), (row) => ['E', 'F'].map((c) => resultSheet?.getCell(c + row).value)),
        ).toEqual([...next.expected.values()]);
      },
      18 * 60_000,
    );

    it(
      '文档任务通过授权动作发布首版，再按批注修订一格，两份 Excel 均可下载',
      async () => {
        const { task, expected, records, settled, versions, approvals, close } = await createExcelTask(t, skillId);
        try {
          const initial = settled();
          await t.call(startTaskOp, { id: task.id });
          expect((await initial).status).toBe(TaskStatus.Review);
          const [first] = await versions();
          if (!first) throw new Error('Missing first Excel artifact');
          expect(first).toMatchObject({
            name: '核对结果.xlsx',
            number: 1,
            excel: { structureOnly: true, written: 22, issues: 2, actions: [{ records }] },
          });
          const revised = settled();
          const revision = await t.call(reviseTaskArtifactOp, {
            id: task.id,
            versionId: first.id,
            notes: [
              {
                anchor: { kind: 'cells', sheet: '报文', range: 'E3' },
                quote: '差异',
                note: '只把当前版本 E3 改为“差异（已复核）”。沿用原文件名，其他单元格保持原样，不要再次调用转换动作。',
              },
            ],
          });
          expect(revision.status).toBe(200);
          expect((await revised).status).toBe(TaskStatus.Review);
          const both = await versions();
          expect(both).toMatchObject([
            { id: first.id },
            { name: first.name, number: 2, excel: { structureOnly: true, written: 1, actions: [] } },
          ]);
          expect([...approvals.values()]).toEqual([true]);
          for (const version of both) {
            const download = await t.request({ method: 'GET', url: `/tasks/${task.id}/artifacts/${version.id}/raw` });
            expect(download.statusCode).toBe(200);
            const bytes = download.rawPayload;
            const book = newWorkbook();
            await book.xlsx.load(Uint8Array.from(bytes).buffer);
            const sheet = book.getWorksheet('报文');
            for (const [row, labels] of expected) {
              expect(sheet?.getCell(`E${row}`).value).toBe(
                row === 3 && version.number === 2 ? '差异（已复核）' : labels[0],
              );
              expect(sheet?.getCell(`F${row}`).value).toBe(labels[1]);
            }
            expect(sheet?.getCell('F5').value).toBe('保留');
            expect(sheet?.getRow(3).hidden).toBe(true);
            await writeFile(new URL(`task-v${version.number}.xlsx`, reports), bytes);
          }
          await writeFile(
            new URL('task.json', reports),
            JSON.stringify(
              {
                model: TEST_MODEL,
                approvals: approvals.size,
                versions: both.map((v) => ({ number: v.number, name: v.name, excel: v.excel })),
              },
              null,
              2,
            ),
          );
        } finally {
          await close();
        }
      },
      18 * 60_000,
    );

    it('宽表使用真正的 AC 和 BD 两列调用同一个 Java CLI，回填 EF 列', async () => {
      const { source, data } = wideMessageWorkbook();
      const attachment = await uploadExcel(t, source, ExcelVisibility.Structure, '宽表.xlsx');
      await writeFile(new URL('wide-input.xlsx', reports), attachment.bytes);
      const { book, receipt } = await processWorkbook(
        t,
        'wide',
        '「报文」工作表第 2 行起，用已选 Skill 的 Java CLI 批量转换 AC 列和 BD 列的报文，按原始行号把结论写 EF 列。AC、BD、EF 各指一个完整的 Excel 列号。包含隐藏行，跳过两边都空的行，保留已有内容。转换后严格按响应码和金额两个字符串比较，全部相同写“一致”，否则写“差异”。单侧为空写“缺失”，错误写“转换失败”，标出异常后继续处理。直接交付宽表核对.xlsx，报告各类数量，不显示原始报文。',
        [attachment.id],
        [skillId],
      );
      expect(receipt.actions).toMatchObject([
        { skill: 'message-normalizer', records: 11, batches: 1, missing: 1, errors: 1 },
      ]);
      expect(receipt).toMatchObject({ written: 6, issues: 2, inputs: [{ rows: 6, hidden: 1 }] });
      const out = book.getWorksheet('报文');
      expect([2, 3, 4, 5, 6, 7, 8].map((row) => out?.getCell(`EF${row}`).value)).toEqual([
        '一致',
        '差异',
        '空行保留',
        '差异',
        '转换失败',
        '缺失',
        '差异',
      ]);
      for (const [address, value] of data) expect(out?.getCell(address).value).toBe(value);
      expect(out?.getRow(3).hidden).toBe(true);
    });
  });

  it('不同文件的订单与客户按文本编号关联并分组汇总，金额含负数，使用模型新写的脚本', async () => {
    const orders = newWorkbook();
    const detail = orders.addWorksheet('订单');
    detail.addRows([
      ['客户号', '金额分', '地区'],
      ['001', 100],
      ['1', 41],
      ['001', -20],
      ['1', 7],
      ['007', 5],
    ]);
    const customers = newWorkbook();
    customers.addWorksheet('客户').addRows([
      ['客户号', '地区'],
      ['001', '北区'],
      ['1', '南区'],
      ['007', '北区'],
    ]);
    const a = await uploadExcel(t, orders, ExcelVisibility.Headers, '订单.xlsx');
    const b = await uploadExcel(t, customers, ExcelVisibility.Headers, '客户.xlsx');
    const { book, receipt } = await processWorkbook(
      t,
      'join',
      '把两份附件按客户号关联。编号是文本，前导零算不同客户。把客户表的地区填入订单表 C 列。在订单副本中新增「汇总」表，A 列地区、B 列各区金额分合计，第一行为表头，每个地区一行。核对客户号唯一性和总金额，不要用公式，直接交付订单汇总.xlsx。',
      [a.id, b.id],
    );
    expect(receipt.actions).toEqual([]);
    const result = book.getWorksheet('订单');
    expect([2, 3, 4, 5, 6].map((r) => result?.getCell(`C${r}`).value)).toEqual([
      '北区',
      '南区',
      '北区',
      '南区',
      '北区',
    ]);
    const totals = book.getWorksheet('汇总');
    expect(totals?.rowCount).toBe(3);
    expect(
      Object.fromEntries([2, 3].map((r) => [String(totals?.getCell(`A${r}`).value), totals?.getCell(`B${r}`).value])),
    ).toEqual({ 北区: 85, 南区: 48 });
  });
});
