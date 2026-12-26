import { PermissionDecision } from '@aw/shared';
import { cacheUsage } from '@aw/shared/context';
import { z } from 'zod';

/** Internal events derived from opencode's global stream (12 §8); the only opencode events other modules see. */
export const OpencodeEventType = {
  /** A message started; parts carry no role, so consumers track it per message. */
  Message: 'message',
  /** A text or reasoning part was created or completed (`done`); `text` is the whole text so far. */
  Text: 'text',
  /** Streamed addition to a text or reasoning part. */
  TextDelta: 'text_delta',
  Tool: 'tool',
  StepFinished: 'step_finished',
  /**
   * opencode waits before retrying a failed model request: the model service cannot be reached, answers 5xx or limits
   * the rate. opencode 1.19.0 retries such requests until they succeed, without a session error (12 §8).
   */
  Retry: 'retry',
  /**
   * The model service sent nothing for opencode's `chunkTimeout` (5 minutes by default) in the middle of a reply, and
   * opencode is about to send the whole request again. Seen when the service holds back a long tool call until it is
   * complete (D217); waiting does not help, since the next try takes as long.
   */
  Stalled: 'stalled',
  /** opencode sends a model request (again, after a retry wait). */
  Busy: 'busy',
  Idle: 'idle',
  Deleted: 'deleted',
  Compacted: 'compacted',
  Error: 'error',
  PermissionAsked: 'permission_asked',
  PermissionReplied: 'permission_replied',
  /** The runtime went away (crash or restart): every session it hosted is gone. */
  RuntimeLost: 'runtime_lost',
} as const;
export type OpencodeEventType = (typeof OpencodeEventType)[keyof typeof OpencodeEventType];

export const ToolCallStatus = {
  Pending: 'pending',
  Running: 'running',
  Completed: 'completed',
  Error: 'error',
} as const;
export type ToolCallStatus = (typeof ToolCallStatus)[keyof typeof ToolCallStatus];

export type OpencodeError = { name: string; data: Record<string, unknown> };

/**
 * An opencode error as one line: its class and the model service's own message, e.g. `ContextOverflowError: Bad
 * Request: This model's maximum context length is 32768 tokens …` (D163); the class alone tells the user nothing.
 */
export function describeOpencodeError(error: OpencodeError | undefined): string {
  if (error === undefined) return 'session error';
  const { message } = error.data;
  return typeof message === 'string' && message !== '' ? `${error.name}: ${message}` : error.name;
}

const E = OpencodeEventType;

// 短期摘要会话结束后即删除，只能从步骤事件取回缓存和推理用量。旧事件没有时保留缺失。
const stepTokens = z.object({
  input: z.number(),
  output: z.number(),
  reasoning: z.number().optional(),
  cache: z.object({ read: z.number(), write: z.number() }).optional(),
});

/** opencode 1.19.0's retry message when its `chunkTimeout` passes without data from the model service. */
const SSE_READ_TIMED_OUT = 'SSE read timed out';

/** The session error opencode reports when a reply still generating is aborted. */
export { MESSAGE_ABORTED_ERROR } from '@aw/shared/context';
export const CONTEXT_OVERFLOW_ERROR = 'ContextOverflowError';
export type OpencodeEvent =
  | {
      type: typeof E.Message;
      sessionId: string;
      messageId: string;
      role: 'user' | 'assistant';
      parentMessageId?: string;
      bill?: { model: string; usage: ReturnType<typeof cacheUsage> };
    }
  | {
      type: typeof E.Text;
      sessionId: string;
      messageId: string;
      partId: string;
      kind: 'text' | 'reasoning';
      text: string;
      done: boolean;
    }
  | { type: typeof E.TextDelta; sessionId: string; messageId: string; partId: string; delta: string }
  | {
      type: typeof E.Tool;
      sessionId: string;
      messageId: string;
      partId: string;
      callId: string;
      tool: string;
      status: ToolCallStatus;
      input: Record<string, unknown>;
      output?: string;
      error?: string;
      /** 仅 AW 生成的参错标签，不是原生工具身份。 */
      validationTool?: string;
    }
  | {
      type: typeof E.StepFinished;
      reason?: string;
      sessionId: string;
      messageId: string;
      partId: string;
      tokens: z.infer<typeof stepTokens>;
      cost: number;
    }
  | { type: typeof E.Retry; sessionId: string; message: string | undefined }
  | { type: typeof E.Stalled; sessionId: string }
  | { type: typeof E.Busy; sessionId: string }
  | { type: typeof E.Deleted; sessionId: string }
  | { type: typeof E.Idle; sessionId: string }
  | { type: typeof E.Compacted; sessionId: string }
  /** `error` is opencode's error object (`{ name, data }`), absent when opencode gives none. */
  | { type: typeof E.Error; sessionId: string; error: OpencodeError | undefined }
  | {
      type: typeof E.PermissionAsked;
      sessionId: string;
      directory: string;
      permissionId: string;
      callId?: string;
      messageId?: string;
      permission: string;
      patterns: string[];
    }
  | { type: typeof E.PermissionReplied; sessionId: string; permissionId: string; reply: PermissionDecision }
  | { type: typeof E.RuntimeLost };

