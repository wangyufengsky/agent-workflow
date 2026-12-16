import {
  AppError,
  assistantInputSchema,
  assistantToolName,
  createTaskOp,
  ErrorCode,
  type ErrorInfo,
  isAssistantCallable,
  MCP_CALL_ARG,
  MCP_SESSION_ARG,
  OperationRisk,
  AssistantToolName as Tool,
} from '@aw/shared';
import { type CallToolResult, type Tool as McpTool, ToolSchema } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import type { McpTools } from '../../core/http/mcp-endpoint.ts';
import type { Logger } from '../../core/logger.ts';
import type { OperationImpl } from '../../core/operations/operations.ts';
import type { Confirmations } from './assistant.confirmations.ts';
import { assistantOperationPolicy } from './assistant.operation-risk.ts';
import type { Conversation } from './assistant.repo.ts';
import { assistantTaskInputSchema } from './assistant.task-input.ts';

export type AssistantToolContext = {
  conversation: Conversation;
  callId?: string | undefined;
  signal?: AbortSignal | undefined;
};

/** One tool of the assistant MCP (15 §3): generated from an operation, or one of the assistant's own. */
export type AssistantTool = {
  name: string;
  changesState?(input: Record<string, unknown>): boolean;
  /** English, for the model. */
  description: string;
  invalidInputHint?: string;
  input: z.ZodType<Record<string, unknown>>;
  handler(input: Record<string, unknown>, ctx: AssistantToolContext): unknown | Promise<unknown>;
};

const actions = new Set<string>([
  Tool.ContactSession,
  Tool.ReplySession,
  Tool.CancelSessionWork,
  Tool.ReportSchedule,
  Tool.SessionWait,
  Tool.DelegateWork,
  Tool.CreateDocx,
  Tool.CreateXlsx,
  Tool.EditXlsx,
  Tool.ReviseDocx,
  Tool.ExportDeck,
  Tool.SuggestDevelopment,
]);
const RISK_NOTE: Record<OperationRisk, string> = {
  [OperationRisk.Read]: '',
  [OperationRisk.Write]: " Changes the app under the conversation's approval mode.",
  [OperationRisk.Critical]: ' May be difficult to undo. Follows the approval mode within the authorized scope.',
};

export type OperationToolDeps = {
  dispatch: Confirmations['dispatch'];
  /**
   * Operations whose outcome arrives later as a message (a knowledge question, 18 §4a): what the tool returns
   * instead of the output. Their navigation card is recorded at once, so the user can follow the work meanwhile.
   */
  deferred: ReadonlyMap<string, (conversationId: string, output: unknown) => unknown>;
  /**
   * Checks of an operation's input that run before the call runs or waits for a confirmation, so the card never offers
   * what would be refused: the attachments the calling conversation may pass on (30 §2.2), the directory a project is
   * added from (D153).
   */
  prechecks: ReadonlyMap<string, (conversationId: string, input: Record<string, unknown>) => void | Promise<void>>;
  /**
   * Fills in what an operation would otherwise default, so the confirmation card shows it and the call runs with what
   * the user approved: the branch a task starts from (D215).
   */
  completions: ReadonlyMap<string, (input: Record<string, unknown>) => Record<string, unknown>>;
};

/**
 * Tools from the operation registry (15 §3): every operation exposed to the assistant whose required input it may
 * give, named `domain_action`, with its credential and omitted fields left out. Each call is dispatched under the current conversation’s approval mode.
 */
export function operationTools(impls: readonly OperationImpl[], deps: OperationToolDeps): AssistantTool[] {
  return impls
    .filter((impl) => isAssistantCallable(impl.contract))
    .map((impl) => {
      const { contract } = impl;
      return {
        name: assistantToolName(contract.id),
        changesState: (input) => assistantOperationPolicy(contract, input).risk !== OperationRisk.Read,
        description:
          `${contract.description}.${RISK_NOTE[assistantOperationPolicy(contract, {}).risk]}` +
          (contract.id === createTaskOp.id
            ? ' For a named Java module or IDEA compound read projects_modules and pass functionalTest with moduleSelection or compoundSelection, target, writes and caseAttachmentIds. For a compound copy the catalog compoundId (its id), fingerprint and targetServiceId; scope non-primary writes to their serviceId. Omit workflowId to select the built-in functional test directly. Put expected behavior in requirement. The conversation approval mode applies to each test scope.'
            : ''),
        input: contract.id === createTaskOp.id ? assistantTaskInputSchema : assistantInputSchema(contract),
        async handler(given, { conversation }) {
          const input = deps.completions.get(contract.id)?.(given) ?? given;
          await deps.prechecks.get(contract.id)?.(conversation.id, input);
          return deps.dispatch(conversation.id, contract.id, input, deps.deferred.get(contract.id));
        },
      } satisfies AssistantTool;
    });
}

