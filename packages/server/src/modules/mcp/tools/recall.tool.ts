import {
  AttemptKind,
  ErrorCode,
  McpToolName,
  recallDescription,
  recallOutputSchema,
  recallToolInputSchema,
} from '@aw/shared';
import type { AttemptsService } from '../../attempts/index.ts';
import { defineMcpTool } from '../mcp.registry.ts';

export const recallTool = (attempts: AttemptsService) =>
  defineMcpTool({
    name: McpToolName.Recall,
    description: recallDescription,
    allowedKinds: Object.values(AttemptKind),
    input: recallToolInputSchema,
    output: recallOutputSchema,
    hints: {
      [ErrorCode.NotFound]:
        'Use the messageId and partId of a completed text tool result in the current session. If no matching reference is available, use the permitted source-reading tool to re-read the relevant passage.',
    },
    handler: (input, { attempt, signal }) => attempts.recall(attempt, input, signal),
  });
