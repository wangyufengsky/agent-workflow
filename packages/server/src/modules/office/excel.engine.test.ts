import { ErrorCode, EXCEL_SCRIPT } from '@aw/shared';
import { expect, it } from 'vitest';
import { systemClock } from '../../core/clock.ts';
import { runExcelEngine } from './excel.engine.ts';

const raw = 'sensitive worksheet content"; throw new Error("untrusted")//';
const data = { inputs: { source: [{ row: 3, hidden: false, cells: { A: raw } }] }, results: {}, params: { factor: 2 } };

it('变量只来自 JS 客户机、内存数据和声明参数，单元格内容不能改变脚本', async () => {
  const result = await runExcelEngine(
    `function main(ctx){
    const {row,cells}=ctx.rows("source")[0]
    const capabilities=[typeof process,typeof require,typeof fetch,typeof console,typeof module,typeof global,typeof Worker,typeof WebSocket,typeof setTimeout,typeof WebAssembly]
    if(!capabilities.every(x=>x==="undefined"))throw Error("unexpected host binding")
    ctx.set("source",row,"C",cells.A+ctx.params.factor)
  }`,
    systemClock,
    data,
  );
  expect(result.changes).toEqual([{ source: 'source', row: 3, column: 'C', value: `${raw}2` }]);
  expect(data.inputs.source[0]?.cells.A).toBe(raw);
});

it('脚本超时后可正常运行新任务，全局状态不跨工作簿', async () => {
  let time = 0;
  const clock = { ...systemClock, now: () => time++ * EXCEL_SCRIPT.timeoutMs };
  await expect(
    runExcelEngine('function main(){globalThis.previous=1;while(true){}}', clock, data),
  ).rejects.toMatchObject({ code: ErrorCode.ValidationFailed });
  const next = await runExcelEngine(
    'function main(ctx){ctx.set("source",3,"C",typeof globalThis.previous)}',
    systemClock,
    data,
  );
  expect(next.changes).toMatchObject([{ value: 'undefined' }]);
});

it.each([
  'function main(ctx){throw Error(ctx.rows("source")[0].cells.A)}',
  'function main(ctx){ctx.set("source",3,"C",NaN)}',
  'function main(ctx){ctx.append("unknown",[1])}',
  'async function main(ctx){ctx.set("source",3,"C","unexpected")}',
  'function main(ctx){ctx.result("unknown","source",3,"A")}',
  'import fs from "node:fs";function main(){}',
  'function main(){return require("node:fs")}',
  'function failed(){}',
])('拒绝无效代码和未声明接口，异常不包含业务数据 %#', async (body) => {
  await expect(runExcelEngine(body, systemClock, data)).rejects.toMatchObject({
    code: ErrorCode.ValidationFailed,
    message: expect.not.stringContaining(raw),
  });
});
