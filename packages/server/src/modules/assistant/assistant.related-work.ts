import { AssistantToolName, AssistantTurnStatus } from '@aw/shared';
import { z } from 'zod';
import type { AssistantService } from './assistant.service.ts';
import type { AssistantTool } from './assistant.tools.ts';
import { summary } from './assistant.work-reader.ts';

export function relatedWorkTool(assistant: AssistantService): AssistantTool {
  return {
    name: AssistantToolName.ListRelatedWork,
    description:
      'Find tasks, slides, knowledge answers, Git reviews, project designs, initiatives, batches, schedules and child sessions started here, with status and pending questions. Copy href verbatim in Markdown without adding a host. Include descendants only as needed.',
    input: z.strictObject({ includeDescendants: z.boolean().optional() }),
    handler({ includeDescendants }, { conversation: { id } }) {
      const scope = includeDescendants ? assistant.work.visibleFamily(id) : [id];
      const items = assistant.work.list(scope);
      const pending = assistant.pendingByConversation();
      return {
        items: items.map((item) => {
          if (item.kind !== 'delegation') return summary(item);
          // 只在委派未结束且子会话已停下时核实追问。等父级答复不增加用户审批数。
          const { childId, conversationId: parentId } = item;
          const waitingForReply =
            item.status === AssistantTurnStatus.Running &&
            !assistant.busy(childId) &&
            assistant.awaitingParent({ childId, parentId });
          return { ...summary(item), pending: pending(childId), ...(waitingForReply && { waitingForReply }) };
        }),
      };
    },
  };
}
