import { isDeepStrictEqual } from 'node:util';
import {
  TranscriptEntryKind as K,
  MCP_APP_CALL,
  MCP_APP_TOOLS,
  MCP_ASSISTANT_TOOL_PREFIX,
  MCP_CALL_ARG,
  MCP_SESSION_ARG,
  type TranscriptEntry,
} from '@aw/shared';
import { type OpencodeEvent, type OpencodeEventType, ToolCallStatus as S } from './opencode.events.ts';

export type AppToolEvent = Extract<OpencodeEvent, { type: typeof OpencodeEventType.Tool }>;
type Owner = { conversationId: string; sessionId: string };
export type AppCallRef = Owner & { callId: string };
export type VerifiedAppCall = AppCallRef & {
  /** 服务端已检查归属、权限、精确注册名和 schema。args 用于关联原生事件，input 是已校验的业务参数。 */
  name: string;
  args: Record<string, unknown>;
  input: Record<string, unknown>;
};

const wrapper = MCP_ASSISTANT_TOOL_PREFIX + MCP_APP_CALL;
const native = Symbol('nativeTool');
type Display = AppToolEvent & { [native]?: AppToolEvent };

/** 原生权限审核必须看到原生工具。符号仅在进程内转交，不接受来自模型的同名字段。 */
export const nativeToolCall = (event: Display) => event[native] ?? event;

type Call = {
  verified?: VerifiedAppCall | null;
  /** 仅授权通过、业务参数校验失败。不能用于执行、历史补发或构造成功回执。 */
  invalid?: Omit<VerifiedAppCall, 'input'>;
  running?: AppToolEvent;
  terminal?: AppToolEvent;
  displayed?: Display;
};
type Identity = Pick<AppToolEvent, 'tool' | 'input'>;
type Session = {
  owner: Owner;
  calls: Map<string, Call>;
  finished: Set<string>;
  history?: { events: Map<string, Identity | null>; ids: Set<string> };
};
const keyOf = ({ conversationId, sessionId }: Owner) => JSON.stringify([conversationId, sessionId]);

function start(source: AppToolEvent, identity: Identity): Display {
  const { output: _output, error: _error, ...event } = source;
  return { ...event, status: S.Running, ...identity, [native]: source };
}

function matches(event: AppToolEvent, call: Omit<VerifiedAppCall, 'input'>) {
  const { name, args, [MCP_SESSION_ARG]: sessionId, [MCP_CALL_ARG]: callId, ...rest } = event.input;
  return (
    name === call.name &&
    (sessionId === undefined || sessionId === call.sessionId) &&
    (callId === undefined || callId === call.callId) &&
    !Object.keys(rest).length &&
    isDeepStrictEqual(args, call.args)
  );
}

/**
 * 只负责应用侧展示与去重，不执行工具，不颁发权限，不改变模型协议。
 * 原生 SSE 与 MCP 接收顺序独立。等待服务端决定后再写入不可变的转录，同一调用只产生一对记录。
 */
