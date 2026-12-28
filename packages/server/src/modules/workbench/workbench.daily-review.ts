import { type AssistantTurnStatus, WorkbenchActivityKind, WorkbenchTodoStatus } from '@aw/shared';
import { periodBoundsMs } from './workbench.date.ts';
import type { ReportEvidence } from './workbench.report-evidence.ts';

type Message = { role: 'User' | 'Assistant'; text: string };
type Discussion = {
  title: string;
  messages: Message[];
  parentId?: string;
  outcome?: AssistantTurnStatus | null;
  result?: string | undefined;
};
export type ReadDiscussion = (
  id: string,
  projectId: string | null,
  startMs: number,
  endMs: number,
) => Discussion | undefined;

// 多个项目共用一次文档调用。给每段讨论留空间，也限制单个长会话的占比。
const TOTAL_CHARS = 24_000;
const SESSION_CHARS = 4_000;
const SAMPLE_CHARS = 160;

function excerpt(text: string, limit: number) {
  if (text.length <= limit) return text;
  const half = Math.floor((limit - 1) / 2);
  return `${text.slice(0, half)}…${text.slice(-half)}`;
}

function excerpts({ messages, result, outcome }: Discussion, budget: number) {
  // 自动回传经常与末条回复完全相同。优先保留交付正文，再为最早的目标和后续结论分配余量。
  const lines = messages.filter((m) => m.text.trim() && !(m.role === 'Assistant' && m.text === result));
  const size = lines.reduce((sum, line) => sum + line.text.length, 0);
  const delivered = result && excerpt(result, Math.max(budget - size, Math.floor(budget / 2)));
  let left = budget - (delivered?.length ?? 0);
  if (size <= left) return { outcome, delivered, messages: lines, truncated: delivered !== result };
  const count = Math.min(lines.length, Math.max(2, Math.floor(left / SAMPLE_CHARS)));
  const selected: Message[] = [];
  for (let i = 0; i < count; i++) {
    const index = count === 1 ? 0 : Math.round((i * (lines.length - 1)) / (count - 1));
    const line = lines[index];
    if (!line) continue;
    const text = excerpt(line.text, Math.floor(left / (count - i)));
    selected.push({ role: line.role, text });
    left -= text.length;
  }
  return { outcome, delivered, messages: selected, truncated: true };
}

/** 只在手动整理日报时补充材料，不把对话正文放进活动列表、工具回执或持久化的依据快照。 */
export function dailyReview(evidence: ReportEvidence, timeZone: string, read: ReadDiscussion) {
  const { items, countsByKind, from, to, report } = evidence;
  const { startMs, endMs } = periodBoundsMs(from, to, timeZone);
  const chats = new Set(items.filter((item) => item.kind === WorkbenchActivityKind.Chat).map((item) => item.key));
  const budget = Math.min(SESSION_CHARS, Math.floor(TOTAL_CHARS / Math.max(chats.size, 1)));
  const today = report.todos.filter((todo) => todo.date === from);
  const total = today.length;
  const done = today.filter((todo) => todo.status === WorkbenchTodoStatus.Done).length;
  // 勾选完成的事件也计入活动统计。它和清单是同一条依据，正文只交给模型一次。
  const records = items
    .filter((item) => item.kind !== WorkbenchActivityKind.Todo)
    .map((item) => {
      if (item.kind !== WorkbenchActivityKind.Chat) return item;
      const id = item.key.slice('chat:'.length);
      const discussion = read(id, item.projectId, startMs, endMs);
      if (!discussion) return item;
      const parentKey = discussion.parentId && `chat:${discussion.parentId}`;
      return {
        ...item,
        title: discussion.title,
        summary: parentKey ? '子会话协作' : item.summary,
        ...(parentKey && chats.has(parentKey) && { parentKey }),
        discussion: excerpts(discussion, budget),
      };
    });
  return { countsByKind, todoCounts: { total, done, remaining: total - done }, items: records };
}
