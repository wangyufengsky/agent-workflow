import type { WorkbenchTemplateKind } from '../enums/workbench.ts';

export const WORKBENCH_ACTIVITY_MAX_ITEMS = 80;
export const WORKBENCH_EXPORT_MAX_FILES = 500;
export const WORKBENCH_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export const WORKBENCH_TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

export const BUILTIN_DAILY_STANDARD_TEMPLATE_ID = 'builtin-daily-standard';
export const BUILTIN_WEEKLY_TECH_TEMPLATE_ID = 'builtin-weekly-tech';

export type BuiltinWorkbenchTemplate = {
  id: string;
  name: string;
  kind: WorkbenchTemplateKind;
  sections: readonly string[];
  prompt: string;
};

export const BUILTIN_WORKBENCH_TEMPLATES: readonly BuiltinWorkbenchTemplate[] = [
  {
    id: BUILTIN_DAILY_STANDARD_TEMPLATE_ID,
    name: '标准研发日报',
    kind: 'daily',
    sections: ['今日完成', '进行中与进展', '风险与阻塞', '明日计划'],
    prompt: '合并同一需求的多次提交、讨论与任务；每条写清业务结果与关联编号；避免流水账式罗列 commit。',
  },
  {
    id: 'builtin-daily-chat',
    name: '群内极简日报',
    kind: 'daily',
    sections: ['完成', '推进中', '明天'],
    prompt: '语言精简，每条一行，面向团队成员快速同步进度，不贴 commit SHA。',
  },
  {
    id: BUILTIN_WEEKLY_TECH_TEMPLATE_ID,
    name: '技术周报（按项目）',
    kind: 'weekly',
    sections: ['本周核心产出', '关键排查与技术改进', '遗留风险与卡点', '下周计划'],
    prompt: '按项目分组去重，突出上线影响与验证结果；附上可核实的任务与报告编号。',
  },
  {
    id: 'builtin-weekly-exec',
    name: '汇报向周报（成果与指标）',
    kind: 'weekly',
    sections: ['核心业务进展', '交付与质量指标', '需协调 / 决策事项', '下周里程碑'],
    prompt: '先给一句话结论，再给量化数字（任务数、审查拦截、修复问题数），避免代码文件路径。',
  },
];
