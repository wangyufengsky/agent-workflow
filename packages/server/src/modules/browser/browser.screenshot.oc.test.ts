import {
  AssistantToolName,
  AssistantTurnStatus,
  createConversationOp,
  getAssistantContextOp,
  getRuntimeOp,
  TranscriptEntryKind as Kind,
  listPersonalBrowserOp,
  MCP_APP_CALL,
  navigatePersonalTabOp,
  OPENCODE_VERSION,
  openPersonalTabOp,
  MCP_ASSISTANT_TOOL_PREFIX as prefix,
  RuntimeStatus,
  ServerEventType,
  sendAssistantMessageOp,
  updateSettingsOp,
} from '@aw/shared';
import { historySize, IMAGE_TOKEN_ESTIMATE } from '@aw/shared/context';
import { expect, it } from 'vitest';
import { z } from 'zod';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { compactionProvider } from '../../../test/helpers/compaction-provider.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { createChromiumHost } from './host.chromium.ts';

const name = AssistantToolName.ScreenshotBrowser;
const wrapper = prefix + MCP_APP_CALL;
const args = { fullPage: false };
const title = '截图交接验证';
const image = z.object({ type: z.literal('image_url'), image_url: z.object({ url: z.string() }) });
const tool = z.object({ function: z.object({ name: z.string() }) });
const invocation = z.object({ id: z.string(), function: z.object({ name: z.string(), arguments: z.string() }) });

async function openPage(t: TestApp) {
  const url = `http://127.0.0.1:${t.port}/evidence`;
  const { tabId } = (await t.call(openPersonalTabOp, {})).body;
  expect((await t.call(navigatePersonalTabOp, { tabId, url })).status).toBe(204);
  await expect
    .poll(async () => (await t.call(listPersonalBrowserOp, {})).body.tabs.find((tab) => tab.tabId === tabId)?.title)
    .toBe(title);
  return { tabId, url, tab: 'site', mimeType: 'image/jpeg' };
}

