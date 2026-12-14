import { BUILTIN_ROLES, BuiltinRoleKey } from '@aw/builtin';
import {
  AssistantToolName,
  AssistantTurnStatus,
  type CollaborationDTO,
  specialistTool,
  type TranscriptEntry,
  TranscriptEntryKind,
} from '@aw/shared';
import { readAssistantHistory } from './assistant-history.ts';

const roles = {
  [AssistantToolName.AnalyzeImage]: BuiltinRoleKey.ImageProcessor,
  [AssistantToolName.ProcessDocument]: BuiltinRoleKey.DocumentProcessor,
  [AssistantToolName.InvestigateDatabase]: BuiltinRoleKey.DatabaseAnalyst,
};
type Specialist = Extract<CollaborationDTO, { kind: 'specialist' }>;

// 临时会话在返回后释放。首次查看时从原对话逐页恢复，此后只接收追加事件，不缓存参数和输出。
export function specialistHistory(file: string, conversationId: string) {
  const calls = new Map<string, Specialist>();
  function append(entries: TranscriptEntry[]) {
    for (const entry of entries) {
      if (entry.kind !== TranscriptEntryKind.ToolCall && entry.kind !== TranscriptEntryKind.ToolResult) continue;
      const tool = specialistTool(entry.data.tool);
      if (!tool) continue;
      const { callId } = entry.data;
      if (entry.kind === TranscriptEntryKind.ToolCall) {
        const role = BUILTIN_ROLES.find((role) => role.key === roles[tool]);
        if (!role) throw new Error('Missing specialist role');
        calls.set(callId, {
          kind: 'specialist',
          id: conversationId + ':' + entry.seq,
          conversationId,
          seq: entry.seq,
          title: role.name,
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
    list(firstSeq: number | undefined) {
      return Array.from(calls.values(), (item) =>
        item.status === AssistantTurnStatus.Running && (firstSeq === undefined || item.seq < firstSeq)
          ? { ...item, status: AssistantTurnStatus.Aborted }
          : item,
      );
    },
  };
}