// Schemas of the opencode 1.19.0 events we consume (shapes recorded in 12 §8); everything else is ignored.
const partBase = { id: z.string(), sessionID: z.string(), messageID: z.string() };
const partSchema = z.discriminatedUnion('type', [
  z.object({
    ...partBase,
    type: z.enum(['text', 'reasoning']),
    ignored: z.boolean().optional(),
    synthetic: z.boolean().optional(),
    text: z.string(),
    time: z.object({ end: z.number().optional() }).optional(),
  }),
  z.object({
    ...partBase,
    type: z.literal('tool'),
    callID: z.string(),
    tool: z.string(),
    state: z.object({
      status: z.enum(ToolCallStatus),
      input: z.record(z.string(), z.unknown()),
      output: z.string().optional(),
      error: z.string().optional(),
    }),
  }),
  z.object({
    ...partBase,
    type: z.literal('step-finish'),
    reason: z.string().optional(),
    cost: z.number(),
    tokens: stepTokens,
  }),
]);
const HANDLED_PART_TYPES: ReadonlySet<string> = new Set(['text', 'reasoning', 'tool', 'step-finish']);

const payloadSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('permission.replied'),
    properties: z.object({ sessionID: z.string(), requestID: z.string(), reply: z.enum(PermissionDecision) }),
  }),
  z.object({
    type: z.literal('message.updated'),
    properties: z.object({
      sessionID: z.string(),
      info: z.discriminatedUnion('role', [
        z.object({ id: z.string(), role: z.literal('user'), parentID: z.string().optional() }),
        z.object({
          id: z.string(),
          role: z.literal('assistant'),
          parentID: z.string().optional(),
          time: z.object({ completed: z.number().optional() }).optional(),
          modelID: z.string().optional(),
          providerID: z.string().optional(),
          tokens: stepTokens.optional(),
          summary: z.boolean().optional(),
          error: z.unknown().optional(),
        }),
      ]),
    }),
  }),
  z.object({
    type: z.literal('message.part.updated'),
    properties: z.object({ part: z.looseObject({ type: z.string() }) }),
  }),
  z.object({
    type: z.literal('message.part.delta'),
    properties: z.object({
      sessionID: z.string(),
      messageID: z.string(),
      partID: z.string(),
      field: z.string(),
      delta: z.string(),
    }),
  }),
  z.object({
    type: z.literal('session.status'),
    properties: z.object({
      sessionID: z.string(),
      status: z.looseObject({ type: z.string(), message: z.string().optional() }),
    }),
  }),
  z.object({ type: z.literal('session.deleted'), properties: z.object({ info: z.object({ id: z.string() }) }) }),
  z.object({ type: z.literal('session.idle'), properties: z.object({ sessionID: z.string() }) }),
  z.object({ type: z.literal('session.compacted'), properties: z.object({ sessionID: z.string() }) }),
  z.object({
    type: z.literal('session.error'),
    properties: z.object({
      sessionID: z.string().optional(),
      error: z.object({ name: z.string(), data: z.record(z.string(), z.unknown()) }).optional(),
    }),
  }),
  z.object({
    type: z.literal('permission.asked'),
    properties: z.object({
      id: z.string(),
      sessionID: z.string(),
      permission: z.string(),
      patterns: z.array(z.string()),
      tool: z.object({ messageID: z.string(), callID: z.string().optional() }).optional(),
    }),
  }),
]);
const HANDLED_TYPES: ReadonlySet<string> = new Set([
  'message.updated',
  'message.part.updated',
  'message.part.delta',
  'session.status',
  'session.idle',
  'session.deleted',
  'session.compacted',
  'session.error',
  'permission.asked',
  'permission.replied',
]);

// Stream-level events (server.connected, heartbeats) carry no directory; instance events always do.
const globalEventSchema = z.object({
  directory: z.string().optional(),
  payload: z.looseObject({ type: z.string() }),
});

