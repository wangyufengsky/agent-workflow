import { type AssistantSource, EntityKind, type KnowledgeConversationDTO, KnowledgeTurnStatus } from '@aw/shared';
import { createAssistantRepo } from './assistant.repo.ts';
import type { AssistantService, AssistantServiceDeps } from './assistant.service.ts';
import type { Sources } from './assistant.source-context.ts';
import { knowledgeCursor, sourceContext } from './assistant.source-context.ts';
import { createSourceRepo } from './assistant.sources.repo.ts';
import { createTransferRepo } from './assistant.transfers.repo.ts';

export function createSourceHandoff(
  deps: Sources & Pick<AssistantServiceDeps, 'db' | 'clock' | 'unit'>,
  conversations: AssistantService,
) {
  const repo = createSourceRepo(deps.db);
  const outbox = createAssistantRepo(deps.db);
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
        const location = JSON.stringify(source);
        const moved = old && JSON.stringify(old.source) !== location;
        const now = deps.clock.now();
        repo.save(source, id, context.label, old?.openedAt ? old.cursor : '', now);
        if (
          (changed || moved) &&
          !outbox.pendingMessages(id).some((m) => m.kind === 'handoff' && JSON.stringify(m.source) === location)
        )
          outbox.enqueueMessage(id, '', now, { kind: 'handoff', source });
        return id;
      });
      conversations.wakeWhenReady(id);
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
      if (!binding?.openedAt) return;
      const turn = c.turns.find((t) => t.id === turnId);
      if (turn && binding.cursor === `${turn.seq}:${KnowledgeTurnStatus.Researching}`) return binding.conversationId;
      // 交接可能已提交给运行时，仍在等受理。
      if (
        outbox
          .pendingMessages(binding.conversationId)
          .some((m) => m.kind === 'handoff' && m.source.kind === 'knowledge' && m.source.id === c.id)
      )
        return binding.conversationId;
    },
    deliverKnowledge(c: KnowledgeConversationDTO, id: string, text: string, asked: boolean) {
      const last = c.turns.at(-1);
      const binding = last && repo.get({ kind: 'knowledge', id: c.id, turnId: last.id });
      if (!last || binding?.conversationId !== id) return conversations.queueMessage(id, text);
      outbox.enqueueMessage(id, text, deps.clock.now(), {
        kind: 'app',
        knowledge: {
          key: binding.key,
          cursor: knowledgeCursor(c),
          after: asked ? undefined : `${last.seq}:${KnowledgeTurnStatus.Researching}`,
        },
      });
    },
  };
}
export type SourceHandoff = ReturnType<typeof createSourceHandoff>;
