import {
  type AssistantConfirmationDTO,
  AssistantConfirmationStatus,
  EntityKind,
  isSshOperation,
  TranscriptEntryKind as Kind,
  type TranscriptEntry,
} from '@aw/shared';
import { describeTool } from './tool-label.ts';
import type { ToolResult } from './tool-row.tsx';

function hasReceipt(
  entry: Extract<TranscriptEntry, { kind: typeof Kind.ToolCall }>,
  result: ToolResult | undefined,
  entities: ReadonlyMap<string, number>,
) {
  if (result?.data.status !== 'completed' || !result.data.output) return false;
  const kind = describeTool(entry.data.tool, entry.data.input).operation?.produces?.kind;
  if (kind !== EntityKind.Task && kind !== EntityKind.KnowledgeConversation && kind !== EntityKind.Deck) return false;
  // 只认与真实实体相符的回执。输出截断、旧版结构不明时仍保留原操作行。
  let value: unknown;
  try {
    value = JSON.parse(result.data.output);
  } catch (error) {
    if (error instanceof SyntaxError) return false;
    throw error;
  }
  if (!value || typeof value !== 'object') return false;
  const id =
    kind === EntityKind.KnowledgeConversation && 'knowledge_conversation_id' in value
      ? value.knowledge_conversation_id
      : 'id' in value
        ? value.id
        : null;
  return typeof id === 'string' && entities.has(`${kind}:${id}`);
}

/** 已执行的记录跟随发起该轮的消息。分页首条缺少上文时保留原位置，不凭标题或相邻顺序猜测归属。 */
export function executionHistory(
  entries: readonly TranscriptEntry[],
  confirmations: ReadonlyMap<string, AssistantConfirmationDTO>,
  results: ReadonlyMap<string, ToolResult>,
  entities: ReadonlyMap<string, number>,
) {
  const groups = new Map<number, TranscriptEntry[]>();
  const folded = new Set<number>();
  const turns = new Set<number>();
  let turn: number | undefined;
  for (const entry of entries) {
    if (entry.kind === Kind.UserMessage) {
      turns.add(entry.seq);
      turn = entry.seq;
      continue;
    }
    let anchor = turn;
    if (entry.kind === Kind.Confirmation) {
      const card = confirmations.get(entry.data.confirmationId);
      if (
        card?.status !== AssistantConfirmationStatus.Confirmed ||
        !card.result?.ok ||
        isSshOperation(card.operationId)
      )
        continue;
      if (entry.sourceSeq !== undefined) anchor = turns.has(entry.sourceSeq) ? entry.sourceSeq : undefined;
    } else if (entry.kind !== Kind.ToolCall || !hasReceipt(entry, results.get(entry.data.callId), entities)) continue;
    const key = anchor ?? entry.seq;
    const group = groups.get(key);
    if (group) group.push(entry);
    else groups.set(key, [entry]);
    folded.add(entry.seq);
  }
  return { groups, folded };
}