/** 同步结果与流式投递使用相同的可见性规则。 */
export function visiblePart(part: { ignored?: boolean | undefined; synthetic?: boolean | undefined }) {
  return !part.ignored && !part.synthetic;
}

function toPartEvent(raw: unknown): OpencodeEvent | undefined {
  const part = partSchema.parse(raw);
  const ids = { sessionId: part.sessionID, messageId: part.messageID, partId: part.id };
  switch (part.type) {
    case 'text':
    case 'reasoning':
      if (!visiblePart(part)) return undefined;
      return { type: E.Text, ...ids, kind: part.type, text: part.text, done: part.time?.end !== undefined };
    case 'tool':
      return {
        type: E.Tool,
        ...ids,
        callId: part.callID,
        tool: part.tool,
        status: part.state.status,
        input: part.state.input,
        ...(part.state.output === undefined ? {} : { output: part.state.output }),
        ...(part.state.error === undefined ? {} : { error: part.state.error }),
      };
    case 'step-finish':
      return {
        type: E.StepFinished,
        ...ids,
        ...(part.reason && { reason: part.reason }),
        tokens: part.tokens,
        cost: part.cost,
      };
  }
}

/**
 * Translates one event of opencode's global stream. Returns undefined for events we do not consume; a consumed
 * event that does not match its schema throws (opencode is pinned to 1.19.0, so that is a contract change).
 */
export function parseGlobalEvent(raw: unknown): OpencodeEvent | undefined {
  const { directory, payload } = globalEventSchema.parse(raw);
  if (!HANDLED_TYPES.has(payload.type)) return undefined;
  const event = payloadSchema.parse(payload);
  switch (event.type) {
    case 'permission.replied':
      return {
        type: E.PermissionReplied,
        sessionId: event.properties.sessionID,
        permissionId: event.properties.requestID,
        reply: event.properties.reply,
      };
    case 'message.updated': {
      const { info } = event.properties;
      // 每次模型调用的结束消息已有分项账单，不需要等下一轮或额外回查原生会话。
      const bill =
        info.role === 'assistant' &&
        info.time?.completed !== undefined &&
        !info.error &&
        !info.summary &&
        info.providerID &&
        info.modelID &&
        info.tokens?.cache
          ? {
              model: `${info.providerID}/${info.modelID}`,
              usage: cacheUsage(info.tokens.input, info.tokens.cache.read, info.tokens.cache.write),
            }
          : undefined;
      return {
        type: E.Message,
        sessionId: event.properties.sessionID,
        messageId: info.id,
        role: info.role,
        ...(info.parentID === undefined ? {} : { parentMessageId: info.parentID }),
        ...(bill && { bill }),
      };
    }
    case 'message.part.updated':
      return HANDLED_PART_TYPES.has(event.properties.part.type) ? toPartEvent(event.properties.part) : undefined;
    case 'message.part.delta': {
      const p = event.properties;
      if (p.field !== 'text') return undefined;
      return { type: E.TextDelta, sessionId: p.sessionID, messageId: p.messageID, partId: p.partID, delta: p.delta };
    }
    case 'session.status': {
      const { sessionID, status } = event.properties;
      if (status.type === 'busy') return { type: E.Busy, sessionId: sessionID };
      if (status.type !== 'retry') return undefined;
      if (status.message === SSE_READ_TIMED_OUT) return { type: E.Stalled, sessionId: sessionID };
      return { type: E.Retry, sessionId: sessionID, message: status.message };
    }
    case 'session.deleted':
      return { type: E.Deleted, sessionId: event.properties.info.id };
    case 'session.idle':
      return { type: E.Idle, sessionId: event.properties.sessionID };
    case 'session.compacted':
      return { type: E.Compacted, sessionId: event.properties.sessionID };
    case 'session.error': {
      const { sessionID, error } = event.properties;
      // Errors outside a session (e.g. provider auth at startup) concern no attempt.
      if (sessionID === undefined) return undefined;
      return { type: E.Error, sessionId: sessionID, error };
    }
    case 'permission.asked': {
      const p = event.properties;
      if (directory === undefined) throw new Error('permission.asked without a directory');
      return {
        type: E.PermissionAsked,
        sessionId: p.sessionID,
        directory,
        permissionId: p.id,
        ...(p.tool === undefined ? {} : { messageId: p.tool.messageID }),
        ...(p.tool?.callID === undefined ? {} : { callId: p.tool.callID }),
        permission: p.permission,
        patterns: p.patterns,
      };
    }
  }
}