const COMMON_HINTS: Partial<Record<ErrorCode, string>> = {
  [ErrorCode.BrowserNotOpen]:
    'Ask the user to open their task preview in the desktop app. Do not substitute an AI-owned tab or the most recent task.',
  [ErrorCode.BrowserSiteNotAllowed]: 'The website rules do not allow this address. Do not bypass the rules.',
  [ErrorCode.BrowserLoginRequired]:
    'Ask the user to log in under Settings > Websites, then read the address again. Never ask for or enter credentials.',
  [ErrorCode.BrowserReadFailed]: 'Explain the page load failure to the user using details.reason.',
  [ErrorCode.ProjectPathNoGit]:
    'The directory is not under Git yet. Offer to put it under Git and add it with projects_initGit (same repoPath); the confirmation card shows the user what the first commit takes. projects_previewGitInit tells you that beforehand, for example to warn about large files.',
  [ErrorCode.ValidationFailed]: 'Fix the arguments listed in details.issues and call the tool again.',
  [ErrorCode.McpConversationUnresolved]:
    'This session is not an assistant conversation of agent-workflow; do not call these tools.',
  [ErrorCode.McpToolNotAllowed]: 'Respect the permission decision and available scope.',
  [ErrorCode.CredentialLocked]:
    'Tokens and database passwords are protected by the master password, not entered since the app started. Tell the user to enter it in the bar at the top of the window, then try again.',
};

function toolResult(output: unknown): CallToolResult {
  const isObject = typeof output === 'object' && output !== null && !Array.isArray(output);
  // Operations without output (204) still answer the model with something to read.
  const body = output === undefined ? { done: true } : output;
  return {
    content: [{ type: 'text', text: JSON.stringify(body) }],
    ...(isObject ? { structuredContent: Object.fromEntries(Object.entries(output)) } : {}),
  };
}

function errorResult(info: ErrorInfo, hint: string | undefined): CallToolResult {
  return {
    isError: true,
    content: [{ type: 'text', text: JSON.stringify({ ...info, ...(hint === undefined ? {} : { hint }) }) }],
  };
}

/**
 * `tools/list` and `tools/call` of the assistant MCP: attribution to the calling conversation by the injected
 * session id (12 §3), the role check, input validation and error mapping (12 §5), in that order.
 */
export function createAssistantToolRegistry(
  tools: readonly AssistantTool[],
  deps: {
    log: Logger;
    findBySession(sessionId: string): Conversation | undefined;
    mayUseTool(c: Conversation, name: string): boolean;
    noteEffect?(id: string, name: string): void;
  },
): McpTools & { permits(name: string): boolean; permittedTools(sessionId: string): string[] } {
  const { log } = deps;

  function resolveConversation(sessionId: unknown): Conversation {
    const conversation = typeof sessionId === 'string' ? deps.findBySession(sessionId) : undefined;
    if (conversation === undefined) {
      throw new AppError(ErrorCode.McpConversationUnresolved, 'No assistant conversation for this session', {
        sessionId,
      });
    }
    return conversation;
  }

  return {
    permittedTools(sessionId) {
      const c = resolveConversation(sessionId);
      return tools.filter((tool) => deps.mayUseTool(c, tool.name)).map((tool) => tool.name);
    },
    permits: (name) => tools.some((tool) => tool.name === name),
    list: (): McpTool[] =>
      tools.map((t) =>
        ToolSchema.parse({
          name: t.name,
          description: t.description,
          inputSchema: z.toJSONSchema(t.input, { io: 'input', unrepresentable: 'any' }),
        }),
      ),

    async call(name, args, signal) {
      const tool = tools.find((t) => t.name === name);
      if (tool === undefined) {
        return errorResult({ code: ErrorCode.NotFound, message: `Unknown tool ${name}` }, undefined);
      }
      const { [MCP_SESSION_ARG]: sessionId, [MCP_CALL_ARG]: callId, ...rest } = args;
      try {
        const conversation = resolveConversation(sessionId);
        if (!deps.mayUseTool(conversation, name))
          throw new AppError(ErrorCode.McpToolNotAllowed, 'This development role cannot call this tool', { name });
        const parsed = tool.input.safeParse(rest);
        if (!parsed.success) {
          throw new AppError(ErrorCode.ValidationFailed, 'Tool arguments are invalid', { issues: parsed.error.issues });
        }
        const output = await tool.handler(parsed.data, {
          conversation,
          signal,
          callId: typeof callId === 'string' ? callId : undefined,
        });
        if (tool.changesState?.(parsed.data) ?? actions.has(name)) deps.noteEffect?.(conversation.id, name);
        log.info({ tool: name, conversationId: conversation.id }, 'assistant tool called');
        return toolResult(output);
      } catch (err) {
        if (err instanceof AppError) {
          log.info({ tool: name, code: err.code }, 'assistant tool failed');
          const hint = err.code === ErrorCode.ValidationFailed ? tool.invalidInputHint : undefined;
          return errorResult(err.toInfo(), hint ?? COMMON_HINTS[err.code]);
        }
        log.error({ err, tool: name }, 'assistant tool crashed');
        return errorResult({ code: ErrorCode.InternalError, message: 'Internal error' }, undefined);
      }
    },
  };
}
