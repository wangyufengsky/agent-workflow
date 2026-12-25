import { AssistantToolName } from '@aw/shared';
import { z } from 'zod';
import type { AssistantService } from './assistant.service.ts';
import type { AssistantTool } from './assistant.tools.ts';
import { summary } from './assistant.work-reader.ts';

export function relatedWorkTool(assistant: AssistantService): AssistantTool {
  return {
    name: AssistantToolName.ListRelatedWork,
    description:
      'Find tasks, slides, knowledge answers and child sessions started here. Returns status, pending questions and exact source links. Include visible descendants only when needed.',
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
