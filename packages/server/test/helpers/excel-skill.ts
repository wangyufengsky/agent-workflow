import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { EXCEL_ACTIONS_FILE } from '@aw/shared';
import JSZip from 'jszip';
import { newWorkbook, skillFile } from './excel.ts';

const run = promisify(execFile);

/** 只提交源代码。在真实模型用例的临时目录中编译和打包示例 CLI，重新导入完整 Skill。 */
export async function javaExcelSkill() {
  const dir = await mkdtemp(join(tmpdir(), 'aw-message-java-'));
  const fixture = fileURLToPath(new URL('../fixtures/excel-message-skill/', import.meta.url));
  try {
    const classes = join(dir, 'classes');
    const jar = join(dir, 'convert.jar');
    await mkdir(classes);
    await run('javac', [
      '--release',
      '17',
      '-encoding',
      'UTF-8',
      '-d',
      classes,
      join(fixture, 'MessageConverter.java'),
    ]);
    await run('jar', ['--create', '--file', jar, '--main-class', 'MessageConverter', '-C', classes, '.']);
    const resource = async (path: string) => skillFile(path, await readFile(join(fixture, path)));
    return {
      source: await readFile(join(fixture, 'SKILL.md'), 'utf8'),
      files: [
        await resource(EXCEL_ACTIONS_FILE),
        await resource('scripts/convert.py'),
        skillFile('lib/convert.jar', await readFile(jar)),
      ],
    };
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
}

export async function javaExcelArchive() {
  const { source, files } = await javaExcelSkill();
  const archive = new JSZip();
  archive.file('SKILL.md', source);
  for (const file of files) archive.file(file.path, file.data, { base64: true });
  return archive.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

export const syntheticMarker = 'testonly-94287';
export const compareRequest =
  '请用选中的转换 Skill 批量处理附件的「报文」工作表，从第 2 行开始，包含隐藏行，跳过四个输入都为空的行。先经 Java CLI 标准化，再分别比较 A 和 C、B 和 D，将两个结果分别填在原行 E、F 列。响应码和金额都相同写“一致”，否则写“差异”。一侧空白写“缺失”，格式错误写“转换失败”，这些异常请标出并继续处理其他行。保留表内其余内容，另存为“核对结果.xlsx”。请直接完成并汇报处理行数、两个结果列各类标记的数量，不要展示原报文。';

export function messageWorkbook(count = 263) {
  const book = newWorkbook();
  const sheet = book.addWorksheet('报文');
  sheet.addRow(['旧请求', '旧应答', '新请求', '新应答', '请求核对', '应答核对', '备注']);
  const expected = new Map<number, [string, string]>();
  let records = 0;
  for (let i = 0; i < count; i++) {
    if (i === 3) sheet.addRow([null, null, null, null, '跳过', '保留']);
    const amount = 100 + i;
    const codeDiff = i % 5 === 1;
    const moneyDiff = i % 4 === 2;
    const invalid = i === 6;
    const missing = i === 8;
    const row = sheet.addRow([
      invalid ? 'invalid' : `000|00${amount}|${syntheticMarker}`,
      `009|${amount}|old`,
      `${codeDiff ? '009' : 'OK'}|${amount}|new`,
      missing ? null : `009|000${moneyDiff ? amount + 1 : amount}|new`,
      null,
      null,
      `case-${i}`,
    ]);
    records += missing ? 3 : 4;
    row.hidden = i === 1;
    expected.set(row.number, [
      invalid ? '转换失败' : codeDiff ? '差异' : '一致',
      missing ? '缺失' : moneyDiff ? '差异' : '一致',
    ]);
  }
  sheet.getCell('A2').font = { bold: true };
  sheet.views = [{ state: 'frozen', ySplit: 1 }];
  sheet.columns.forEach((column, i) => {
    column.width = i < 4 ? 30 : 16;
  });
  book.addWorksheet('说明').getCell('A1').value = '这是合成测试数据';
  return { book, expected, records };
}

/** 两个超出安全整数范围的金额仅相差一分。如错误转成 Number 会造成误判。 */
export function wideMessageWorkbook() {
  const source = newWorkbook();
  const sheet = source.addWorksheet('报文');
  const data = [
    ['AC1', '旧报文'],
    ['BD1', '新报文'],
    ['EF1', '结论'],
    ['AC2', `OK|0012|${syntheticMarker}`],
    ['BD2', '000|12|new'],
    ['AC3', '009|42|old'],
    ['BD3', '000|42|new'],
    ['EF4', '空行保留'],
    ['AC5', '000|9|old'],
    ['BD5', '000|10|new'],
    ['AC6', 'bad'],
    ['BD6', '000|8|new'],
    ['AC7', '000|9|old'],
    ['AC8', '009|9007199254740993|old'],
    ['BD8', '009|9007199254740992|new'],
    ['A2', '保留'],
    ['E2', '已填'],
    ['F2', '未更改'],
  ] as const;
  for (const [address, value] of data) sheet.getCell(address).value = value;
  sheet.getRow(3).hidden = true;

  return { source, data };
}
