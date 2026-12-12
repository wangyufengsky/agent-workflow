import {
  forkAssistantMessageOp,
  getAssistantHistoryOp,
  getAssistantTurnDiffOp,
  previewAssistantHistoryOp,
  redoAssistantTurnOp,
  undoAssistantTurnOp,
} from '@aw/shared';
import { implement } from '../../core/operations/operations.ts';
import type { AssistantService } from './assistant.service.ts';

export function assistantHistoryOperations(service: AssistantService) {
  const history = service.developmentHistory;
  return [
    implement(getAssistantHistoryOp, ({ id }) => history.state(id)),
    implement(getAssistantTurnDiffOp, ({ id }) => history.diff(id)),
    implement(forkAssistantMessageOp, (input) => history.fork(input)),
    implement(previewAssistantHistoryOp, (input) => history.preview(input)),
    implement(undoAssistantTurnOp, (input) => history.apply({ ...input, redo: false })),
    implement(redoAssistantTurnOp, (input) => history.apply({ ...input, redo: true })),
  ];
}
