import {
  AssistantPage,
  createConversationOp,
  createSkillOp,
  EXCEL_ACTIONS_FILE,
  ExcelVisibility,
  McpToolName,
  PermissionMode,
  ServerEventType,
  sendAssistantMessageOp,
} from '@aw/shared';
import ExcelJS from 'exceljs';
import { script } from '../fakes/fake-opencode.ts';
import type { TestApp } from './app.ts';
import { waitForEvent } from './events.ts';
import { skillFile, uploadExcel } from './excel.ts';

/** 合成的 Node 转换器故意逆序输出，第三方 CLI 接口异常用例可替换末尾脚本。 */
const tool = McpToolName.RunExcelScript;
const name = 'case-decoder';
const source = '---\nname: case-decoder\ndescription: Decode a batch of records\n---\nUse the normalize action.';
const secret = 'secret-value';
const convert = `
const fs=require('node:fs');
const body=fs.readFileSync(process.env.AW_INPUT_FILE,'utf8');
console.error(body);
if(body.includes('excluded-data'))process.exit(2);
const rows=body.trim().split('\\n').map(line=>JSON.parse(line));
const replies=rows.reverse().map(({id,value})=>value==='bad'?{id,status:'error',code:'BAD'}:{id,status:'ok',value:value.toUpperCase()});
`;
const files = (extra = '', requires: string[] = []) => [
  skillFile(
    EXCEL_ACTIONS_FILE,
    JSON.stringify({ name: 'normalize', interpreter: 'node', entry: 'scripts/case.cjs', requires }),
  ),
  skillFile(
    'scripts/case.cjs',
    `${convert + extra}\nfs.writeFileSync(process.env.AW_RESULT_FILE,replies.map(r=>JSON.stringify(r)).join('\\n'));`,
  ),
];
export async function setupExcelAction(t: TestApp) {
  const { body: skill } = await t.call(createSkillOp, { source, files: files() });
  const book = new ExcelJS.Workbook();
  const sheet = book.addWorksheet('数据');
  sheet.addRows([
    ['旧1', '旧2', '新1', '新2', '核对1', '核对2', '备注'],
    [secret, 'x', secret.toUpperCase(), 'X', null, null, 'excluded-data'],
    [],
    ['000', 'x', '009', 'X'],
    ['bad', 'Y', 'abc', null],
  ]);
  sheet.getRow(4).hidden = true;
  const { id: attachment_id } = await uploadExcel(t, book, ExcelVisibility.Structure);
  const columns = ['A', 'B', 'C', 'D'];
  const plan = {
    inputs: { cases: { attachment_id, sheet: '数据', columns: [...columns, 'G'] } },
    output: { mode: 'copy', base: 'cases', file: '核对.xlsx', writeColumns: ['E', 'F'] },
    actions: [
      {
        id: 'decoded',
        skill: name,
        action: 'normalize',
        source: 'cases',
        columns,
        targets: { E: ['A', 'C'], F: ['B', 'D'] },
      },
    ],
    checks: { requiredPerRow: ['E', 'F'], counts: { columns: ['E', 'F'], labels: ['一致', '差异', '缺失'] } },
    onRowError: 'report',
    script: `function main(ctx){
      for(const {row} of ctx.rows("cases"))for(const [a,b,col] of [["A","C","E"],["B","D","F"]]){
        const get=c=>ctx.result("decoded","cases",row,c)
        for(const key of [a,b])if(get(key).status!=="ok"){
          ctx.issue("cases",row,key,"INVALID_INPUT")
          ctx.issue("cases",row,col,"CHECK_FAILED")
        }
        const result=get(a).status!=="ok"||get(b).status!=="ok"||get(a).value===get(b).value?"一致":"差异"
        ctx.set("cases",row,col,result)
      }
    }`,
  };
  const {
    body: { id },
  } = await t.call(createConversationOp, { permissionMode: PermissionMode.Ask });
  const send = () =>
    t.call(sendAssistantMessageOp, {
      id,
      skillIds: [skill.id],
      attachmentIds: [attachment_id],
      text: '核对',
      context: { page: AssistantPage.Home, params: {} },
    });
  const idle = () => waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && !c.busy);
  async function ask(input: Record<string, unknown>) {
    t.fake.enqueue(script().callDeferredTool(tool, input));
    const requested = waitForEvent(
      t.app.events,
      ServerEventType.AssistantUpdated,
      (c) => c.id === id && c.pendingPermissions.length === 1,
    );
    await send();
    const [permission] = (await requested).pendingPermissions;
    if (!permission) throw new Error('Expected Skill approval');
    return permission;
  }
  return { id, plan, send, skill, ask, idle, attachment_id, name, source, secret, files };
}
