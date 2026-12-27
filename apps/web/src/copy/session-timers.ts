import { SessionScheduleKind as Kind, type SessionScheduleDTO, SessionScheduleStatus as Status } from '@aw/shared';
import { formatDateTimeSeconds } from './common.ts';

export const TIMER_STATUS: Record<Status, string> = {
  [Status.Active]: '启用中',
  [Status.Paused]: '已暂停',
  [Status.Completed]: '已完成',
};

export const TIMER_KIND: Record<Kind, string> = {
  [Kind.Once]: '仅一次',
  [Kind.Interval]: '固定间隔',
  [Kind.Cron]: 'Cron',
};

export const TIMER_SPEC: Record<Kind, string> = {
  [Kind.Once]: '执行时间（本机时间）',
  [Kind.Interval]: '间隔分钟数',
  [Kind.Cron]: '五段 Cron 表达式（本机时间）',
};

export function sessionFrequency({ kind, spec }: SessionScheduleDTO) {
  switch (kind) {
    case Kind.Once:
      return `仅一次 · ${formatDateTimeSeconds(/^\d+$/.test(spec) ? Number(spec) : Date.parse(spec))}`;
    case Kind.Interval:
      return `每 ${spec} 分钟`;
    case Kind.Cron:
      return `Cron · ${spec}`;
  }
}

export const TIMER_COPY = {
  title: '定时任务',
  global: '会话定时',
  empty: '还没有会话定时任务。',
  cancel: '取消等待',
  wake: (at: number) => `预计 ${formatDateTimeSeconds(at)} 唤醒`,
  next: (at: number) => `下次 ${formatDateTimeSeconds(at)}`,
  runs: ({ runCount, maxRuns }: SessionScheduleDTO) =>
    maxRuns === null ? `已执行 ${runCount} 次` : `已执行 ${runCount} / ${maxRuns} 次`,
  open: (name: string) => `打开会话 · ${name}`,
  name: '任务标题',
  prompt: '执行指令',
  kind: '执行频率',
  maxRuns: '执行次数上限',
  unlimited: '不限次数',
  cron: '例如 0 9 * * 1-5',
  edit: '编辑',
  pause: '暂停',
  resume: '恢复',
  remove: '删除',
  confirm: (name: string) => `删除定时任务「${name}」？`,
} as const;

export const CONDITION_COPY = {
  title: '条件接续',
  queued: '条件已满足，等待发送',
  status: { pending: '等待中', paused: '已暂停', woken: '已唤醒', expired: '已到期', cancelled: '已取消' },
  reasons: {
    user: '已手动暂停。恢复时会重新核对条件。',
    archived: '原讨论已归档。恢复讨论后可继续等待。',
    unavailable: '找不到指定的原件或位置。请核对后重新指定。',
    denied: '当前会话无权访问指定工作。请检查项目和角色。',
    failed: '任务或回归用例失败，请查看原件。',
    cancelled: '指定任务已取消。',
    delivery: '交付结果与要求不符，请查看交付记录。',
    scope: '本次报告未覆盖指定用例或版本。',
    blocked: '指定用例执行受阻，请查看回归报告。',
    not_run: '指定用例尚未全部执行，请查看回归报告。',
  },
  mode: {
    delivered: '任务交付',
    merged: '合并代码',
    pull_request: '创建 PR',
    report_only: '仅交付报告',
    merge: '合并提交',
    squash: '压缩合并',
    rebase: '变基合并',
  },
  passed: '已满足',
  waiting: '未满足',
  scope: (n?: number) => (n ? `指定 ${n} 个用例通过` : '回归全部通过'),
  run: (id: string, version?: number) => [id.slice(0, 8), version && `v${version}`].filter(Boolean).join(' · '),
  page: '目标页',
  deadline: (until: string) => `截止 ${formatDateTimeSeconds(Date.parse(until))}`,
  sent: '请求已送达原会话。实际修改和审批结果请查看后续回执。',
  original: '查看原发言',
};
