import { createServer } from 'node:http';
import {
  AssistantToolName,
  ErrorCode,
  MCP_ASSISTANT_TOOL_PREFIX,
  MCP_CALL_ARG,
  MCP_SESSION_ARG,
  MCP_TOOL_PREFIX,
} from '@aw/shared';
import type { Hooks, PluginInput } from '@opencode-ai/plugin';
import { describe, expect, it } from 'vitest';
import bridge from './agent-workflow-bridge.ts';

describe('agent-workflow-bridge 插件', () => {
  it('受管目录同时启用上下文压缩策略和本地 MCP、语言服务凭据隔离', async () => {
    const scope = createServer((req, res) => {
      const enabled = req.url === '/policy?directory=%2Frepo' && req.headers.authorization === 'Bearer fixture';
      res.end(JSON.stringify({ version: 2, enabled, accepted: req.url?.startsWith('/ready') }));
    });
    await new Promise<void>((resolve) => scope.listen(0, '127.0.0.1', resolve));
    try {
      const address = scope.address();
      if (!address || typeof address === 'string') throw new Error('Expected local context endpoint');
      const hooks = await bridge.server({ directory: '/repo' } as PluginInput, {
        contextApi: `http://127.0.0.1:${address.port}/`,
        contextToken: 'fixture',
      });
      const config = {
        compaction: { auto: true, prune: true },
        mcp: { local: { type: 'local' as const, command: ['fixture'] } },
        lsp: { sample: { command: ['fixture-lsp'] } },
      };
      await hooks.config?.(config);
      const isolated = { OPENCODE_CONFIG_CONTENT: '', OPENCODE_SERVER_PASSWORD: '' };
      expect(config).toMatchObject({
        compaction: { auto: false, prune: false },
        mcp: { local: { environment: isolated } },
        lsp: { sample: { env: isolated } },
      });
    } finally {
      scope.close();
    }
  });

  it('等待后拒绝同一轮原生与外部工具，其他会话不受影响', async () => {
    const hooks = await bridge.server({} as PluginInput);
    const before = hooks['tool.execute.before'];
    if (!before) throw new Error('Missing hook');
    const args = { args: { [MCP_CALL_ARG]: 'forged' } };
    const sessionID = 'session-wait';
    await before({ tool: MCP_ASSISTANT_TOOL_PREFIX + AssistantToolName.SessionWait, sessionID, callID: 'wait' }, args);
    expect(args.args[MCP_CALL_ARG]).toBe('wait');
    for (const tool of ['edit', 'bash', 'remote_send']) {
      await expect(before({ tool, sessionID, callID: 'other' }, { args: {} })).rejects.toThrow('Wait registered');
      await before({ tool, sessionID: 'other-session', callID: 'other' }, { args: {} });
    }
  });

  it('同批并发登记只有一次能进入工具', async () => {
    const hooks = await bridge.server({} as PluginInput);
    const before = hooks['tool.execute.before'];
    if (!before) throw new Error('Missing hook');
    const tool = MCP_ASSISTANT_TOOL_PREFIX + AssistantToolName.SessionWait;
    const results = await Promise.allSettled(
      ['a', 'b'].map((callID) => before({ tool, sessionID: 'session-wait', callID }, { args: {} })),
    );
    expect(results.map((item) => item.status).toSorted()).toEqual(['fulfilled', 'rejected']);
  });

  it.each([ErrorCode.AssistantSessionScope, ErrorCode.AssistantWaitCycle, ErrorCode.ValidationFailed])(
    '等待被 %s 拒绝才允许下一步更正，其他调用、未决或已登记不能放行',
    async (code) => {
      const hooks = await bridge.server({} as PluginInput);
      const before = hooks['tool.execute.before'];
      if (!before) throw new Error('Missing hook');
      const sessionID = 'session-wait';
      const tool = MCP_ASSISTANT_TOOL_PREFIX + AssistantToolName.SessionWait;
      const retry = (callID: string) => before({ tool, sessionID, callID }, { args: {} });
      type Messages = Parameters<NonNullable<Hooks['experimental.chat.messages.transform']>>[1]['messages'];
      const result = (callID: string, state: unknown) =>
        hooks['experimental.chat.messages.transform']?.(
          {},
          {
            messages: [
              { info: { sessionID, role: 'assistant' }, parts: [{ type: 'tool', sessionID, tool, callID, state }] },
            ] as unknown as Messages,
          },
        );
      const denial = { status: 'error', error: JSON.stringify({ code }) };
      await retry('first');
      await expect(retry('first')).rejects.toThrow('Wait registered');
      await result('other', denial);
      await expect(retry('second')).rejects.toThrow('Wait registered');
      await result('first', { status: 'error', error: 'Connection interrupted' });
      await expect(retry('second')).rejects.toThrow('Wait registered');
      await result('first', { status: 'error', error: '{"code":"INTERNAL_ERROR"}' });
      await expect(retry('second')).rejects.toThrow('Wait registered');
      await result('first', denial);
      await retry('second');
      await result('second', { status: 'completed', output: '{"waitId":"real"}' });
      await result('first', denial);
      await expect(retry('third')).rejects.toThrow('Wait registered');
    },
  );

  it('隔离外部服务进程环境，只给本项目的两套 MCP 工具原地注入会话 id', async () => {
    const hooks = await bridge.server({} as PluginInput);
    const local = { type: 'local' as const, command: ['fixture'], environment: { LANG: 'zh_CN' } };
    const language = { command: ['fixture-lsp'], env: { LANG: 'zh_CN' } };
    const remote = { type: 'remote' as const, url: 'http://127.0.0.1/', headers: { Authorization: 'fixture' } };
    await hooks.config?.({ mcp: { local, remote }, lsp: { sample: language } });
    for (const env of [local.environment, language.env])
      expect(env).toEqual({ LANG: 'zh_CN', OPENCODE_CONFIG_CONTENT: '', OPENCODE_SERVER_PASSWORD: '' });
    expect(remote.headers.Authorization).toBe('fixture');
    const before = hooks['tool.execute.before'];
    if (before === undefined) throw new Error('hook missing');
    const ours = { args: { summary: 'x' } };
    const assistant = { args: {} };
    for (const name of [
      AssistantToolName.DelegateWork,
      AssistantToolName.ReplySession,
      AssistantToolName.ContactSession,
      AssistantToolName.ManageSchedule,
      AssistantToolName.ReportSchedule,
      AssistantToolName.CancelSessionWork,
    ]) {
      const delegate = { args: { [MCP_CALL_ARG]: 'forged', [MCP_SESSION_ARG]: 'forged' } };
      await before({ tool: MCP_ASSISTANT_TOOL_PREFIX + name, sessionID: 'ses_2', callID: 'call_3' }, delegate);
      expect(delegate.args).toEqual({ [MCP_SESSION_ARG]: 'ses_2', [MCP_CALL_ARG]: 'call_3' });
    }
    const native = { args: { command: 'ls' } };
    await before({ tool: `${MCP_TOOL_PREFIX}submit_result`, sessionID: 'ses_1', callID: 'c1' }, ours);
    await before({ tool: `${MCP_ASSISTANT_TOOL_PREFIX}projects_list`, sessionID: 'ses_2', callID: 'c2' }, assistant);
    await before({ tool: 'bash', sessionID: 'ses_1', callID: 'c3' }, native);
    expect(ours.args).toEqual({ summary: 'x', [MCP_SESSION_ARG]: 'ses_1' });
    expect(assistant.args).toEqual({ [MCP_SESSION_ARG]: 'ses_2' });
    expect(native.args).toEqual({ command: 'ls' });
  });
});
