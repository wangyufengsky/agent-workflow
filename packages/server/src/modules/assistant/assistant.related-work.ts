import {
  AppError,
  AssistantToolName,
  DevelopmentRole,
  ErrorCode,
  followUpKnowledgeOp,
  getDeckOp,
  getKnowledgeOp,
  getTaskOp,
  InputRef,
  OperationRisk,
  replaceRequirementsOp,
} from '@aw/shared';
import { z } from 'zod';
import type { OperationImpl } from '../../core/operations/operations.ts';
import type { AssistantService } from './assistant.service.ts';
import type { AssistantTool } from './assistant.tools.ts';
import { summary } from './assistant.work-reader.ts';

export function relatedWorkTool(assistant: AssistantService): AssistantTool {
  return {
    name: AssistantToolName.ListRelatedWork,
    description:
      'List work started here, its status, outstanding questions and source links. Include visible descendants only when needed. Read details with tasks_get, decks_get, knowledge_get, or session_read (childId).',
    input: z.strictObject({ includeDescendants: z.boolean().optional() }),
    handler({ includeDescendants }, { conversation: { id } }) {
      const scope = includeDescendants ? assistant.work.visibleFamily(id) : [id];
      const items = assistant.work.list(scope);
      const pending = assistant.pendingByConversation();
      return {
        items: items.map((item) =>
          item.kind === 'delegation' ? { ...summary(item), pending: pending(item.childId) } : summary(item),
        ),
      };
    },
  };
}

const details = new Map<string, InputRef>([
  [getTaskOp.id, InputRef.Task],
  [getDeckOp.id, InputRef.Deck],
  [getKnowledgeOp.id, InputRef.KnowledgeConversation],
  [followUpKnowledgeOp.id, InputRef.KnowledgeConversation],
]);

// 只读开发角色新开放的明细入口限本次讨论。沿用业务工具的风险审批，跨项目调查不授予修改对方工作的权限。
export function workPrechecks(
  operations: readonly OperationImpl[],
  assistant: AssistantService,
  assertRequirementsEditable: (taskId: string) => void,
) {
  const checks = new Map<string, (conversationId: string, input: Record<string, unknown>) => void>();
  for (const { contract } of operations) {
    const detail = details.get(contract.id);
    const field = contract.refs?.taskId === InputRef.Task ? 'taskId' : 'id';
    const kind = detail ?? contract.refs?.[field];
    const write = contract.risk !== OperationRisk.Read;
    if (!detail && !write) continue;
    if (
      kind !== InputRef.Task &&
      kind !== InputRef.Deck &&
      kind !== InputRef.KnowledgeConversation &&
      kind !== InputRef.InboxItem
    )
      continue;
    checks.set(contract.id, (conversationId, input) => {
      const conversation = assistant.get(conversationId);
      const id = z.string().parse(input[field]);
      if (detail && conversation.workspace && conversation.agent?.role !== DevelopmentRole.Build) {
        const items = assistant.work.list(assistant.work.visibleFamily(conversationId));
        if (!items.some((item) => item.kind === kind && item.id === id))
          throw new AppError(ErrorCode.McpToolNotAllowed, 'Open the original work in its source conversation');
      }
      if ((write || contract.id === followUpKnowledgeOp.id) && conversation.projectId) {
        const project = assistant.work.projectOf(kind, id);
        if (project && project !== conversation.projectId)
          throw new AppError(ErrorCode.McpToolNotAllowed, 'Use the original work in the target project');
      }
      if (contract.id === replaceRequirementsOp.id) assertRequirementsEditable(id);
    });
  }
  return checks;
}
