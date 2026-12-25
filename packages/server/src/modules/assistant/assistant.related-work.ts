import { AssistantToolName } from '@aw/shared';
import { z } from 'zod';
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
