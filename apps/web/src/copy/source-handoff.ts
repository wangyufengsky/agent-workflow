import type { AssistantSource } from '@aw/shared';
export const SOURCE_COPY = {
  open: '交给助手',
  resume: '继续和助手聊',
  back: (label: string) => '返回' + label,
  missing: '来源已删除或该位置已不可用',
  edit: '编辑节点答复',
  closeEditor: '收起答复草稿',
  submit: '提交给节点',
  answer: '给节点的答复',
  question: '原节点提问',
  reply: '已答复',
  source: '交接来源',
  suggestions: {
    knowledge: ['比较刚才讨论的方案', '把结论整理成任务草案'],
    question: ['按已有要求拟一条节点答复', '解释这里需要决定什么'],
    execution: ['整理复现步骤', '起草修复任务'],
    test: ['整理复现步骤', '起草修复任务'],
    review: ['分析对上线的影响', '整理回归清单'],
    design: ['拆解改造步骤', '列出受影响模块'],
  } satisfies Record<AssistantSource['kind'], string[]>,
} as const;
