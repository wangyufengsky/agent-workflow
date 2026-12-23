import type { ExcelProgress, ExcelReceipt, ExcelSummary } from '@aw/shared';

const number = (n: number) => n.toLocaleString('zh-CN');
export const EXCEL_COPY = {
  details: '查看运行记录和脚本',
  script: '本次脚本',
  local: '原始行未随工具结果发送给模型',
  privatePreview: '本机结果预览，模型只收到处理统计和异常位置。',
  scope: '读取范围',
  counts: (result: ExcelSummary['counts'][number]) =>
    [
      `${result.column} 列`,
      ...result.labels.map(({ label, count }) => `${label} ${number(count)}`),
      ...(result.other ? [`其他 ${number(result.other)}`] : []),
    ].join(' · '),
  rangeNotice: '当前规则包含指定的结束行或固定行数。换表时仍会沿用，请在保存前核对。',

  changes: '写入范围',
  checks: '核验条件',
  readback: '已回读核验',
  skill: '保存为 Skill',
  skillTitle: '把 Excel 脚本保存为 Skill',
  inputs: (s: ExcelSummary) => `读取 ${number(s.inputs.reduce((n, a) => n + a.rows, 0))} 行`,
  writes: (n: number) => `写入 ${number(n)} 个单元格`,
  duration: (n: number) => (n < 1000 ? `${number(n)} 毫秒` : `${(n / 1000).toFixed(1)} 秒`),
  issues: (n: number) => (n > 0 ? `${number(n)} 处异常` : '无异常'),
  errorList: (shown: number, n: number) => (n > shown ? `前 ${number(shown)} 处异常` : '异常位置'),
  action: (a: ExcelSummary['actions'][number]) =>
    a.skill +
    ' v' +
    a.version +
    ' · ' +
    number(a.records) +
    ' 条' +
    ' · ' +
    number(a.batches) +
    ' 批' +
    (a.missing ? ` · 缺失 ${number(a.missing)} 条` : '') +
    (a.errors ? ` · 转换失败 ${number(a.errors)} 条` : ''),
  input: (a: ExcelSummary['inputs'][number]) =>
    a.sheet +
    ' · ' +
    number(a.rows) +
    ' 行' +
    (a.hidden ? `（隐藏 ${number(a.hidden)} 行）` : '') +
    (a.occupied ? ` · 目标列已有 ${number(a.occupied)} 个非空单元格` : ''),
  added: (name: string, rows: number) => `${name} · 新增 ${number(rows)} 行`,
  preview: '试算完成，尚未发布',
  before: '原值',
  after: '试算结果',
  cell: '位置',
  issue: (code: string) => ({ MISSING: '缺失', CONVERSION_ERROR: '转换失败', ROW_ERROR: '行异常' })[code] ?? code,
  causes: (row: number, columns: string[]) => `（来源 ${columns.map((c) => c + row).join('、')}）`,
  prepared: '范围和依赖已检查，尚未调用外部程序',
  progress: ({ phase, processed, total, rows, skill }: ExcelProgress) => {
    switch (phase) {
      case 'reading':
        return '正在核对 Excel 输入范围';
      case 'action':
        return `已读 ${number(rows)} 行 · ${skill} · 已返回 ${number(processed)} / ${number(total)} 条`;
      case 'checking':
        return `已读 ${number(rows)} 行，正在计算并回读核验`;
      case 'publishing':
        return `正在保存副本 · ${number(processed)} 个单元格`;
    }
  },
  review:
    '保存前请检查脚本中的常量和工作表名。原文件、业务样本、文件路径和本次授权不会随模板打包。复用时要重新选择文件和依赖的 Skill，替换已有值需要再次明确说明。',
  revision: (hash: string) => `脚本版本 ${hash.slice(0, 12)}`,
  digest: (hash: string) => `输入摘要 ${hash.slice(0, 12)}`,
  templateSource: (excel: ExcelReceipt) => {
    const aliases = Object.entries(excel.template.inputs).map(
      ([alias, spec]) => `${alias}（${spec.sheet} · ${spec.columns.join('、')}）`,
    );
    const dependencies = excel.actions.map((a) => `${a.skill} v${a.version}`);
    return [
      '---',
      `name: excel-${excel.scriptHash.slice(0, 10)}`,
      'description: 用保存的 Excel 脚本处理同结构的新工作簿',
      '---',
      '',
      '使用 run_excel_script 的 template 模式。skill 取本 Skill 名称，file 为新的 .xlsx 文件名。bindings 为每个别名绑定新的 attachment_id 或当前 file。',
      `输入别名为 ${aliases.join('，')}。`,
      ...(Object.keys(excel.template.parameterTypes).length
        ? [`重新指定 template.params，名称和类型为 ${JSON.stringify(excel.template.parameterTypes)}。`]
        : []),
      ...(dependencies.length ? [`需同时启用 ${dependencies.join('、')}，执行前核对依赖版本。`] : []),
      '先试算，确认工作表、表头和写入范围。仅在本次明确要求替换已有值时指定 template.overwrite 为 true。没有冲突且用户已要求执行时，用 mode=run 和 plan_id 完成处理。应用已自动回读核验，按回执报告数量、异常和功能损失。禁止通过终端、额外脚本和其他读表工具探查受限数据。',
    ].join('\n');
  },
};
