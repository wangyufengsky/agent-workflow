import { PromptName, type Prompts, renderTemplate } from '@aw/builtin';
import {
  AppError,
  askKnowledgeOp,
  type CitationDTO,
  CitationType,
  ErrorCode,
  followUpKnowledgeOp,
  type KnowledgeConversationDTO,
  KnowledgeTurnStatus,
  knowledgeLink,
} from '@aw/shared';
import { eq } from 'drizzle-orm';
import type { Db } from '../../core/db/database.ts';
import type { UnitOfWork } from '../../core/db/unit-of-work.ts';
import type { Logger } from '../../core/logger.ts';
import type { KnowledgeService, TurnEnded } from '../knowledge/index.ts';
import { assistantKnowledgeRecipients as recipients } from './assistant.dispatch.table.ts';
import { createAssistantRepo } from './assistant.repo.ts';
import type { AssistantService } from './assistant.service.ts';
import type { SourceHandoff } from './assistant.sources.ts';

/** What the model is told when its question went to the researcher (18 §4a). */
export const RESEARCHING_INSTRUCTION =
  'The knowledge researcher is looking this up, which can take a few minutes. Tell the user in one sentence that you ' +
  'are researching it and end your turn now; the answer with its citations will be sent to you as the next message.';

/** The operations whose result the assistant hears about later (18 §4a). */
export const KNOWLEDGE_QUESTION_OPS = [askKnowledgeOp.id, followUpKnowledgeOp.id] as const;

function describeCitation(citation: CitationDTO): string {
  switch (citation.type) {
    case CitationType.Design:
      return citation.title + ': ' + citation.excerpt;
    case CitationType.File:
      return citation.startLine === citation.endLine
        ? `${citation.path} line ${citation.startLine}`
        : `${citation.path} lines ${citation.startLine}-${citation.endLine}`;
    case CitationType.Database:
      return `database ${citation.connection}: ${citation.sql}`;
    case CitationType.Web:
      return `${citation.title ?? 'web page'}: ${citation.url}`;
  }
}

/**
 * Questions the assistant asks the knowledge researcher (18 §4a): the tool answers at once with `researching` (the
 * navigation card to the knowledge conversation is already in the assistant conversation), and when the turn ends its
 * answer (or why there is none) goes to the asking conversation as the next message. 跟随知识轮次持久保存接收者，交接游标、收件与删除等待同事务提交。
 */
export function createKnowledgeRelay(deps: {
  db: Db;
  unit: UnitOfWork;
  knowledge: KnowledgeService;
  conversations: AssistantService;
  handoff: SourceHandoff;
  prompts: Prompts;
  log: Logger;
}) {
  const { knowledge, conversations, prompts, log } = deps;
  const repo = createAssistantRepo(deps.db);
  const { db, unit } = deps;

  function message(conversation: KnowledgeConversationDTO, turnId: string): string {
    const turn = conversation.turns.find((t) => t.id === turnId);
    // The turn ended a moment ago and turns are only deleted with their idle conversation.
    if (turn === undefined) throw new Error(`Knowledge turn ${turnId} not found`);
    const pageLink = knowledgeLink(conversation.id);
    if (turn.status === KnowledgeTurnStatus.Answered && turn.answer !== null) {
      const links = turn.citations.map((_, i) => knowledgeLink(conversation.id, { turnId, index: i + 1 }));
      return renderTemplate(prompts[PromptName.AssistantKnowledgeAnswered], {
        conversationId: conversation.id,
        question: turn.question,
        answer: turn.answer,
        citations:
          turn.citations.length === 0
            ? 'None.'
            : turn.citations.map((c, i) => `[${i + 1}] ${describeCitation(c)} — link: ${links[i]}`).join('\n'),
        pageLink,
        exampleLink: links[0] ?? pageLink,
      });
    }
    return renderTemplate(prompts[PromptName.AssistantKnowledgeFailed], {
      conversationId: conversation.id,
      question: turn.question,
      status: turn.status,
      error: turn.attempt.error === null ? 'None.' : `${turn.attempt.error.code}: ${turn.attempt.error.message}`,
      pageLink,
    });
  }

  async function relay({ conversationId, turnId }: TurnEnded): Promise<void> {
    const conversation = knowledge.get(conversationId);
    const targets = unit.transact(() => {
      const waiting = db.delete(recipients).where(eq(recipients.turnId, turnId)).returning().get();
      const ids = new Set([waiting?.conversationId, deps.handoff.awaitingKnowledge(conversation, turnId)]);
      const delivered: string[] = [];
      for (const id of ids) {
        if (typeof id !== 'string' || !repo.findConversation(id)) continue;
        deps.handoff.deliverKnowledge(conversation, id, message(conversation, turnId));
        delivered.push(id);
      }
      return delivered;
    });
    await Promise.all(targets.map((id) => conversations.flush(id)));
  }

  // Nobody awaits the relay: a failure is logged (the knowledge page still shows the outcome).
  const relayLater = (ended: TurnEnded) => {
    relay(ended).catch((err: unknown) => log.error({ err, ...ended }, 'knowledge answer not relayed to the assistant'));
  };
  knowledge.onTurnEnded(relayLater);

  return {
    async start() {
      for (const { knowledgeId, turnId } of db.select().from(recipients).all()) {
        try {
          const turn = knowledge.get(knowledgeId).turns.find((t) => t.id === turnId);
          if (turn && turn.status !== KnowledgeTurnStatus.Researching)
            await relay({ conversationId: knowledgeId, turnId });
        } catch (error) {
          if (!(error instanceof AppError && error.code === ErrorCode.KnowledgeConversationNotFound)) throw error;
          db.delete(recipients).where(eq(recipients.turnId, turnId)).run();
        }
      }
    },
    /** The tool result of a question the assistant asked: its latest turn is now awaited. */
    researching(assistantConversationId: string, output: unknown) {
      const conversation = askKnowledgeOp.output.parse(output);
      const turn = conversation.turns.at(-1);
      // ask and followUp return the conversation with the turn they started.
      if (turn === undefined) throw new Error(`Knowledge conversation ${conversation.id} has no turn`);
      // 研究启动期间原讨论可以独立删除，此时保留问答，不再向已删除的会话转发。
      if (repo.findConversation(assistantConversationId)) {
        unit.transact(() => {
          deps.handoff.rememberOrigin(conversation, assistantConversationId);
          db.insert(recipients)
            .values({ turnId: turn.id, knowledgeId: conversation.id, conversationId: assistantConversationId })
            .onConflictDoNothing()
            .run();
        });
        // The turn may have ended while the operation returned; the message then waits for the assistant's turn to end.
        const now = knowledge.get(conversation.id).turns.find((t) => t.id === turn.id);
        if (now !== undefined && now.status !== KnowledgeTurnStatus.Researching) {
          relayLater({ conversationId: conversation.id, turnId: turn.id });
        }
      }
      return {
        status: 'researching',
        knowledge_conversation_id: conversation.id,
        instruction: RESEARCHING_INSTRUCTION,
      };
    },
  };
}
