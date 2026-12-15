import {
  proposeSessionContactOp,
  replySessionOp,
  sessionContactArgs,
  sessionReplyArgs,
  sessionWaitArgs,
  AssistantToolName as Tool,
} from '@aw/shared';
import { z } from 'zod';
import type { Confirmations } from './assistant.confirmations.ts';
import type { AssistantService } from './assistant.service.ts';
import { digest, sessionDenied } from './assistant.session-access.ts';
import type { SessionExchange } from './assistant.sessions.ts';
import type { AssistantTool, AssistantToolContext } from './assistant.tools.ts';

export function checkedInvocation(assistant: AssistantService, ctx: AssistantToolContext, tool: string) {
  const { id, opencodeSessionId } = ctx.conversation;
  if (!opencodeSessionId || !ctx.callId) throw sessionDenied();
  const invocation = assistant.invocation(id, opencodeSessionId);
  if (!invocation) throw sessionDenied();
  return { id, clientKey: digest([id, opencodeSessionId, ctx.callId, tool]), invocation };
}
const contactArgs = sessionContactArgs.extend({
  grantId: sessionContactArgs.shape.grantId.optional(),
  project: z.string().trim().min(1).max(160).optional(),
  target: z.string().trim().min(1).max(160).optional(),
  material: z.string().trim().min(1).max(4000).optional(),
});
const inspectArgs = z.strictObject({ requestId: z.string().min(1) });
export function sessionTools(
  assistant: AssistantService,
  exchange: SessionExchange,
  confirmations: Confirmations,
): AssistantTool[] {
  return [
    {
      name: Tool.SessionTargets,
      description:
        'List only the destinations authorized for this conversation. Use the grantId. A null targetId opens a new read-only investigation in the named project. Never infer ambiguous matches.',
      input: z.strictObject({}),
      handler(_, { conversation }) {
        return {
          items: exchange.access
            .list(conversation.id)
            .filter((item) => item.available)
            .map(({ id, projectId, projectName, targetId, displayName }) => ({
              grantId: id,
              projectId,
              projectName,
              targetId,
              displayName: displayName ?? targetId?.slice(0, 8) ?? 'new',
              role: 'readonly',
              busy: targetId ? assistant.get(targetId).busy : false,
            })),
        };
      },
    },
    {
      name: Tool.ContactSession,
      description:
        'Ask one independently authorized conversation a concise question. Provide grantId, goal, expected and optionally title. For a finished request use previousId. notice=true does not require a reply. Extra material or exact project and optional target title without a grant requires user confirmation. Never copy secrets. Returns a request ID; use wait_for_sessions and finish the turn.',
      input: contactArgs,
      handler(input, ctx) {
        const { id, clientKey, invocation } = checkedInvocation(assistant, ctx, Tool.ContactSession);
        const { grantId, project, target, material, ...args } = contactArgs.parse(input);
        if (!grantId || material) {
          if (invocation.dispatch) throw sessionDenied();
          const item = grantId ? exchange.access.list(id).find((g) => g.id === grantId && g.available) : undefined;
          if ((grantId && !item) || (!item && !project)) throw sessionDenied();
          return confirmations.dispatch(
            id,
            proposeSessionContactOp.id,
            {
              id,
              clientKey,
              project: item?.projectName ?? project,
              grantId,
              target: item ? (item.displayName ?? item.targetId?.slice(0, 8)) : target,
              material,
              ...args,
            },
            undefined,
            clientKey,
          );
        }
        if (project || target) throw sessionDenied();
        const row = exchange.contact({ id, clientKey, grantId, ...args }, invocation);
        return {
          requestId: row.id,
          targetId: row.targetId,
          status: row.status,
          projectName: row.projectName,
          commit: row.commit,
        };
      },
    },
    {
      name: Tool.ReplySession,
      description:
        'Reply to the exact replyTo message ID supplied in one request. Use clarify for a question, supplement for clarification, answer for the single final conclusion, or decline. Share only allowed facts and note unverified points.',
      input: sessionReplyArgs,
      handler(input, ctx) {
        const { id, clientKey, invocation } = checkedInvocation(assistant, ctx, Tool.ReplySession);
        const args = { id, clientKey, ...sessionReplyArgs.parse(input) };
        if (!invocation.dispatch) return confirmations.dispatch(id, replySessionOp.id, args, undefined, clientKey);
        const row = exchange.reply(args, invocation);
        return { id: row.id, requestId: row.requestId, kind: row.kind, received: true };
      },
    },
    {
      name: Tool.SessionWait,
      description:
        'Register a single wait for this conversation. mode any or all requires members: request IDs. mode time requires delaySeconds or at (ISO with offset); those also set an optional reply deadline. Supply reason and resumeInstruction. End this turn immediately, no further tools. The wait starts only on successful completion.',
      input: sessionWaitArgs,
      handler(input, ctx) {
        const { id, clientKey, invocation } = checkedInvocation(assistant, ctx, Tool.SessionWait);
        const wait = exchange.waits.register({ id, clientKey, ...sessionWaitArgs.parse(input) }, invocation);
        return { waitId: wait.id, status: wait.status, deadlineAt: wait.deadlineAt, instruction: 'End your turn now.' };
      },
    },
    {
      name: Tool.InspectSession,
      description:
        'Read one of this conversation’s requests, including its explicitly exchanged replies. No other history. Does not start work; do not poll.',
      input: inspectArgs,
      handler(input, { conversation }) {
        const row = exchange.views.detail(conversation.id, inspectArgs.parse(input).requestId);
        return {
          id: row.id,
          status: row.status,
          commit: row.commit,
          project: row.projectName,
          messages: row.messages,
          problem: row.problem,
        };
      },
    },
  ];
}
