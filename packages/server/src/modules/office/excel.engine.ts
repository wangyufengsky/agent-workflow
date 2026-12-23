import { EXCEL_SCRIPT, type ExcelAction, OFFICE_WRITE_CELLS_MAX } from '@aw/shared';
import variant from '@jitl/quickjs-singlefile-cjs-release-sync';
import {
  newQuickJSWASMModuleFromVariant,
  type QuickJSContext,
  type QuickJSHandle,
  Scope,
} from 'quickjs-emscripten-core';
import { z } from 'zod';
import type { Clock } from '../../core/clock.ts';
import { type ExcelData, type ExcelResults, excelInvalid } from './excel.types.ts';

/**
 * 只把字符串和客户机自己的函数传入 WASM。即使脚本改写这里的校验，返回的变更仍须经宿主独立核验。
 * 原始数据用 newString 传递，不能拼进 JS 源码。没有模块加载器、宿主函数或 Node 对象。
 */
const DRIVER = `(function(raw, main) {
  'use strict'
  const { inputs, results, limit, params, preflight } = JSON.parse(raw)
  const stop = {}
  let reached = false
  for (const rows of Object.values(inputs)) {
    for(const item of rows) { Object.freeze(item.cells); Object.freeze(item) }
  }
  const changes = [], issues = [], sheets = new Map()
  let written = 0
  const fail = () => { throw Error('invalid excel operation') }
  const add = n => { written += n; if (written > limit) fail() }
  const cell = value => {
    if (value === undefined || typeof value === 'number' && !Number.isFinite(value)) fail()
    return value
  }
  const ctx = Object.freeze({
    params:Object.freeze(params),
    rows(alias) {
      if (!Object.hasOwn(inputs,alias)) fail()
      return inputs[alias].slice()
    },
    set(source,row,column,value) {
      add(1)
      changes.push({source,row,column,value:cell(value)})
    },
    addSheet(name,headers) {
      if (sheets.has(name) || !Array.isArray(headers) || !headers.length) fail()
      add(headers.length)
      sheets.set(name, {name,headers,rows:[]})
    },
    append(name,values) {
      if (!sheets.has(name) || !Array.isArray(values) || !values.length) fail()
      add(values.length)
      sheets.get(name).rows.push(values.map(cell))
    },
    issue(source,row,column,code) {
      if (issues.length >= limit) fail()
      issues.push({source,row,column,code})
    },
    result(action,source,row,column) {
      if(preflight){
        if(reached)throw stop
        const spec=preflight.find(a=>a.id===action&&a.source===source)
        if(!spec || !inputs[source].some(item=>item.row===row))fail()
        if(spec.unit==='cell' ? !spec.columns.includes(column) : column!=null)fail()
        reached=true
        throw stop
      }
      const key = source + ':' + row + ':' + (column ?? '')
      if (!Object.hasOwn(results,action) || !Object.hasOwn(results[action],key)) fail()
      return results[action][key]
    }
  })
  try {
    const returned = main(ctx)
    if (returned && typeof returned.then === 'function') fail()
  } catch(e) {
    if(e!==stop)throw e
  }
  if (preflight) {
    if(!reached)fail()
    return JSON.stringify({changes:[],issues:[],sheets:[]})
  }
  return JSON.stringify({changes,issues,sheets:[...sheets.values()]})
})`;

const rawResult = z.strictObject({
  changes: z.array(z.unknown()).max(OFFICE_WRITE_CELLS_MAX),
  issues: z.array(z.unknown()).max(OFFICE_WRITE_CELLS_MAX),
  sheets: z.array(z.unknown()).max(50),
});
export type ExcelRawResult = z.infer<typeof rawResult>;

function checkedHandle(result: ReturnType<QuickJSContext['evalCode']>, failure: string): QuickJSHandle {
  if (result.error) {
    // 异常对象由不受信任的脚本控制，可能包含原始单元格、访问器或递归对象。
    result.error.dispose();
    throw excelInvalid(failure);
  }
  return result.value;
}

function parseResult(text: string): ExcelRawResult {
  if (Buffer.byteLength(text) > EXCEL_SCRIPT.outputBytes)
    throw excelInvalid('Excel script output exceeds the byte limit');
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw excelInvalid('The Excel script returned invalid JSON');
  }
  const parsed = rawResult.safeParse(raw);
  if (!parsed.success) throw excelInvalid('Invalid changes, issue list or sheet count');
  return parsed.data;
}

/** 在一次性 Office worker 中运行。宿主另有整项工作的硬超时和中止信号。 */
type EngineInput = {
  inputs: ExcelData;
  results: ExcelResults;
  params: Record<string, string | number | boolean>;
  /** 动作预检仅运行到首次访问结果，不能伪造转换结果驱动后续分支。 */
  preflight?: ExcelAction[];
};
export async function runExcelEngine(script: string, clock: Clock, data: EngineInput): Promise<ExcelRawResult> {
  const qjs = await newQuickJSWASMModuleFromVariant(variant);
  return Scope.withScope((scope) => {
    const vm = scope.manage(qjs.newContext());
    const deadline = clock.now() + EXCEL_SCRIPT.timeoutMs;
    vm.runtime.setMemoryLimit(EXCEL_SCRIPT.memoryBytes);
    vm.runtime.setMaxStackSize(EXCEL_SCRIPT.stackBytes);
    vm.runtime.setInterruptHandler(() => clock.now() >= deadline);
    const entry = scope.manage(
      checkedHandle(
        vm.evalCode(`(() => { 'use strict';\n${script}\n;return main; })()`, 'excel.js', { type: 'global' }),
        'Invalid JavaScript. Define a synchronous function main(ctx).',
      ),
    );
    if (vm.typeof(entry) !== 'function') throw excelInvalid('Expected function main(ctx)');
    const driver = scope.manage(
      checkedHandle(vm.evalCode(DRIVER, 'driver.js', { type: 'global' }), 'Cannot initialize Excel script'),
    );
    const args = scope.manage(vm.newString(JSON.stringify({ ...data, limit: OFFICE_WRITE_CELLS_MAX })));
    const result = scope.manage(
      checkedHandle(
        vm.callFunction(driver, vm.undefined, args, entry),
        data.preflight
          ? 'Script failed before the first ctx.result or did not request a declared action. Check variable scope, pass row to helper functions, and verify the action id, source and column. No external action ran.'
          : 'Excel calculation failed. Check aliases, cell types, synchronous ctx calls, assertions and time or memory limits.',
      ),
    );
    if (vm.typeof(result) !== 'string') throw excelInvalid('Expected serialized workbook changes');
    return parseResult(vm.getString(result));
  });
}