it('@opencode 主会话经 app_call 截图，下一次视觉请求收到原图一次，转录与预算保留业务回执', async () => {
  const provider = compactionProvider();
  const host = createChromiumHost();
  const shots: { tabId: string; data: string }[] = [];
  let t: TestApp | undefined;
  try {
    const env = await provider.start({ vision: true });
    t = await createTestApp({
      realOpencode: true,
      env: { ...env, HOME: env.OPENCODE_TEST_HOME, OPENCODE_DISABLE_AUTOUPDATE: '1', npm_config_offline: 'true' },
      routes: (server) => {
        server.get('/evidence', (_, reply) =>
          reply
            .type('text/html; charset=utf-8')
            .send(
              `<title>${title}</title><body style="background:#183951;color:white"><h1>账单核对</h1><p>已确认 71 条记录</p></body>`,
            ),
        );
      },
      browserHost: {
        ...host,
        async request(op) {
          const result = await host.request(op);
          // 观测本次真实截图，不为比对额外截图，也不把图片打印到测试日志。
          if (op.kind === 'cdp' && op.method === 'Page.captureScreenshot')
            shots.push({ tabId: op.tabId, data: z.object({ data: z.string() }).parse(result).data });
          return result;
        },
      },
    });
    await t.app.start(t.port);
    expect((await t.call(getRuntimeOp, {})).body).toMatchObject({
      status: RuntimeStatus.Ready,
      version: OPENCODE_VERSION,
    });
    expect(
      (await t.call(updateSettingsOp, { 'ai.defaultModel': 'fixture/inventory', 'ai.contextEngine': true })).status,
    ).toBe(200);
    const page = await openPage(t);
    const { id } = (await t.call(createConversationOp, {})).body;
    const idle = waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && !c.busy, 60000);
    const receipt = waitForEvent(
      t.app.events,
      ServerEventType.AssistantTranscript,
      (e) => e.conversationId === id && e.entries.some((entry) => entry.kind === Kind.ToolResult),
      60000,
    );
    provider.inventory.push({ name: wrapper, args: { name, args } });
    expect(
      (await t.call(sendAssistantMessageOp, { id, text: '看看当前页的截图。', context: { page: 'home', params: {} } }))
        .status,
    ).toBe(200);
    const [turn, event] = await Promise.all([idle, receipt]);
    expect(turn.usage.latest?.status).toBe(AssistantTurnStatus.Completed);
    expect(provider.inventory).toEqual([]);
    expect(shots.map((shot) => shot.tabId)).toEqual([page.tabId]);
    const picture = shots[0]?.data;
    if (!picture?.startsWith('/9j/')) throw new Error('Missing captured JPEG');
    const dataUrl = `data:image/jpeg;base64,${picture}`;

    const requests = provider.requests.filter((r) => r.model === 'inventory' && r.tools.length);
    expect(requests.length).toBe(2);
    const [first, next] = requests;
    if (!first || !next) throw new Error('Missing model request');
    const tools = first.tools.map((item) => tool.parse(item).function.name);
    expect(tools).toContain(wrapper);
    expect(tools).not.toContain(prefix + name);
    const entries = t.app.services.assistant.history(id).entries;
    expect(JSON.stringify([event, entries]).includes(picture.slice(0, 64))).toBe(false);
    const actions = entries.filter((e) => e.kind === Kind.ToolCall || e.kind === Kind.ToolResult);
    expect(actions.length).toBe(2);
    const [call, result] = actions;
    if (call?.kind !== Kind.ToolCall || result?.kind !== Kind.ToolResult) throw new Error('Missing tool entries');
    const { callId } = call.data;
    expect(call.data).toMatchObject({ tool: prefix + name, input: args });
    expect(result.data).toMatchObject({ tool: prefix + name, callId, status: 'completed' });
    expect(event.entries).toContainEqual(result);
    expect(JSON.parse(result.data.output ?? '')).toMatchObject(page);
    expect(result.messageId).toBe(call.messageId);

    const { sessionId, directory } = t.app.services.assistant.contextSource(id);
    if (!sessionId) throw new Error('Missing native session');
    const history = await t.app.services.opencode.sessionMessages({ sessionId, directory });
    const parts = history.flatMap((m) => m.parts.filter((p) => p.type === 'tool'));
    expect(parts.length).toBe(1);
    const part = parts[0];
    if (part?.state.status !== 'completed') throw new Error('Missing native tool result');
    expect(part.tool).toBe(wrapper);
    expect(part.callID).toBe(callId);
    expect(part.messageID).toBe(call.messageId);
    expect(part.state.input).toMatchObject({ name, args });
    expect(part.state.attachments?.map((a) => a.url === dataUrl)).toEqual([true]);

    // 协议里的工具名、参数和回执 ID 必须成对，图片由 OpenCode 转交给视觉模型。
    const calls = next.messages.flatMap((m) =>
      m.role === 'assistant' && m.tool_calls ? z.array(invocation).parse(m.tool_calls) : [],
    );
    expect(calls).toMatchObject([{ id: callId, function: { name: wrapper } }]);
    expect(JSON.parse(calls[0]?.function.arguments ?? '')).toMatchObject({ name, args });
    const feedback = next.messages.filter((m) => m.role === 'tool');
    expect(feedback.map((m) => m.tool_call_id)).toEqual([callId]);
    expect(JSON.stringify(feedback).includes(page.tabId)).toBe(true);
    const images = next.messages.flatMap((m) =>
      Array.isArray(m.content)
        ? m.content.flatMap((part: unknown) => {
            const parsed = image.safeParse(part);
            return parsed.success ? [{ role: m.role, matches: parsed.data.image_url.url === dataUrl }] : [];
          })
        : [],
    );
    expect(images).toEqual([{ role: 'user', matches: true }]);
    expect(JSON.stringify(provider.requests).split(picture).length - 1).toBe(1);

    const { body: context } = await t.call(getAssistantContextOp, { id });
    const { budget } = context;
    if (!budget) throw new Error('Missing plugin budget');
    expect(budget.mediaTokens).toBe(IMAGE_TOKEN_ESTIMATE);
    expect(context.historyParts.media).toBe(IMAGE_TOKEN_ESTIMATE);
    expect(JSON.stringify([context, t.logs]).includes(picture.slice(0, 64))).toBe(false);
    // 去掉图片原文后文本成本必须完全不变，不能再在对话或工具输出里计一次 Base64。
    const sent = new Set(context.messages.filter((m) => m.sent).map((m) => m.id));
    for (const file of part.state.attachments ?? []) file.url = '';
    const measured = historySize(history.filter((m) => sent.has(m.info.id)));
    expect(budget.dialogueTokens).toBe(Math.ceil(measured.dialogue / budget.bytesPerToken));
    expect(budget.toolOutputTokens).toBe(Math.ceil(measured.toolOutput / budget.bytesPerToken));
  } finally {
    await t?.close();
    await host.close();
    await provider.close();
  }
}, 90000);
