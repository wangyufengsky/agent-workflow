import {
  AppError,
  CitationType,
  createDeckOp,
  type DeckDTO,
  DeckMaterialKind,
  ErrorCode,
  followUpKnowledgeOp,
  generateDeckOp,
  generateDesignOp,
  getDesignStalenessOp,
  incrementalUpdateDesignOp,
  insertSlideOp,
  knowledgeCitationOp,
  knowledgeUsesProjectFiles,
  type PermissionMode,
  reviewDesignOp,
  reviseDesignOutlineOp,
  reviseDesignSectionOp,
  reviseOutlineOp,
  reviseSlidesOp,
  stopDeckOp,
  stopDesignOp,
  stopKnowledgeOp,
} from '@aw/shared';
import type { DbExecutor } from '../../core/db/database.ts';
import type { DecksService } from '../decks/index.ts';
import type { DesignsService } from '../designs/index.ts';
import type { KnowledgeService } from '../knowledge/index.ts';
import { denied, jobFor, withinMode } from './assistant.collaboration-scope.ts';
import { type delegatedObjects, delegatedWorkspace, standaloneDecks } from './assistant.delegated-repo.ts';
import type { Conversation } from './assistant.repo.ts';

export type DelegatedSourceDeps = {
  db: DbExecutor;
  knowledge: Pick<KnowledgeService, 'get'>;
  designs: Pick<DesignsService, 'get'>;
  decks: Pick<DecksService, 'get' | 'list'>;
  reviewInScope(c: Conversation, reviewId: string): boolean;
};

function ownsDeck(c: Conversation, deck: DeckDTO, unbound: () => string[]) {
  if (deck.project ? deck.project.id !== c.projectId : !unbound().includes(deck.id)) throw denied();
}

/** export_deck 只触发用户保存对话框，没有可供 dispatch 转发的业务操作。 */
export function assertDelegatedDeck(db: DbExecutor, c: Conversation, deck: DeckDTO) {
  if (!jobFor(db, c.id)) return;
  if (!delegatedWorkspace(db, c)) throw denied();
  ownsDeck(c, deck, () =>
    standaloneDecks(db, c.id)
      .all()
      .map((row) => row.id),
  );
}

const designRuns = new Set([
  generateDesignOp.id,
  reviseDesignOutlineOp.id,
  reviseDesignSectionOp.id,
  incrementalUpdateDesignOp.id,
  reviewDesignOp.id,
]);
const deckRuns = new Set([generateDeckOp.id, reviseOutlineOp.id, reviseSlidesOp.id, insertSlideOp.id]);

/** 冻结的业务资料按项目。只有需要访问工作树或控制实际执行的操作才核对原目录。 */
export function delegatedSources(
  deps: DelegatedSourceDeps,
  c: Conversation,
  objects: ReturnType<typeof delegatedObjects>,
) {
  function live(source: { id: string; workspaceId?: string | undefined }) {
    if (!objects.sameCheckout(source))
      throw new AppError(
        ErrorCode.AssistantDelegationScope,
        'This action uses a different code workspace. Open the original item to continue there.',
      );
  }
  function checkMode(mode: PermissionMode) {
    if (!withinMode(c.permissionMode, mode))
      throw new AppError(
        ErrorCode.AssistantDelegationScope,
        'This specialist has broader permissions than this delegated session. Continue from the original item.',
      );
  }
  function knowledge(id: string) {
    const source = deps.knowledge.get(id);
    if (source.project.id !== c.projectId) throw denied();
    return source;
  }
  function design(id: string) {
    const source = deps.designs.get(id);
    if (source.projectId !== c.projectId) throw denied();
    return source;
  }
  return {
    knowledge(op: string, id: string) {
      const source = knowledge(id);
      if (op === followUpKnowledgeOp.id) checkMode(source.permissionMode);
      if (op === followUpKnowledgeOp.id || op === stopKnowledgeOp.id) {
        // 无文件来源的线程不占用主检出。已显式绑定的旧线程仍核对原登记。
        if (source.workspaceId || knowledgeUsesProjectFiles(source.sources)) live(source);
      }
    },
    citation(input: Record<string, unknown>) {
      const { turnId, index } = knowledgeCitationOp.input.parse(input);
      const thread = objects.citationThread(turnId);
      if (!thread) throw denied();
      const source = knowledge(thread);
      const citation = source.turns.find((turn) => turn.id === turnId)?.citations[index - 1];
      if (citation?.type === CitationType.File) live(source);
    },
    design(op: string, id: string, commitSha?: unknown) {
      const source = design(id);
      if (designRuns.has(op)) {
        live(source);
        checkMode(source.permissionMode);
      }
      // 完整提交由原契约校验并在临时检出中比较，只有未指定版本时读取原工作树。
      if (op === stopDesignOp.id || (op === getDesignStalenessOp.id && commitSha === undefined)) live(source);
    },
    deck(op: string, id: string) {
      const source = deps.decks.get(id);
      ownsDeck(c, source, objects.unboundDecks);
      if (source.project && (deckRuns.has(op) || op === stopDeckOp.id)) live(source);
    },
    materials(input: Record<string, unknown>) {
      const { projectId, materials } = createDeckOp.input.parse(input);
      if (projectId !== undefined && projectId !== c.projectId) throw denied();
      for (const item of materials) {
        switch (item.kind) {
          case DeckMaterialKind.Artifact:
          case DeckMaterialKind.Task:
            if (!objects.task(item.taskId)) throw denied();
            break;
          case DeckMaterialKind.Knowledge:
            knowledge(item.conversationId);
            break;
          case DeckMaterialKind.Design:
            design(item.refId);
            break;
          case DeckMaterialKind.GitReview:
            if (!deps.reviewInScope(c, item.refId)) throw denied();
            break;
          case DeckMaterialKind.File:
          case DeckMaterialKind.Web:
          case DeckMaterialKind.Text:
            break;
        }
      }
    },
  };
}
