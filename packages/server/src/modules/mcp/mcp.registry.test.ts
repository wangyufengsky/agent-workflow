import {
  type AttemptDTO,
  AttemptKind,
  AttemptStatus,
  type BrowserTestSubmitTool,
  ErrorCode,
  FUNCTIONAL_TEST_NODE,
  MCP_SESSION_ARG,
  McpToolName,
  OPENCODE_AGENT_NAME,
  SessionAgent,
} from '@aw/shared';
import { pino } from 'pino';
import { expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createToolRegistry, defineMcpTool, MCP_IMAGES, type McpImage } from './mcp.registry.ts';

const execute: AttemptDTO = {
  id: 'a',
  kind: AttemptKind.Execute,
  status: AttemptStatus.Running,
  taskId: 't',
  nodeId: 'n',
  seq: 1,
  model: null,
  nudges: 0,
  error: null,
  progress: null,
  queuePosition: null,
  startedAt: 0,
  endedAt: null,
  directory: 'fixture',
  opencodeSessionId: 'session',
  tokensInput: null,
  tokensOutput: null,
  cost: null,
};
const auth = { [MCP_SESSION_ARG]: 'session' };
const names = [
  McpToolName.GetTaskContext,
  McpToolName.GetTaskDiff,
  McpToolName.TestCaseSave,
  McpToolName.BrowserSubmitReport,
  McpToolName.SubmitResult,
  McpToolName.SubmitAnswer,
];
function fixture() {
  const agent = vi.fn<() => string | undefined>();
  const phase = vi.fn<() => string | undefined>();
  const browser = vi.fn<() => BrowserTestSubmitTool | undefined>();
  const find = vi.fn(() => execute);
  const handle = vi.fn((): { ok: boolean; [MCP_IMAGES]?: McpImage[] } => ({ ok: true }));
  const definitions = names.map((name) =>
    defineMcpTool({
      name,
      description: name,
      allowedKinds: [name === McpToolName.SubmitAnswer ? AttemptKind.Research : AttemptKind.Execute],
      input: z.object({}).strict(),
      output: z.object({ ok: z.boolean() }),
      handler: handle,
      hints: { [ErrorCode.ValidationFailed]: 'Invalid fixture input' },
    }),
  );
  const registry = createToolRegistry(
    definitions,
    { liveAgentOf: agent, findLatestBySession: find },
    pino({ level: 'silent' }),
    browser,
    () => ({ next: 'Check the step' }),
    phase,
  );
  return { registry, phase, agent, browser, find, handle };
}

it('启动前按将运行的角色过滤，批量查询只读一次节点；实际调用按最新身份重新校验', async () => {
  const { registry, agent, phase, browser, handle } = fixture();
  const analyst = OPENCODE_AGENT_NAME[SessionAgent.DatabaseAnalyst];
  const hidden = registry.hidden(execute, analyst);
  expect(registry.list().map(({ name }) => name)).toEqual(names);
  expect(registry.info().map(({ name }) => name)).toEqual(names);
  expect(phase).toHaveBeenCalledTimes(1);
  expect(browser).toHaveBeenCalledTimes(1);
  expect(agent).not.toHaveBeenCalled();
  expect(hidden.has(McpToolName.GetTaskDiff)).toBe(true);
  expect(hidden.has(McpToolName.GetTaskContext)).toBe(false);
  expect(registry.permits(McpToolName.GetTaskDiff, execute)).toBe(true);
  agent.mockReturnValue(analyst);
  expect((await registry.call(McpToolName.GetTaskDiff, auth)).isError).toBe(true);
  expect(handle).not.toHaveBeenCalled();
  expect(await registry.call(McpToolName.GetTaskContext, auth)).toMatchObject({ structuredContent: { ok: true } });
  expect(registry.permits(McpToolName.SubmitReview, execute)).toBe(false);
});

it('功能测试、浏览器报告、核验与普通节点按同一授权范围生成清单和执行调用', async () => {
  const { registry, phase, browser } = fixture();
  const visible = async () => {
    const hidden = registry.hidden(execute);
    for (const name of names) {
      expect(registry.permits(name, execute)).toBe(!hidden.has(name));
      expect(!!(await registry.call(name, auth)).isError).toBe(hidden.has(name));
    }
    return names.filter((name) => !hidden.has(name));
  };
  const common = [McpToolName.GetTaskContext, McpToolName.SubmitResult];
  expect(await visible()).toEqual([McpToolName.GetTaskContext, McpToolName.GetTaskDiff, McpToolName.SubmitResult]);
  phase.mockReturnValue(FUNCTIONAL_TEST_NODE.Author);
  expect(await visible()).toEqual([McpToolName.GetTaskContext, McpToolName.TestCaseSave, McpToolName.SubmitResult]);
  phase.mockReturnValue(FUNCTIONAL_TEST_NODE.Report);
  expect(await visible()).toEqual(common);
  phase.mockReturnValue(undefined);
  browser.mockReturnValue(McpToolName.BrowserSubmitReport);
  // 升级前的报告会话仍可提交 submit_result，新会话的物理权限只放行浏览器报告。
  expect(await visible()).toEqual([
    McpToolName.GetTaskContext,
    McpToolName.BrowserSubmitReport,
    McpToolName.SubmitResult,
  ]);
  browser.mockReturnValue(McpToolName.SubmitResult);
  expect(await visible()).toEqual(common);
  expect(registry.hidden({ ...execute, kind: AttemptKind.DesignOutline }).has(McpToolName.GetTaskDiff)).toBe(true);
});

it('保留错误、图片和重复提交语义，模型漏传会话或复用已结束的会话均不可执行', async () => {
  const { registry, find, handle } = fixture();
  const tool = McpToolName.GetTaskContext;
  const failure = async (name: string, args: Record<string, unknown>, code: ErrorCode) => {
    const result = await registry.call(name, args);
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain(code);
  };
  await failure('undefined_tool', auth, ErrorCode.NotFound);
  await failure(tool, {}, ErrorCode.McpAttemptUnresolved);
  await failure(tool, { ...auth, extra: true }, ErrorCode.ValidationFailed);
  find.mockReturnValueOnce({ ...execute, kind: AttemptKind.DesignOutline });
  await failure(tool, auth, ErrorCode.McpToolNotAllowed);
  find.mockReturnValueOnce({ ...execute, status: AttemptStatus.Succeeded });
  await failure(McpToolName.SubmitResult, auth, ErrorCode.McpResultAlreadySubmitted);
  find.mockReturnValueOnce({ ...execute, status: AttemptStatus.Aborted });
  await failure(tool, auth, ErrorCode.McpAttemptUnresolved);
  expect(handle).not.toHaveBeenCalled();
  handle.mockImplementationOnce(() => {
    throw new Error('private fixture');
  });
  await failure(tool, auth, ErrorCode.InternalError);
  handle.mockReturnValueOnce({ ok: true, [MCP_IMAGES]: [{ data: 'QQ==', mimeType: 'image/png' }] });
  expect((await registry.call(tool, auth)).content.at(-1)).toEqual({
    type: 'image',
    data: 'QQ==',
    mimeType: 'image/png',
  });
});
