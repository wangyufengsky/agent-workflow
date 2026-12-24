import {
  askKnowledgeOp,
  deleteKnowledgeOp,
  followUpKnowledgeOp,
  getKnowledgeOp,
  getKnowledgeSourceOptionsOp,
  knowledgeCitationOp,
  listKnowledgeOp,
  setKnowledgePermissionModeOp,
  snapshotKnowledgeTaskMaterialOp,
  stopKnowledgeOp,
} from '@aw/shared';
import { implement } from '../../core/operations/operations.ts';
import type { KnowledgeService } from './knowledge.service.ts';

export function knowledgeOperations(knowledge: KnowledgeService) {
  return [
    implement(listKnowledgeOp, (input) => knowledge.list(input)),
    implement(getKnowledgeOp, ({ id }) => knowledge.get(id)),
    implement(getKnowledgeSourceOptionsOp, ({ projectId }) => knowledge.sourceOptions(projectId)),
    implement(askKnowledgeOp, (input, execution) => knowledge.ask(input, undefined, execution)),
    implement(followUpKnowledgeOp, ({ id, question, model }, execution) =>
      knowledge.followUp(id, question, model, execution),
    ),
    implement(setKnowledgePermissionModeOp, ({ id, permissionMode }) =>
      knowledge.setPermissionMode(id, permissionMode),
    ),
    implement(stopKnowledgeOp, ({ id }) => knowledge.stop(id)),
    implement(deleteKnowledgeOp, ({ id }) => knowledge.delete(id)),
    implement(knowledgeCitationOp, ({ turnId, index }) => knowledge.citation(turnId, index)),
    implement(snapshotKnowledgeTaskMaterialOp, (input) => knowledge.snapshotTaskMaterial(input)),
  ];
}
