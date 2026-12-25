import { SkillName } from '@aw/builtin';
import {
  appendWorkbenchJournalOp,
  deleteWorkbenchNoteOp,
  deleteWorkbenchTemplateOp,
  deleteWorkbenchTodoOp,
  finalizeWorkbenchReportOp,
  getWorkbenchActivityOp,
  getWorkbenchDayOp,
  getWorkbenchReportOp,
  listWorkbenchNotesOp,
  listWorkbenchReportsOp,
  listWorkbenchTemplatesOp,
  listWorkbenchTodosOp,
  saveWorkbenchNoteOp,
  saveWorkbenchReportDraftOp,
  searchWorkbenchOp,
  upsertWorkbenchTemplateOp,
  upsertWorkbenchTodoOp,
} from '@aw/shared';
import type { GuideDefinition } from './assistant.tool-guides.types.ts';

export const WORKBENCH_GUIDES: readonly GuideDefinition[] = [
  {
    name: 'workbench-daily',
    description: 'Read or search personal workbench daily journals, todos, and past work records',
    aliases:
      '个人工作台 工作台 今日工作 工作志 日志 待办 查记录 查以前 搜索笔记 历史记录 排查记录 排查笔记 personal workbench today journal todo search',
    tools: [
      getWorkbenchDayOp,
      appendWorkbenchJournalOp,
      listWorkbenchTodosOp,
      upsertWorkbenchTodoOp,
      deleteWorkbenchTodoOp,
      searchWorkbenchOp,
    ],
    skill: [SkillName.Workbench, '个人工作台（aw-workbench）'],
  },
  {
    name: 'workbench-notes',
    description: 'List, save, append, or delete personal workbench topic notes',
    aliases: '主题笔记 随手记 记笔记 会议纪要 记一条笔记 备忘 personal notes meeting minutes',
    tools: [listWorkbenchNotesOp, saveWorkbenchNoteOp, deleteWorkbenchNoteOp],
    tips: [
      [
        saveWorkbenchNoteOp,
        'Only for an explicit request to save a note. Keep temporary references in the conversation. Omit id to create, or use append: true with only the new text.',
      ],
    ],
    skill: [SkillName.Workbench, '个人工作台（aw-workbench）'],
  },
  {
    name: 'workbench-reports',
    description:
      'Aggregate cross-project work activity, draft or finalize daily/weekly reports, and manage report templates',
    aliases:
      '日报 周报 整理 今天的日报 整理日报 写日报 整理周报 写周报 工作总结 阶段复盘 报告模板 自定义模板 每日汇总 每周汇总 daily report weekly report activity template',
    tools: [
      getWorkbenchActivityOp,
      listWorkbenchReportsOp,
      getWorkbenchReportOp,
      saveWorkbenchReportDraftOp,
      finalizeWorkbenchReportOp,
      listWorkbenchTemplatesOp,
      upsertWorkbenchTemplateOp,
      deleteWorkbenchTemplateOp,
    ],
    skill: [SkillName.Workbench, '个人工作台（aw-workbench）', '执行规则'],
  },
];
