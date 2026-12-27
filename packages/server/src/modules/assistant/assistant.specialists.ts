import { BUILTIN_ROLES, BuiltinRoleKey } from '@aw/builtin';
import {
  ACTIVE_ATTEMPT_STATUSES,
  AssistantToolName,
  AssistantTurnStatus,
  AttemptStatus,
  type CollaborationDTO,
  EntityKind,
  specialistTool,
  startGitReviewOp,
  type TranscriptEntry,
  TranscriptEntryKind,
} from '@aw/shared';
import type { DbExecutor } from '../../core/db/database.ts';
import { reviewProgress } from './assistant.specialists.repo.ts';
import { readAssistantHistory } from './assistant-history.ts';

const roles = {
  [AssistantToolName.AnalyzeImage]: BuiltinRoleKey.ImageProcessor,
  [AssistantToolName.ProcessDocument]: BuiltinRoleKey.DocumentProcessor,
  [AssistantToolName.InvestigateDatabase]: BuiltinRoleKey.DatabaseAnalyst,
};
type Specialist = Extract<CollaborationDTO, { kind: 'specialist' }>;
const reviewStatus: Record<AttemptStatus, AssistantTurnStatus> = {
  [AttemptStatus.Queued]: AssistantTurnStatus.Running,
  [AttemptStatus.Starting]: AssistantTurnStatus.Running,
  [AttemptStatus.Running]: AssistantTurnStatus.Running,
  [AttemptStatus.Succeeded]: AssistantTurnStatus.Completed,
  [AttemptStatus.Aborted]: AssistantTurnStatus.Aborted,
  [AttemptStatus.Failed]: AssistantTurnStatus.Failed,
  [AttemptStatus.Interrupted]: AssistantTurnStatus.Interrupted,
};

function roleName(key: BuiltinRoleKey) {
  const role = BUILTIN_ROLES.find((role) => role.key === key);
  if (!role) throw new Error('Missing specialist role');
  return role.name;
}

// 临时会话在返回后释放。首次查看时从原对话逐页恢复，此后只接收追加事件，不缓存参数和输出。
export function specialistHistory(file: string, conversationId: string) {
  const calls = new Map<string, Specialist>();
  const reviewRefs = new Map<string, number>();
  function append(entries: TranscriptEntry[]) {
    for (const entry of entries) {
      // 工具成功可能仅代表已申请确认。以实际创建审查后写入的第一张业务卡为准。
      if (
        entry.kind === TranscriptEntryKind.EntityRef &&
        entry.operationId === startGitReviewOp.id &&
        entry.data.kind === EntityKind.GitReview
      ) {
        const { id } = entry.data;
        reviewRefs.set(id, Math.min(entry.seq, reviewRefs.get(id) ?? entry.seq));
        continue;
      }
      if (entry.kind !== TranscriptEntryKind.ToolCall && entry.kind !== TranscriptEntryKind.ToolResult) continue;
      const tool = specialistTool(entry.data.tool);
      if (!tool) continue;
      const { callId } = entry.data;
      if (entry.kind === TranscriptEntryKind.ToolCall) {
        calls.set(callId, {
          kind: 'specialist',
          id: `${conversationId}:${entry.seq}`,
          conversationId,
          seq: entry.seq,
          title: roleName(roles[tool]),
          updatedAt: entry.ts,
          status: AssistantTurnStatus.Running,
          problem: null,
          inboxIds: [],
        });
      } else {
        const call = calls.get(callId);
        if (!call) continue;
        calls.set(callId, {
          ...call,
          status: entry.data.status === 'completed' ? AssistantTurnStatus.Completed : AssistantTurnStatus.Failed,
          updatedAt: entry.ts,
        });
      }
    }
  }

  // 历史页以用户轮次为界，同一轮的调用与回执按原始顺序处理。
  let before: number | undefined;
  do {
    const page = readAssistantHistory(file, before);
    append(page.entries);
    before = page.before ?? undefined;
  } while (before !== undefined);
  return {
    append,
    reviewRefs,
    list(firstSeq: number | undefined) {
      const items = Array.from(calls.values(), (item) =>
        item.status === AssistantTurnStatus.Running && (firstSeq === undefined || item.seq < firstSeq)
          ? { ...item, status: AssistantTurnStatus.Aborted }
          : item,
      );
      return items;
    },
  };
}

// 审查本身就是工作。进度跟随独立执行，专员过程仍能从创建卡查看。
export function reviewSummaries(db: DbExecutor, ids: string[]) {
  return reviewProgress(db, ids).map(
    (review): Omit<Extract<CollaborationDTO, { kind: 'git_review' }>, 'conversationId' | 'seq' | 'inboxIds'> => ({
      kind: EntityKind.GitReview,
      id: review.id,
      attemptId: ACTIVE_ATTEMPT_STATUSES.includes(review.status) ? review.attemptId : null,
      projectId: review.projectId,
      title: `Git ${roleName(BuiltinRoleKey.Reviewer)} · ${review.project} · ${review.label}`,
      updatedAt: review.finishedAt ?? review.createdAt,
      status: reviewStatus[review.status],
      problem: review.problem,
    }),
  );
}
