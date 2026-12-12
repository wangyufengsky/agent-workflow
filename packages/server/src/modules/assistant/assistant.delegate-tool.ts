import { createHash } from 'node:crypto';
import {
  AppError,
  AssistantToolName,
  DevelopmentRole,
  delegateConversationOp,
  delegateWorkInputSchema,
  ErrorCode,
} from '@aw/shared';
import type { z } from 'zod';
import { denied } from './assistant.collaboration-scope.ts';
import type { Confirmations } from './assistant.confirmations.ts';
import type { AssistantService } from './assistant.service.ts';
import type { AssistantTool } from './assistant.tools.ts';

/** 模型只描述子目标。父会话和稳定的重放键由 OpenCode 桥接，写操作始终走原确认流程。 */
export function delegateWorkTool(assistant: AssistantService, confirmations: Confirmations): AssistantTool {
  return {
    name: AssistantToolName.DelegateWork,
    description:
      'In a development conversation, delegate an independent goal to a child agent. Supply goal and expected output. Optional role: readonly (default), plan, or build (only under a Build parent; isolated, subject to approval). Optional material is a relevant excerpt; attachmentIds must be from this conversation. Returns immediately. End your turn to free the model slot. Do not wait or poll; results are delivered to this chat.',
    input: delegateWorkInputSchema,
    async handler(input: z.output<typeof delegateWorkInputSchema>, { conversation, callId }) {
      const { id, opencodeSessionId: sessionId } = conversation;
      if (!conversation.workspaceId || !callId || !sessionId)
        throw new AppError(
          ErrorCode.McpToolNotAllowed,
          'Delegate only from a development conversation with a live tool call.',
        );
      const { role = DevelopmentRole.Readonly, ...args } = input;
      const write = role === DevelopmentRole.Build;
      if (write && args.attachmentIds?.length) assistant.assertOwnAttachments(id, args.attachmentIds);
      const parent = assistant.get(id);
      if (write && parent.agent?.role !== DevelopmentRole.Build) throw denied();
      const requestId = createHash('sha256')
        .update(JSON.stringify([id, sessionId, callId]))
        .digest('hex');
      const sourceSeq = assistant.requestSource(id);
      return confirmations.dispatch(
        id,
        delegateConversationOp.id,
        { id, requestId, sourceSeq, ...args, agentId: role, allowWrite: write, isolated: write },
        undefined,
        requestId,
      );
    },
  };
}
