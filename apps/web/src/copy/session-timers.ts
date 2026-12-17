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