export function createAppToolProjection({
  isDeferred,
  emit,
  history,
  historyInput,
}: {
  isDeferred(name: string): boolean;
  /** 由服务按当前 owner 提供有效历史的尾段。只在首次接收原生 app_call 时读取。 */
  history?(owner: Owner): readonly TranscriptEntry[];
  /** 只对缺失终态的已接收调用复用注册表的参数校验，不执行操作。 */
  historyInput?(name: string, args: Record<string, unknown>): Record<string, unknown> | undefined;
  emit(conversationId: string, event: AppToolEvent): void;
}) {
  const sessions = new Map<string, Session>();

  function prior(session: Session) {
    if (!history) return;
    if (!session.history) {
      const entries = new Map<string, Identity | null>();
      const ids = new Set<string>();
      for (const entry of history(session.owner)) {
        if (!entry.messageId || (entry.kind !== K.ToolCall && entry.kind !== K.ToolResult)) continue;
        const { tool, callId } = entry.data;
        if (
          !tool.startsWith(MCP_ASSISTANT_TOOL_PREFIX) ||
          (tool !== wrapper && !isDeferred(tool.slice(MCP_ASSISTANT_TOOL_PREFIX.length)))
        )
          continue;
        ids.add(callId);
        const key = JSON.stringify([entry.messageId, callId]);
        entries.set(key, entry.kind === K.ToolResult ? null : { tool, input: entry.data.input });
      }
      session.history = { events: entries, ids };
    }
    return session.history;
  }

  function binding({
    conversationId,
    sessionId,
    callId,
    name,
    args,
    input,
  }: Omit<VerifiedAppCall, 'args'> & { args: unknown }) {
    if (
      typeof name !== 'string' ||
      !/^[a-zA-Z][a-zA-Z0-9_]*$/.test(name) ||
      name === MCP_APP_CALL ||
      name === MCP_APP_TOOLS ||
      !isDeferred(name)
    )
      return null;
    if (
      [args, input].some(
        (value) =>
          !value ||
          Array.isArray(value) ||
          typeof value !== 'object' ||
          Object.hasOwn(value, MCP_CALL_ARG) ||
          Object.hasOwn(value, MCP_SESSION_ARG),
      )
    )
      return null;
    // 业务处理器可能修改入参。保存本次关联所需的 JSON 快照，不保留额外的会话信息。
    try {
      return JSON.parse(JSON.stringify({ conversationId, sessionId, callId, name, args, input })) as VerifiedAppCall;
    } catch {
      return null;
    }
  }

  function flush(owner: Owner, session: Session, call: Call) {
    const { verified, running, terminal } = call;
    if (verified === undefined) return;
    // running 的参数可能还不完整。终态也可能先到，或是断线后唯一补回来的事件。
    const source = running && (!verified || matches(running, verified)) ? running : terminal;
    if (!source) return;
    if (!call.displayed) {
      const accepted = verified && matches(source, verified);
      call.displayed = start(
        source,
        accepted
          ? { tool: MCP_ASSISTANT_TOOL_PREFIX + verified.name, input: verified.input }
          : { tool: wrapper, input: {} },
      );
      emit(owner.conversationId, call.displayed);
    }
    if (!terminal) return;
    const { tool, input, messageId, partId, callId } = call.displayed;
    const samePart = messageId === terminal.messageId && partId === terminal.partId;
    const linked =
      verified &&
      tool === MCP_ASSISTANT_TOOL_PREFIX + verified.name &&
      isDeepStrictEqual(input, verified.input) &&
      samePart &&
      matches(terminal, verified);
    session.calls.delete(callId);
    session.finished.add(callId);
    if (linked) {
      emit(owner.conversationId, { ...terminal, tool, input });
    } else {
      // 拒绝或身份不匹配时不把外层成功回执当成业务成功，也不传播无关结果。
      const invalid = call.invalid;
      emit(owner.conversationId, {
        ...call.displayed,
        status: S.Error,
        ...(samePart && terminal.status === S.Error && invalid && matches(terminal, invalid)
          ? { validationTool: MCP_ASSISTANT_TOOL_PREFIX + invalid.name }
          : {}),
        error: terminal.error ?? 'Application tool identity could not be verified',
      });
    }
  }

  function sessionFor(ref: AppCallRef) {
    const key = keyOf(ref);
    let session = sessions.get(key);
    if (!session) {
      session = {
        owner: { conversationId: ref.conversationId, sessionId: ref.sessionId },
        calls: new Map(),
        finished: new Set(),
      };
      sessions.set(key, session);
    }
    return session;
  }

  function update(ref: AppCallRef, change: (call: Call) => void, event?: AppToolEvent) {
    if (!ref.conversationId || !ref.sessionId || !ref.callId) return;
    const session = sessionFor(ref);
    if (session.finished.has(ref.callId)) return;
    const call = session.calls.get(ref.callId) ?? {};
    const recorded = event && prior(session)?.events.get(JSON.stringify([event.messageId, event.callId]));
    if (recorded === null) {
      session.calls.delete(ref.callId);
      session.finished.add(ref.callId);
      return;
    }
    if (event && recorded) {
      // 只补缺失的回执，不重发调用或恢复授权。等终态给出完整参数，避免把流式空参数误判成默认值。
      call.displayed ??= start(event, recorded);
      if (call.verified === undefined && event.status !== S.Running) {
        const name = recorded.tool.slice(MCP_ASSISTANT_TOOL_PREFIX.length);
        const saved = binding({ ...ref, name, args: event.input.args, input: recorded.input });
        // 旧记录的原样匹配不依赖新契约。缺省参数等差异只有按同一工具解析后与已存输入完全一致才接受。
        if (
          !saved ||
          (matches(event, saved) &&
            (isDeepStrictEqual(saved.args, saved.input) ||
              isDeepStrictEqual(historyInput?.(name, saved.args), saved.input)))
        )
          call.verified = saved;
      }
    }
    change(call);
    session.calls.set(ref.callId, call);
    flush(ref, session, call);
  }

  // 仅用于明确停止、撤权或失去运行时。正常 HTTP 返回后仍可能收到末尾 SSE。
  function stop(owner: Owner) {
    const session = sessions.get(keyOf(owner));
    if (!session) return;
    for (const [callId, call] of session.calls) {
      const source = call.running ?? call.terminal;
      if (!source || (!call.displayed && !call.terminal && call.verified === undefined)) {
        session.calls.delete(callId);
        session.finished.add(callId);
        continue;
      }
      if (call.verified === undefined) call.verified = null;
      call.terminal ??= { ...source, status: S.Error, error: 'Application tool call interrupted' };
      flush(owner, session, call);
    }
  }

  return {
    project(conversationId: string, event: AppToolEvent) {
      if (event.tool !== wrapper) return emit(conversationId, event);
      if (event.status === S.Pending) return;
      update(
        { conversationId, sessionId: event.sessionId, callId: event.callId },
        (call) => {
          if (event.status === S.Running) {
            if (!call.running || !call.displayed) call.running = event;
          } else call.terminal ??= event;
        },
        event,
      );
    },
    /** 原生事件可以迟于 MCP 请求。历史只用于阻止重新执行，不能从回放恢复权限。 */
    consumed(ref: AppCallRef): boolean {
      const session = sessionFor(ref);
      const pending = session.calls.get(ref.callId);
      if (session.finished.has(ref.callId) || pending?.verified !== undefined || pending?.displayed) return true;
      return prior(session)?.ids.has(ref.callId) ?? false;
    },
    verified(call: VerifiedAppCall) {
      update(call, (state) => {
        if (state.verified === undefined) state.verified = binding(call);
      });
    },
    rejected(ref: AppCallRef, invalid?: Pick<VerifiedAppCall, 'name' | 'args'>) {
      update(ref, (state) => {
        if (state.verified !== undefined) return;
        state.verified = null;
        if (invalid && isDeferred(invalid.name)) state.invalid = { ...ref, ...invalid };
      });
    },
    stop,
    close(owner: Owner) {
      stop(owner);
      sessions.delete(keyOf(owner));
    },
    clear() {
      for (const { owner } of sessions.values()) stop(owner);
      sessions.clear();
    },
  };
}
