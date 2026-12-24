import { createHash } from 'node:crypto';
import {
  AppError,
  ASSISTANT_TITLE_MAX_CHARS,
  AssistantToolName,
  DevelopmentRole,
  delegateConversationOp,
  delegateWorkInputSchema,
  ErrorCode,
} from '@aw/shared';
import { z } from 'zod';
import { denied } from './assistant.collaboration-scope.ts';
import type { Confirmations } from './assistant.confirmations.ts';
import { delegationSource } from './assistant.delegation-source.ts';
import type { AssistantService, AssistantServiceDeps } from './assistant.service.ts';
import type { AssistantTool, AssistantToolContext } from './assistant.tools.ts';

const key = z.string().trim().min(1);
const spawn = delegateWorkInputSchema.omit({ expected: true }).extend({
  projectId: key.optional(),
  title: key.max(ASSISTANT_TITLE_MAX_CHARS).optional(),
  expectedOutput: key.optional(),
});

function callIdentity({ conversation, callId }: AssistantToolContext, spawn: boolean) {
  const { id, opencodeSessionId: sessionId } = conversation;
  if (!callId || !sessionId || (!spawn && !conversation.workspaceId))
    throw new AppError(ErrorCode.McpToolNotAllowed, 'Delegate only from a live tool call in an eligible conversation.');
  const requestId = createHash('sha256')
    .update(JSON.stringify([id, sessionId, callId]))
    .digest('hex');
  return { id, requestId };
}

/** 父会话和稳定的重放键由 OpenCode 桥接，两个入口共用委派创建和审批。 */
export function delegationTools(
  assistant: AssistantService,
  confirmations: Confirmations,
  { projects, attachments }: Pick<AssistantServiceDeps, 'projects' | 'attachments'>,
): AssistantTool[] {
  async function dispatch(
    { role = DevelopmentRole.Readonly, ...args }: z.output<typeof delegateWorkInputSchema>,
    ctx: AssistantToolContext,
    target?: { targetProjectId: string; title?: string | undefined },
  ) {
    const { id, requestId } = callIdentity(ctx, !!target);
    const write = role === DevelopmentRole.Build;
    const crossProject = Boolean(target && target.targetProjectId !== ctx.conversation.projectId);
    const sameWorkspace = !crossProject && Boolean(ctx.conversation.workspaceId);
    const isolated = !write ? false : target ? (args.isolated ?? !sameWorkspace) : (args.isolated ?? false);
    if (write && ctx.conversation.workspaceId && assistant.get(id).agent?.role !== DevelopmentRole.Build)
      throw denied();
    if (args.attachmentIds?.length) {
      assistant.assertOwnAttachments(id, args.attachmentIds);
      if (target) attachments.assertBindable(args.attachmentIds, target.targetProjectId);
    }
    const sourceSeq = assistant.requestSource(id);
    const turn = ctx.conversation.opencodeSessionId
      ? assistant.delegationSignal(id, ctx.conversation.opencodeSessionId)
      : undefined;
    const checkout = write ? await delegationSource(assistant, id, target?.targetProjectId) : undefined;
    ctx.signal?.throwIfAborted();
    turn?.throwIfAborted();
    const request = {
      id,
      requestId,
      sourceSeq,
      ...args,
      ...target,
      ...(checkout && { delegationSource: checkout }),
      ...(crossProject ? { crossProject: true } : {}),
      agentId: role,
      allowWrite: write,
      isolated,
    };
    return confirmations.dispatch(id, delegateConversationOp.id, request, undefined, requestId);
  }
  return [
    {
      name: AssistantToolName.DelegateWork,
      description:
        'In a development conversation, delegate an independent goal to a child agent. Supply goal and expected output. Optional role: readonly (default), plan, or build (only under a Build parent; follows conversation approval policy). Optional isolated: false (default in Build workspaces: share current workspace directly, concurrent writes are queued safely) or true (create an isolated git worktree for risky experiments or overlapping edits). Readonly/plan never create a worktree. Optional material is a relevant excerpt; attachmentIds must be from this conversation. Returns immediately. End your turn to free the model slot. Do not wait or poll; results are delivered to this chat.',
      input: delegateWorkInputSchema,
      handler: dispatch,
    },
    {
      name: AssistantToolName.SessionSpawn,
      description:
        'Start a child session in projectId (default: current project) and return immediately. Optional role: readonly (default), plan, or build. For build, isolated: false shares the current workspace only in that same project. Otherwise false requests its main checkout. The default outside this workspace is true, starting a separate Git worktree from the target commit without pending edits. Cross-project writes and direct access outside the current workspace require one-time approval. Only pass material and attachments from this chat. Replies arrive here automatically.',
      input: spawn,
      handler({ projectId, title, expectedOutput, ...args }: z.output<typeof spawn>, ctx) {
        const targetProjectId = projectId ?? ctx.conversation.projectId;
        if (!targetProjectId)
          throw new AppError(ErrorCode.ValidationFailed, 'Specify a projectId for the child session');
        projects.getRecord(targetProjectId);
        return dispatch({ ...args, expected: expectedOutput ?? '给出有依据的清晰结论' }, ctx, {
          targetProjectId,
          title,
        });
      },
    },
  ];
}
