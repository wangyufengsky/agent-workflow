import {
  AppError,
  type AssistantWorkspaceDTO,
  type DevelopmentAgentDTO,
  type DevelopmentDelivery,
  DevelopmentRole,
  ErrorCode,
} from '@aw/shared';
import type { SelectedCommand } from './assistant.commands.ts';
import type { Conversation, createAssistantRepo } from './assistant.repo.ts';

type Queued = ReturnType<ReturnType<typeof createAssistantRepo>['pendingMessages']>[number];

export type TurnOrigin =
  | { source: 'user'; command: SelectedCommand | undefined; delivery: DevelopmentDelivery | undefined }
  | { source: 'app' };

export type CheckoutFacts = Pick<AssistantWorkspaceDTO, 'id' | 'kind' | 'directory' | 'projectId' | 'trusted'> & {
  branch: string | null;
  head: string | null;
};

/** 只记录本轮的已核实起点。具体业务目标在调用业务服务时确定。 */
export function turnContext(
  c: Conversation,
  agent: DevelopmentAgentDTO | undefined,
  checkout: CheckoutFacts | undefined,
  origin: TurnOrigin,
  messages: readonly Queued[],
) {
  if (c.workspaceId !== (checkout?.id ?? null) || (checkout && (!agent || c.projectId !== checkout.projectId)))
    throw new AppError(ErrorCode.AssistantWorkspaceUnavailable, 'The conversation workspace has changed');
  if (origin.source === 'user' && origin.delivery && agent?.role !== DevelopmentRole.Build)
    throw new AppError(ErrorCode.ValidationFailed, 'Delivery requires a Build workspace');
  return {
    agent,
    checkout,
    mode: c.permissionMode,
    origin,
    updates: [...new Set(messages.map((message) => message.kind))],
  } as const;
}
export type TurnContext = ReturnType<typeof turnContext>;
