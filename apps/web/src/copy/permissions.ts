import { PermissionMode } from '@aw/shared';
export const PERMISSIONS_COPY = {
  conversation: '对话权限',
  task: '任务权限',
  question: '如何批准操作？',
  limited: {
    hint: '此角色只读。更改审批档位不会开放写入、执行命令或可写委派。',
    [PermissionMode.Ask]: '需要批准的只读操作交给你。',
    [PermissionMode.Assisted]: '审批员核对允许的只读操作，拿不准时询问你。',
    [PermissionMode.Full]: '只自动批准此角色范围内的新请求。',
  },
  review: {
    label: '审查权限',
    hint: '仅对本次审查的新请求生效。已有审批卡仍需处理。',
    [PermissionMode.Ask]: '需要额外权限时，由你逐次确认。',
    [PermissionMode.Assisted]: '审批员核对变更范围内的只读命令，拿不准时询问你。',
  },
  design: {
    label: '设计权限',
    hint: '适用于本设计之后的权限请求和章节。已出现的审批卡仍需处理。',
    [PermissionMode.Ask]: '需要额外权限时，由你逐次确认。',
    [PermissionMode.Assisted]: '审批员核对扫描范围内的只读命令，拿不准时询问你。',
  },
  knowledge: {
    label: '问答权限',
    [PermissionMode.Ask]: '超出只读命令白名单的操作由你审批。',
    [PermissionMode.Assisted]: '审批员核对操作，符合只读规则时放行，拿不准时询问你。',
  },
  [PermissionMode.Ask]: { name: '始终询问', description: '沿用当前权限规则，需要批准的操作交给你。' },
  [PermissionMode.Assisted]: {
    name: '帮我批准',
    description: '审批员核对本次操作，低风险且符合要求时放行，有风险或拿不准时询问你。',
  },
  [PermissionMode.Full]: {
    name: '完全访问',
    description: '自动批准当前范围内所有新的权限请求，包括 Bash、Python 和高风险操作。命令可修改文件和 Git 记录。',
  },
} as const;
