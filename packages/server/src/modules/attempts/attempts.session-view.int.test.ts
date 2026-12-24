import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TranscriptEntryKind as K, MCP_APP_CALL, MCP_ASSISTANT_TOOL_PREFIX, type TranscriptEntry } from '@aw/shared';
import { expect, it } from 'vitest';
import { systemClock } from '../../core/clock.ts';
import {
  createAppToolProjection,
  OpencodeEventType as E,
  parseGlobalEvent,
  ToolCallStatus as S,
} from '../opencode/index.ts';
import { createSessionView } from './attempts.session-view.ts';
import { createTranscriptStore } from './attempts.transcript.ts';

it('应用转录、分页和重开文件显示已核实业务名，权限审查仍读取原生调用', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tool-projection-'));
  const streamed: TranscriptEntry[] = [];
  const open = () =>
    createTranscriptStore({
      clock: systemClock,
      fileOf: ({ id }) => join(dir, `${id}.jsonl`),
      onAppend: (_owner, entries) => streamed.push(...entries),
    });
  const subject = { id: 'assistant' };
  const view = createSessionView();
  const name = 'gitReviews_get';
  const full = MCP_ASSISTANT_TOOL_PREFIX + name;
  const wrapper = MCP_ASSISTANT_TOOL_PREFIX + MCP_APP_CALL;
  const native = { sessionId: 'session', callId: 'call' };
  const args = { reviewId: 'review' };
  const resume = (current = createSessionView()) => {
    const store = open();
    return createAppToolProjection({
      history: ({ conversationId, sessionId }) => {
        if (conversationId !== subject.id || sessionId !== native.sessionId) throw new Error('Unexpected owner');
        return store.read({ id: conversationId }, 0, true).entries;
      },
      isDeferred: (tool) => tool === name,
      emit: (id, event) => {
        const entries = current.toEntries(event);
        for (const entry of entries) entry.messageId = event.messageId;
        store.append({ id }, entries);
      },
    });
  };
  let projection = resume(view);
  const receive = (status: 'running' | 'completed') => {
    const part = {
      type: 'tool',
      id: 'part',
      sessionID: native.sessionId,
      callID: native.callId,
      messageID: 'message',
      tool: wrapper,
      state: {
        status,
        input: { name, args },
        ...(status === S.Completed && { output: '{"id":"review"}' }),
      },
    };
    const event = parseGlobalEvent({ payload: { type: 'message.part.updated', properties: { part } } });
    if (event?.type !== E.Tool) throw new Error('No native event');
    projection.project(subject.id, event);
  };
  const request = view.permissionCall(native.callId, systemClock, new AbortController().signal);
  receive(S.Running);
  expect(streamed).toEqual([]);
  projection.verified({ conversationId: subject.id, ...native, name, args, input: args });
  expect(await request).toMatchObject({ ...native, tool: wrapper, input: { name, args } });
  // 第一次重启只剩已经登记的调用，第二次重启同时有原回执。均不重新登记或执行工具。
  projection = resume();
  receive(S.Completed);
  projection = resume();
  receive(S.Running);
  receive(S.Completed);
  projection.close({ conversationId: subject.id, sessionId: native.sessionId });
  expect(streamed).toMatchObject([
    { seq: 1, messageId: 'message', kind: K.ToolCall, data: { callId: 'call', tool: full, input: args } },
    {
      seq: 2,
      messageId: 'message',
      kind: K.ToolResult,
      data: { callId: 'call', tool: full, status: S.Completed, output: '{"id":"review"}' },
    },
  ]);
  expect(open().read(subject, 0, true).entries).toEqual(streamed);
  expect(open().read(subject, 1, true).entries).toEqual(streamed.slice(1));
  expect(JSON.stringify(streamed)).not.toContain(wrapper);
});
