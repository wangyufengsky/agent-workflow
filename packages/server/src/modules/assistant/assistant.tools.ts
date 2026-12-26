import {
  AppError,
  AssistantToolName,
  assistantOperationInput,
  assistantToolName,
  type BuiltinSkillDTO,
  createTaskOp,
  ErrorCode,
  type ErrorInfo,
  isAssistantCallable,
  MCP_APP_CALL,
  MCP_APP_TOOLS,
  MCP_CALL_ARG,
  MCP_SESSION_ARG,
  OperationRisk,
} from '@aw/shared';
import { type CallToolResult, type Tool, ToolSchema } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import type { McpTools } from '../../core/http/mcp-endpoint.ts';
import type { Logger } from '../../core/logger.ts';
import type { OperationImpl } from '../../core/operations/operations.ts';
import { compareToolName } from '../../core/tool-definition.ts';
import type { AppCallRef, VerifiedAppCall } from '../opencode/index.ts';
import { appCallInput, appEntries, discover, hasCallMetadata, invalidArguments } from './assistant.app-tools.ts';
import type { Confirmations } from './assistant.confirmations.ts';
import { assistantOperationPolicy } from './assistant.operation-risk.ts';
import type { Conversation } from './assistant.repo.ts';
import { createToolGuides, isDeferred, TOOL_GUIDE_MAX_BYTES } from './assistant.tool-guides.ts';

export type AssistantToolContext = {
  conversation: Conversation;
  callId?: string | undefined;
  signal?: AbortSignal | undefined;
};

/** One tool of the assistant MCP (15 §3): generated from an operation, or one of the assistant's own. */
export type AssistantTool = {
  name: string;
  /** English, for the model. */
  description: string;
  input: z.ZodType<Record<string, unknown>>;
  handler(input: Record<string, unknown>, ctx: AssistantToolContext): unknown | Promise<unknown>;
};

const RISK_NOTE: Record<OperationRisk, string> = {
  [OperationRisk.Read]: '',
  [OperationRisk.Write]: " Changes the app under the conversation's approval mode.",
  [OperationRisk.Critical]: ' May be difficult to undo. Follows the approval mode within the authorized scope.',
};

const TASK_CREATION_NOTE =
  ' For a named Java module or IDEA compound read projects_modules and pass functionalTest with moduleSelection or compoundSelection, target, writes and caseAttachmentIds.' +
  ' For a compound copy the catalog compoundId (its id), fingerprint and targetServiceId; scope non-primary writes to their serviceId.' +
  ' Omit workflowId to select the built-in functional test directly.' +
  ' If the user specifies verbatim text, copy it exactly into requirement. For this case omit requirements on functional tests because the app appends them to the text. Keep the scope in functionalTest.' +
  ' In full mode a local functional test can start immediately, so ask in chat before calling if the user requires prior approval.' +
  ' In ask and assisted modes, for a requested test with clear scope, call tasks_create to show the confirmation card as the only confirmation step, without a separate chat question.' +
  ' It creates no task before approval.';

export type OperationToolDeps = {
  scopeInput(conversation: Conversation, operationId: string, input: Record<string, unknown>): Record<string, unknown>;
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
        description:
          `${contract.description}.${RISK_NOTE[assistantOperationPolicy(contract, {}).risk]}` +
          (contract.id === createTaskOp.id ? TASK_CREATION_NOTE : ''),
        input: assistantOperationInput(contract),
        async handler(given, { conversation, signal }) {
          const scoped = deps.scopeInput(conversation, contract.id, given);
          const input = deps.completions.get(contract.id)?.(scoped) ?? scoped;
          await deps.prechecks.get(contract.id)?.(conversation.id, input);
          return deps.dispatch(conversation.id, contract.id, input, deps.deferred.get(contract.id), undefined, signal);
        },
      } satisfies AssistantTool;
    });
}

const COMMON_HINTS: Partial<Record<ErrorCode, string>> = {
  [ErrorCode.BrowserNotOpen]:
    'No preview or built-in browser tab is currently open, or the user has taken manual control. Call browser_open with an http(s) URL to open a page in the built-in browser, or wait if the user took control.',
  [ErrorCode.BrowserSiteNotAllowed]: 'The website rules do not allow this address. Do not bypass the rules.',
  [ErrorCode.BrowserLoginRequired]:
    'Ask the user to log in under Settings > Websites, then read the address again. Never ask for or enter credentials.',
  [ErrorCode.BrowserReadFailed]: 'Explain the page load failure to the user using details.reason.',
  [ErrorCode.ProjectPathNoGit]:
    'The directory is not under Git yet. Offer to put it under Git and add it with projects_initGit (same repoPath); the confirmation card shows the user what the first commit takes. projects_previewGitInit tells you that beforehand, for example to warn about large files.',
  [ErrorCode.ValidationFailed]: 'Fix the arguments listed in details.issues and call the tool again.',
  [ErrorCode.McpConversationUnresolved]:
    'This session is not an assistant conversation of agent-workflow; do not call these tools.',
  [ErrorCode.RequirementsNotEditable]: 'The checklist cannot be saved as requested. Present the draft in chat.',
  [ErrorCode.McpToolNotAllowed]: 'Respect the permission decision and available scope.',
  [ErrorCode.CredentialLocked]:
    'Tokens and database passwords are protected by the master password, not entered since the app started. Tell the user to enter it in the bar at the top of the window, then try again.',
};

