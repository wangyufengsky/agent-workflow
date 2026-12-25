import {
  TaskStatus,
  type WorkbenchActivityItemDTO,
  type WorkbenchEvidenceItemDTO,
  type WorkbenchTemplateDTO,
  type WorkbenchTemplateKind,
  type WorkbenchTodoDTO,
} from '@aw/shared';
import { isoWeekLabel } from './workbench.date.ts';

export type BuiltReportDraft = {
  title: string;
  content: string;
  evidence: WorkbenchEvidenceItemDTO[];
  tomorrowSuggestions: string[];
};

function formatBullet(item: WorkbenchActivityItemDTO, compact: boolean): string {
  const prefix = item.projectName ? `**${item.projectName}**：` : '';
  const statusNote = item.kind === 'task' && item.status ? ` · ${item.status}` : '';
  if (compact) return `- ${item.projectName ? `[${item.projectName}] ` : ''}${item.title}${statusNote}`;
  return `- ${prefix}${item.title}${item.ref ? `（\`${item.ref}\`${statusNote}）` : statusNote ? `（${statusNote.slice(3)}）` : ''}`;
}

/** Deterministic evidence-backed draft generator used both offline and as baseline input for AI refinement. */
export function buildReportDraft(input: {
  kind: WorkbenchTemplateKind;
  periodStart: string;
  periodEnd: string;
  template: WorkbenchTemplateDTO;
  activity: WorkbenchActivityItemDTO[];
  todos: WorkbenchTodoDTO[];
  journals: { date: string; content: string }[];
}): BuiltReportDraft {
  const included = input.activity.filter((a) => !a.excluded);
  const doneTodos = input.todos.filter((t) => t.status === 'done');
  const openTodos = input.todos.filter((t) => t.status !== 'done');
  const compact = input.template.name.includes('极简') || input.template.name.includes('群');

  const doneItems = included.filter(
    (a) => a.kind === 'commit' || a.kind === 'review' || (a.kind === 'task' && a.status === TaskStatus.Completed),
  );
  const failedTasks = included.filter((a) => a.kind === 'task' && a.status === TaskStatus.Failed);
  const inProgressTasks = included.filter(
    (a) => a.kind === 'task' && a.status !== TaskStatus.Completed && a.status !== TaskStatus.Failed,
  );
  const collabItems = included.filter(
    (a) => a.kind === 'chat' || a.kind === 'knowledge' || a.kind === 'deck' || a.kind === 'note',
  );
  const commitCount = included.filter((a) => a.kind === 'commit').length;
  const taskCount = included.filter((a) => a.kind === 'task').length;
  const completedTaskCount = doneItems.filter((a) => a.kind === 'task').length;
  const reviewCount = included.filter((a) => a.kind === 'review').length;

  const title =
    input.kind === 'daily'
      ? `${input.periodStart} · ${input.template.name}`
      : `${isoWeekLabel(input.periodEnd)} 周报（${input.periodStart} ~ ${input.periodEnd}）`;

  const sectionBlocks = input.template.sections.map((section, idx) => {
    const lines: string[] = [];
    if (idx === 0) {
      for (const t of doneTodos) {
        lines.push(`- ${compact ? t.title : `**已完成待办**：${t.title}`}`);
      }
      for (const item of doneItems.slice(0, 12)) {
        lines.push(formatBullet(item, compact));
      }
      if (lines.length === 0) lines.push('- 暂无已记录的完成项，可在今日工作志补充进展。');
    } else if (section.includes('指标') || section.includes('量化')) {
      lines.push(
        `- 关联任务：**${taskCount}** 项（完成 **${completedTaskCount}**） · 代码提交：**${commitCount}** 次 · 代码审查：**${reviewCount}** 次 · 完成待办：**${doneTodos.length}** 项`,
      );
    } else if (
      section.includes('明日') ||
      section.includes('明天') ||
      section.includes('下周') ||
      section.includes('里程碑')
    ) {
      for (const t of openTodos.slice(0, 10)) lines.push(`- ${t.title}`);
      if (lines.length === 0) lines.push('- 按优先级推进后续事项。');
    } else if (
      section.includes('风险') ||
      section.includes('卡点') ||
      section.includes('阻塞') ||
      section.includes('协调')
    ) {
      for (const item of failedTasks) {
        lines.push(`- [任务失败] ${formatBullet(item, compact).slice(2)}`);
      }
      const highOpen = openTodos.filter((t) => t.priority === 'high');
      for (const t of highOpen) lines.push(`- [高优待跟进] ${t.title}`);
      if (lines.length === 0) lines.push('- 当前无显著阻塞项。');
    } else {
      for (const item of inProgressTasks.slice(0, 10)) lines.push(formatBullet(item, compact));
      for (const item of collabItems.slice(0, 10)) lines.push(formatBullet(item, compact));
      for (const j of input.journals) {
        const firstLine = j.content
          .split('\n')
          .map((l) => l.trim())
          .find((l) => l.length > 0 && !l.startsWith('#'));
        if (firstLine) lines.push(`- [${j.date}] ${firstLine.replace(/^[-*]\s+/, '').slice(0, 120)}`);
      }
      if (lines.length === 0) lines.push('- 持续跟进中。');
    }
    return `## ${section}\n${lines.join('\n')}`;
  });

  const periodNote =
    input.kind === 'daily'
      ? `> 日期：${input.periodStart} · 模板：${input.template.name} · 依据 ${included.length} 条活动`
      : `> 周期：${input.periodStart} ~ ${input.periodEnd} · 模板：${input.template.name} · 依据 ${included.length} 条活动`;

  const content = compact ? sectionBlocks.join('\n\n') : `# ${title}\n\n${periodNote}\n\n${sectionBlocks.join('\n\n')}`;

  const evidence: WorkbenchEvidenceItemDTO[] = included.slice(0, 60).map((item) => ({
    key: item.key,
    kind: item.kind,
    ref: item.ref,
    title: item.title,
    summary: item.summary,
    projectId: item.projectId,
  }));

  return {
    title,
    content,
    evidence,
    tomorrowSuggestions: input.kind === 'daily' ? openTodos.slice(0, 8).map((t) => t.title) : [],
  };
}
