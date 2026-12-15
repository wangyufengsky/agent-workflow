import { PromptName, type Prompts, renderTemplate } from '@aw/builtin';
import { type AssistantSource, EntityKind, type KnowledgeConversationDTO, KnowledgeTurnStatus } from '@aw/shared';
import type { AssistantService, AssistantServiceDeps } from './assistant.service.ts';
import type { Sources } from './assistant.source-context.ts';
import { knowledgeCursor, sourceContext } from './assistant.source-context.ts';
import { createSourceRepo } from './assistant.sources.repo.ts';
import { createTransferRepo } from './assistant.transfers.repo.ts';

export function createSourceHandoff(
  deps: Sources & Pick<AssistantServiceDeps, 'db' | 'clock' | 'unit'> & { prompts: Prompts },
  conversations: AssistantService,
) {
  const repo = createSourceRepo(deps.db);
  function historicalOrigin(source: AssistantSource) {
    if (source.kind === 'question') return createTransferRepo(deps.db).origin(source.id);
    if (source.kind !== 'knowledge') return;
    const { createdAt } = deps.knowledge.get(source.id);
    for (const candidate of repo.potentialOrigins(createdAt)) {
      let cursor: number | undefined;
      do {
        const page = conversations.history(candidate.id, cursor);
        if (
          page.entries.some(
            (entry) =>
              entry.kind === 'entity_ref' &&
              entry.data.kind === EntityKind.KnowledgeConversation &&
              entry.data.id === source.id,
          )
        )
          return candidate.id;
        cursor = page.before ?? undefined;
      } while (cursor !== undefined);
    }
  }
  return {
    read(source: AssistantSource) {
      const { projectId } = sourceContext(deps, source, '');
      return source.kind === 'question' ? { projectId, question: deps.inbox.get(source.questionId) } : { projectId };
    },
    open(source: AssistantSource) {
      const old = repo.get(source);
      const context = sourceContext(deps, source, old?.openedAt ? old.cursor : '');
      const existing = old?.conversationId ?? historicalOrigin(source);
      const id = deps.unit.transact(() => {
        const id = existing ?? conversations.create(context.title, context.projectId).id;
        const changed = !old?.openedAt || old.cursor !== context.cursor;
        const moved = old && JSON.stringify(old.source) !== JSON.stringify(source);
        repo.save(source, id, context.label, context.cursor, deps.clock.now());
        if (changed || moved) {
          const prompt = renderTemplate(deps.prompts[PromptName.AssistantSourceHandoff], {
            location: JSON.stringify(source),
            label: context.label,
            context: context.text,
          });
          conversations.queueMessage(id, prompt, source.kind === 'knowledge' ? 'knowledge-handoff' : undefined);
        }
        return id;
      });
      conversations.flushLater(id);
      return conversations.publish(id);
    },
    rememberOrigin(c: KnowledgeConversationDTO, id: string) {
      const turn = c.turns.at(-1);
      if (!turn || c.turns.length !== 1) return;
      const source = { kind: 'knowledge' as const, id: c.id, turnId: turn.id };
      if (!repo.get(source)) repo.save(source, id, c.title, '', 0);
    },
    awaitingKnowledge(c: KnowledgeConversationDTO, turnId: string) {
      const binding = repo.get({ kind: 'knowledge', id: c.id, turnId });
      const turn = c.turns.find((t) => t.id === turnId);
      return binding?.openedAt && turn && binding.cursor === `${turn.seq}:${KnowledgeTurnStatus.Researching}`
        ? binding.conversationId
        : undefined;
    },
    deliverKnowledge(c: KnowledgeConversationDTO, id: string, text: string) {
      deps.unit.transact(() => {
        conversations.queueMessage(id, text);
        const last = c.turns.at(-1);
        if (!last) return;
        const binding = repo.get({ kind: 'knowledge', id: c.id, turnId: last.id });
        if (binding?.conversationId === id)
          repo.save(binding.source, id, binding.label, knowledgeCursor(c), binding.openedAt);
      });
    },
  };
}
export type SourceHandoff = ReturnType<typeof createSourceHandoff>;