export const ASSISTANT_MCP_IMAGES = Symbol('assistant-mcp-images');
export type AssistantToolImage = { data: string; mimeType: string };

function toolResult(output: unknown): CallToolResult {
  const isObject = typeof output === 'object' && output !== null && !Array.isArray(output);
  const rawImages = isObject ? (output as Record<symbol, unknown>)[ASSISTANT_MCP_IMAGES] : undefined;
  const images = Array.isArray(rawImages)
    ? (rawImages as AssistantToolImage[]).map((image) => ({
        type: 'image' as const,
        data: image.data,
        mimeType: image.mimeType,
      }))
    : [];
  // Operations without output (204) still answer the model with something to read.
  const body = output === undefined ? { done: true } : output;
  return {
    content: [{ type: 'text', text: JSON.stringify(body) }, ...images],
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
  entries: readonly AssistantTool[],
  deps: {
    log: Logger;
    findBySession(sessionId: string): Conversation | undefined;
    builtin(): readonly BuiltinSkillDTO[];
    recordOf(id: string): Conversation;
    toolScope(c: Conversation, active: boolean): (name: string) => boolean;
    acceptToolInput(c: Conversation): void;
    rejectAppCall(ref: AppCallRef, invalid?: Pick<VerifiedAppCall, 'name' | 'args'>): void;
    executeAppCall(call: VerifiedAppCall, run: () => Promise<unknown>): Promise<unknown>;
  },
): McpTools & {
  permits(name: string): boolean;
  catalog(): readonly Tool[];
  historyInput(name: string, args: Record<string, unknown>): Record<string, unknown> | undefined;
  preload(conversation: Conversation, name: string, maxBytes: number): string;
  visible(conversationId?: string): readonly Tool[];
} {
  const { log } = deps;
  const tools = entries.toSorted(compareToolName);
  const business = new Map(tools.map((t) => [t.name, t]));
  const wrappers = new Set<string>(appEntries.map((t) => t.name));
  if (business.size !== tools.length || tools.some((t) => wrappers.has(t.name)))
    throw new Error('Duplicate assistant tool');
  const direct = new Set(
    tools.filter((t) => !isDeferred(t.name) && t.name !== AssistantToolName.DelegateWork).map((t) => t.name),
  );

  // 首次需要定义时生成。同一注册表的公开 schema 只生成一次，不随对话或工具调用改变。
  const definitions = new Map<string, Tool>();
  function definition(t: Pick<AssistantTool, 'name' | 'description' | 'input'>): Tool {
    const cached = definitions.get(t.name);
    if (cached) return cached;
    const result = ToolSchema.parse({
      name: t.name,
      description: t.description,
      inputSchema: z.toJSONSchema(t.input, { io: 'input', unrepresentable: 'any' }),
    });
    definitions.set(t.name, result);
    return result;
  }
  let guides: ReturnType<typeof createToolGuides> | undefined;
  const catalog = () => tools.map(definition);
  const advertised = [...tools.filter((t) => direct.has(t.name)), ...appEntries].sort(compareToolName);
  const unavailable = () => new AppError(ErrorCode.McpToolNotAllowed, 'Application tool or guide is unavailable');

  function resolveConversation(sessionId: unknown): Conversation {
    const conversation = typeof sessionId === 'string' ? deps.findBySession(sessionId) : undefined;
    if (conversation === undefined) {
      throw new AppError(ErrorCode.McpConversationUnresolved, 'No assistant conversation for this session', {
        sessionId,
      });
    }
    return conversation;
  }

  function discoverFor(mayUse: (name: string) => boolean, input: Record<string, unknown>, preloadBytes?: number) {
    guides ??= createToolGuides(catalog(), deps.builtin());
    const visible = new Set(
      tools.filter((t) => t.name !== AssistantToolName.DelegateWork && mayUse(t.name)).map((t) => t.name),
    );
    return discover(guides, input, {
      visible,
      direct,
      maxBytes: preloadBytes ?? TOOL_GUIDE_MAX_BYTES,
      preload: preloadBytes !== undefined,
    });
  }
  return {
    catalog,
    historyInput(name, args) {
      if (!isDeferred(name) || hasCallMetadata(args)) return;
      return business.get(name)?.input.safeParse(args).data;
    },
    preload(conversation, name, maxBytes) {
      // 手选内置方法也从当前权限的目录取，不能经 user_skill 取得未裁剪的原文。
      const result = discoverFor(deps.toolScope(conversation, true), { action: 'describe', query: name }, maxBytes);
      return JSON.stringify(result);
    },
    permits: (name) => direct.has(name) || wrappers.has(name),
    list: () => advertised.map(definition),
    visible(id) {
      if (!id) return advertised.map(definition);
      const mayUse = deps.toolScope(deps.recordOf(id), false);
      return advertised.filter((t) => mayUse(t.name)).map(definition);
    },

    async call(entry, args, signal) {
      if (!business.has(entry) && !wrappers.has(entry))
        return errorResult({ code: ErrorCode.NotFound, message: `Unknown tool ${entry}` }, undefined);
      const { [MCP_SESSION_ARG]: sessionId, [MCP_CALL_ARG]: callId, ...rest } = args;
      let name = entry;
      let ref: AppCallRef | undefined;
      let accepted = false;
      let invalid: Pick<VerifiedAppCall, 'name' | 'args'> | undefined;
      try {
        const conversation = resolveConversation(sessionId);
        if (entry === MCP_APP_CALL) {
          if (typeof callId !== 'string' || !callId || typeof sessionId !== 'string')
            throw new AppError(ErrorCode.McpConversationUnresolved, 'Missing native call identity');
          ref = { conversationId: conversation.id, sessionId, callId };
        }
        const mayUse = deps.toolScope(conversation, wrappers.has(entry) || !!conversation.workspaceId);
        if (!mayUse(entry)) throw unavailable();
        signal?.throwIfAborted();
        if (entry === MCP_APP_TOOLS) {
          const result = discoverFor(mayUse, rest);
          log.info({ tool: entry, conversationId: conversation.id }, 'assistant tool called');
          return toolResult(result);
        }
        let given = rest;
        if (ref) {
          const outer = appCallInput.safeParse(rest);
          if (!outer.success) throw invalidArguments(outer.error);
          const target = outer.data.name;
          if (!business.has(target) || !mayUse(target)) throw unavailable();
          if (direct.has(target))
            throw new AppError(ErrorCode.McpToolNotAllowed, 'Use the advertised direct tool instead of app_call');
          if (!isDeferred(target)) throw unavailable();
          given = outer.data.args;
          if (hasCallMetadata(given)) throw new AppError(ErrorCode.McpToolNotAllowed, 'Unsupported call metadata');
          name = target;
        } else if (isDeferred(entry)) throw unavailable();
        const tool = business.get(name);
        if (!tool) throw unavailable();
        const parsed = tool.input.safeParse(given);
        if (!parsed.success) {
          if (ref) invalid = { name, args: given };
          throw invalidArguments(parsed.error, ref ? definition(tool) : undefined);
        }
        const invoke = async () => {
          signal?.throwIfAborted();
          deps.acceptToolInput(conversation);
          return tool.handler(parsed.data, {
            conversation,
            signal,
            callId: typeof callId === 'string' ? callId : undefined,
          });
        };
        // 注册同步检查原生调用身份。同一次业务请求的重放也已验明，须返回相同的结果或参数错误。
        const result = ref ? deps.executeAppCall({ ...ref, name, args: given, input: parsed.data }, invoke) : invoke();
        accepted = true;
        const output = await result;
        log.info({ tool: name, conversationId: conversation.id }, 'assistant tool called');
        return toolResult(output);
      } catch (err) {
        if (ref && !accepted) deps.rejectAppCall(ref, invalid);
        if (signal?.aborted) throw err;
        if (err instanceof AppError) {
          log.info({ tool: name, code: err.code }, 'assistant tool failed');
          // 目标消歧、业务约束也可能在首层 Zod 通过后报参错。只能附加已通过本轮授权的公开定义。
          const info = err.toInfo();
          const tool = ref && accepted && err.code === ErrorCode.ValidationFailed ? business.get(name) : undefined;
          if (tool)
            return errorResult(
              { ...info, details: { ...info.details, inputSchema: definition(tool).inputSchema } },
              COMMON_HINTS[err.code],
            );
          return errorResult(info, COMMON_HINTS[err.code]);
        }
        log.error({ err, tool: name }, 'assistant tool crashed');
        return errorResult({ code: ErrorCode.InternalError, message: 'Internal error' }, undefined);
      }
    },
  };
}
