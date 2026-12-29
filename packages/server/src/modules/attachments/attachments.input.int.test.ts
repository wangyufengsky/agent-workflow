import { readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  type AssistantPageRef,
  ATTACHMENT_NAME_HEADER,
  ATTACHMENT_ORPHAN_TTL_MS,
  ATTACHMENT_PROMPT_MAX_CHARS,
  ATTACHMENT_READ_MAX_CHARS,
  type AttachmentDTO,
  addLocalFileOp,
  createConversationOp,
  createTaskOp,
  deleteConversationOp,
  ErrorCode,
  getAttachmentOp,
  getModelSlotsOp,
  IMAGE_ANALYSIS_CLEANUP_TIMEOUT_MS,
  IMAGE_PROCESSOR_ROLE_KEY,
  listCollaborationsOp,
  listTasksOp,
  MCP_APP_CALL,
  OPENCODE_ASSISTANT_AGENT,
  OPENCODE_IMAGE_AGENT,
  requestChangesOp,
  SETTING_DEFAULTS,
  ServerEventType,
  sendAssistantMessageOp,
  startTaskOp,
  type TranscriptPage,
  updateRoleOp,
  updateSettingsOp,
} from '@aw/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { WHITE_PNG_BASE64 } from '../../../test/fixtures/white-png.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { createFakeClock } from '../../../test/helpers/clock.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { addProject, workflowId } from '../../../test/helpers/tasks.ts';

const HOME: AssistantPageRef = { page: 'home', params: {} };

let t: TestApp;
let clock: ReturnType<typeof createFakeClock>;
beforeEach(async () => {
  clock = createFakeClock();
  t = await createTestApp({ clock });
});
afterEach(() => t.close());

async function uploaded(content: string | Buffer, name: string): Promise<AttachmentDTO> {
  const res = await t.request({
    method: 'POST',
    url: '/attachments',
    headers: { 'content-type': 'application/octet-stream', [ATTACHMENT_NAME_HEADER]: encodeURIComponent(name) },
    payload: content,
  });
  expect(res.statusCode).toBe(201);
  return res.json();
}

/** The first message of the session whose title contains `title`. */
function promptTo(title: string): string {
  const session = t.fake.sessions.find((s) => s.title.includes(title));
  const prompt = t.fake.prompts.find((p) => p.sessionId === session?.id);
  if (prompt === undefined) throw new Error(`No prompt to ${title}`);
  return prompt.text;
}

const salesXlsx = () => readFile(new URL('../../../test/fixtures/office/sales.libreoffice.xlsx', import.meta.url));
const byRegion = {
  sheet: '明细',
  group_by: ['区域'],
  aggregates: [{ fn: 'sum', column: '金额' }],
  order_by: [{ column: 'sum(金额)', desc: true }],
};

const toolResult = (name: string, index = 0) => t.fake.toolCalls.filter((c) => c.name === name)[index];
const deferredResult = (name: string, index = 0) =>
  t.fake.toolCalls.filter((c) => c.name === MCP_APP_CALL && c.requestedName === name)[index];

const reaches = (taskId: string, status: string) =>
  waitForEvent(t.app.events, ServerEventType.TaskUpdated, (d) => d.id === taskId && d.status === status);

describe('任务的附件（30 §3.2）', () => {
  it('每个步骤都看到需求的附件；长附件只放开头、用 read_attachment 读完；「再改改」的附件从那一步起可见', async () => {
    const { project } = await addProject(t);
    const notes = await uploaded('订单号是 12 位数字\n', 'notes.md');
    const log = await uploaded(`${'x'.repeat(ATTACHMENT_PROMPT_MAX_CHARS)}TAIL`, 'app.log');
    const localPath = join(t.dataDir, '构建包.zip');
    await writeFile(localPath, 'build-verified');
    const { body: build } = await t.call(addLocalFileOp, { path: localPath });
    const unrelated = await uploaded('not this task\n', 'other.md');
    const { body: task } = await t.call(createTaskOp, {
      projectId: project.id,
      workflowId: await workflowId(t, 'bugfix'),
      requirement: 'Fix the order search',
      start: false,
      attachmentIds: [notes.id, log.id, build.id],
    });
    const directory = `/${task.key}`;
    const share = Math.floor(ATTACHMENT_PROMPT_MAX_CHARS / 2);
    t.fake.enqueue(
      script()
        .callTool('read_attachment', { attachment_id: log.id, cursor: share })
        .callTool('submit_result', { summary: 'Located the cause' }),
      { title: '· 定位根因', directory },
    );
    t.fake.enqueue(script().edit('a.txt', 'fixed\n').callTool('submit_result', { summary: 'Fixed' }), {
      title: '· 修复',
      directory,
    });
    t.fake.enqueue(script().callTool('submit_review', { verdict: 'pass', summary: 'Looks right' }), {
      agent: 'aw-reviewer',
      directory,
    });
    const review = reaches(task.id, 'review');
    await t.call(startTaskOp, { id: task.id });
    await review;
    await t.fake.settled();

    for (const step of ['· 定位根因', '· 修复']) {
      expect(promptTo(step)).toContain('订单号是 12 位数字');
      expect(promptTo(step)).toContain(`shown="first ${share} of ${ATTACHMENT_PROMPT_MAX_CHARS + 4} characters"`);
    }
    const reviewPrompt = t.fake.prompts.find((p) => p.agent === 'aw-reviewer')?.text;
    expect(reviewPrompt).toContain('订单号是 12 位数字');
    expect(toolResult('read_attachment')).toMatchObject({
      isError: false,
      result: { attachment_id: log.id, total_chars: ATTACHMENT_PROMPT_MAX_CHARS + 4, next_cursor: null },
    });
    expect(JSON.stringify(toolResult('read_attachment')?.result)).toContain('TAIL"');

    const feedback = await uploaded('搜索框在窄窗口被挤出\n', 'feedback.md');
    t.fake.enqueue(
      script()
        .callTool('read_attachment', { attachment_id: unrelated.id })
        .callTool('read_attachment', { attachment_id: build.id, mode: 'path' })
        .callTool('submit_result', { summary: 'Done' }),
      { title: '· 按反馈修改', directory },
    );
    const again = reaches(task.id, 'review');
    await t.call(requestChangesOp, {
      id: task.id,
      reason: 'user',
      feedback: 'Keep the box visible',
      attachmentIds: [feedback.id],
    });
    await again;
    await t.fake.settled();

    expect(promptTo('· 按反馈修改')).toContain('搜索框在窄窗口被挤出');
    expect(promptTo('· 按反馈修改')).toContain('订单号是 12 位数字');
    expect(toolResult('read_attachment', 2)).toMatchObject({
      isError: false,
      result: {
        attachment_id: build.id,
        mode: 'path',
        name: '构建包.zip',
        path: await realpath(localPath),
        total_bytes: 14,
      },
    });
    expect(promptTo('· 按反馈修改')).not.toContain(localPath);
    expect(toolResult('read_attachment', 1)).toMatchObject({
      isError: true,
      result: { code: ErrorCode.AttachmentNotFound },
    });
  });

  it('Excel 附件在提示词里是概览；read_sheet 与 query_sheet 只读本任务的 Excel 附件', async () => {
    const { project } = await addProject(t);
    const sales = await uploaded(await salesXlsx(), '销售.xlsx');
    const notes = await uploaded('按区域汇总\n', 'notes.md');
    const unrelated = await uploaded(await salesXlsx(), '别的.xlsx');
    const { body: task } = await t.call(createTaskOp, {
      projectId: project.id,
      workflowId: await workflowId(t, 'bugfix'),
      requirement: 'Total the sales by region',
      start: false,
      attachmentIds: [sales.id, notes.id],
    });
    const directory = `/${task.key}`;
    t.fake.enqueue(
      script()
        .callTool('read_sheet', { attachment_id: sales.id, sheet: '汇总', range: 'A3:B4', include_formulas: true })
        .callTool('query_sheet', { attachment_id: sales.id, ...byRegion })
        .callTool('query_sheet', { attachment_id: unrelated.id, ...byRegion })
        .callTool('read_sheet', { attachment_id: notes.id, sheet: '明细' })
        .callTool('submit_result', { summary: 'Totalled' }),
      { title: '· 定位根因', directory },
    );
    t.fake.enqueue(script().callTool('submit_result', { summary: 'Done' }), { title: '· 修复', directory });
    t.fake.enqueue(script().callTool('submit_review', { verdict: 'pass', summary: 'Right' }), {
      agent: 'aw-reviewer',
      directory,
    });
    const review = reaches(task.id, 'review');
    await t.call(startTaskOp, { id: task.id });
    await review;
    await t.fake.settled();

    const prompt = promptTo('· 定位根因');
    expect(prompt).toContain(
      `<attachment attachment_id="${sales.id}" name="销售.xlsx" source="upload" format="xlsx" sheets="3">`,
    );
    expect(prompt).toContain('## 工作表「汇总」（A1:B7，7 行 × 2 列）');
    expect(prompt).toContain('`agent-workflow_read_sheet`');
    expect(prompt).toContain('`agent-workflow_query_sheet`');
    expect(toolResult('read_sheet')).toMatchObject({
      isError: false,
      result: {
        range: 'A3:B4',
        rows: [
          { row: 3, values: ['华东', 1384], formulas: { B: 'SUMIF(明细!B2:B6,A3,明细!F2:F6)' } },
          { row: 4, values: ['华北', 707.5] },
        ],
        next_range: null,
      },
    });
    expect(toolResult('query_sheet')).toMatchObject({
      isError: false,
      result: {
        columns: ['区域', 'sum(金额)'],
        rows: [
          ['华东', 1384],
          ['华北', 707.5],
          ['华南', 700],
        ],
      },
    });
    expect(toolResult('query_sheet', 1)).toMatchObject({
      isError: true,
      result: { code: ErrorCode.AttachmentNotFound },
    });
    expect(toolResult('read_sheet', 1)).toMatchObject({ isError: true, result: { code: ErrorCode.ValidationFailed } });
  });

  it('附件不存在时任务不创建', async () => {
    const { project } = await addProject(t);
    const res = await t.call(createTaskOp, {
      projectId: project.id,
      workflowId: await workflowId(t, 'bugfix'),
      requirement: 'Fix it',
      attachmentIds: ['missing'],
    });
    expect([res.status, res.raw.json().error.code]).toEqual([404, ErrorCode.AttachmentNotFound]);
    expect((await t.call(listTasksOp, {})).body.items).toEqual([]);
  });
});

describe('助手消息的附件（30 §5）', () => {
  async function say(id: string, text: string, attachmentIds?: string[]) {
    const idle = waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && !c.busy);
    const res = await t.call(sendAssistantMessageOp, {
      id,
      text,
      context: HOME,
      ...(attachmentIds === undefined ? {} : { attachmentIds }),
    });
    await idle;
    return res;
  }

  it('助手委派文档处理员修订已绑定的原文，保留附件并隔离其他对话', async () => {
    await t.call(updateSettingsOp, { 'scheduler.maxConcurrentAttempts': 1 });
    const attachment = await uploaded('验收：刷新后保持已完成', 'cases.md');
    const mine = (await t.call(createConversationOp, {})).body;
    const other = (await t.call(createConversationOp, {})).body;
    const api = vi.spyOn(t.fake, 'promptDocument').mockResolvedValue('刷新后，原事项仍应显示已完成。');
    const input = { instruction: '把验收写成一句话', source: { attachment_id: attachment.id } };
    const delegate = () =>
      t.fake.enqueue(script().callDeferredTool('process_document', input), { agent: OPENCODE_ASSISTANT_AGENT });
    delegate();
    await say(mine.id, '修订这条用例', [attachment.id]);
    expect(deferredResult('process_document')).toMatchObject({
      isError: false,
      result: { text: '刷新后，原事项仍应显示已完成。', next_cursor: null },
    });
    expect(api.mock.calls[0]?.[0].text).toContain('验收：刷新后保持已完成');
    delegate();
    await say(other.id, '处理上一个对话的附件');
    expect(deferredResult('process_document', 1)).toMatchObject({
      isError: true,
      result: { code: ErrorCode.AttachmentNotFound },
    });
    expect(api).toHaveBeenCalledTimes(1);
  });

  it('任务步骤模型支持图片输入时直接随提示附带 PNG 原图，不引导调用图像处理员', async () => {
    const { project } = await addProject(t);
    const png = Buffer.from(WHITE_PNG_BASE64, 'base64');
    const shot = await uploaded(png, '页面截图.png');
    await t.call(updateSettingsOp, { 'ai.defaultModel': 'opencode/fake-model-2' });

    const { body: task } = await t.call(createTaskOp, {
      projectId: project.id,
      workflowId: await workflowId(t, 'bugfix'),
      requirement: '按截图修复按钮错位',
      start: false,
      attachmentIds: [shot.id],
    });
    const directory = `/${task.key}`;
    t.fake.enqueue(script().callTool('submit_result', { summary: '已看图定位' }), { title: '· 定位根因', directory });
    t.fake.enqueue(script().callTool('submit_result', { summary: '已修复' }), { title: '· 修复', directory });
    t.fake.enqueue(script().callTool('submit_review', { verdict: 'pass', summary: '一致' }), {
      agent: 'aw-reviewer',
      directory,
    });
    const review = reaches(task.id, 'review');
    await t.call(startTaskOp, { id: task.id });
    await review;
    await t.fake.settled();

    const locateSession = t.fake.sessions.find((s) => s.title.includes('· 定位根因'));
    const locatePrompt = t.fake.prompts.find((p) => p.sessionId === locateSession?.id);
    expect(locatePrompt?.images).toEqual([{ mime: 'image/png', filename: '页面截图.png', data: png }]);
    expect(locatePrompt?.text).toContain('included directly in this message');
    expect(locatePrompt?.text).not.toContain('load the aw-image-analysis skill');

    const reviewSession = t.fake.sessions.find((s) => s.agent === 'aw-reviewer');
    const reviewPrompt = t.fake.prompts.find((p) => p.sessionId === reviewSession?.id);
    expect(reviewPrompt?.images).toEqual([{ mime: 'image/png', filename: '页面截图.png', data: png }]);
  });

  it('助手模型支持图片输入时直接随消息发送原图，无需配置图像处理员', async () => {
    await t.call(updateSettingsOp, { 'ai.defaultModel': 'opencode/fake-model-2' });
    const png = Buffer.from(WHITE_PNG_BASE64, 'base64');
    const image = await uploaded(png, '直接读图.png');
    const { body: conversation } = await t.call(createConversationOp, {});
    t.fake.enqueue(script().text('图里是白色'), { agent: OPENCODE_ASSISTANT_AGENT });

    await say(conversation.id, '这是什么颜色', [image.id]);

    const sent = t.fake.prompts.find((p) => p.text.includes('这是什么颜色'));
    expect(sent?.images).toEqual([{ mime: 'image/png', filename: '直接读图.png', data: png }]);
    expect(sent?.text).toContain('included directly in this message');
    expect(sent?.text).not.toContain('load the aw-image-analysis skill');
    expect(t.fake.toolCalls.filter((c) => c.name === 'analyze_image' || c.requestedName === 'analyze_image')).toEqual(
      [],
    );
  });

  it('助手从当前对话委派 PNG 给单独配置的模型，其他对话不能读图', async () => {
    await t.call(updateSettingsOp, { 'scheduler.maxConcurrentAttempts': 1 });
    const model = { providerId: 'local', modelId: 'vision' };
    t.fake.models.push({ ...model, name: 'Vision', contextLimit: null, supportsImage: true });
    const png = Buffer.from(WHITE_PNG_BASE64, 'base64');
    const image = await uploaded(png, '错误截图.png');
    expect(image.format).toBe('png');
    const content = await t.request({ method: 'GET', url: `/attachments/${image.id}/content` });
    expect(content.headers['content-type']).toBe('image/png');
    expect(content.rawPayload).toEqual(png);

    const { body: mine } = await t.call(createConversationOp, {});
    const { body: other } = await t.call(createConversationOp, {});
    const input = { source: { attachment_id: image.id }, question: '图里是什么颜色？' };
    const delegate = () =>
      t.fake.enqueue(script().callDeferredTool('analyze_image', input), { agent: OPENCODE_ASSISTANT_AGENT });
    const readImage = vi.spyOn(t.fake, 'promptImage').mockResolvedValue('白色');
    delegate();
    await say(mine.id, '请读图', [image.id]);
    expect(deferredResult('analyze_image', 0)).toMatchObject({
      isError: true,
      result: { code: ErrorCode.ImageAnalysisUnavailable },
    });

    expect(
      (
        await t.call(updateRoleOp, {
          id: t.app.services.roles.getByKey(IMAGE_PROCESSOR_ROLE_KEY).id,
          model: 'local/vision',
        })
      ).status,
    ).toBe(200);
    delegate();
    await say(other.id, '请读图');
    expect(deferredResult('analyze_image', 1)).toMatchObject({
      isError: true,
      result: { code: ErrorCode.AttachmentNotFound },
    });
    delegate();
    await say(mine.id, '再读一下这张图');
    expect(deferredResult('analyze_image', 2)).toMatchObject({
      isError: false,
      result: { source: { attachment_id: image.id, name: '错误截图.png' }, analysis: '白色' },
    });
    expect(readImage).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        model,
        question: input.question,
        image: { mime: 'image/png', data: png },
      }),
    );
    expect(t.fake.sessions.some((s) => s.agent === OPENCODE_IMAGE_AGENT)).toBe(false);
    const prompt = t.fake.prompts.find((p) => p.text.includes('aw-image-analysis'));
    expect(prompt?.text).toContain(`attachment_id="${image.id}"`);
    expect(prompt?.text).not.toContain(png.toString('base64'));
    expect(prompt?.images).toBeUndefined();
  });

  it('图像处理员超时上限默认 180 秒，且按设置 ai.imageAnalysisTimeoutSeconds 生效', async () => {
    expect(SETTING_DEFAULTS['ai.imageAnalysisTimeoutSeconds']).toBe(180);
    t.fake.models.push({
      providerId: 'local',
      modelId: 'vision',
      name: 'Vision',
      contextLimit: null,
      supportsImage: true,
    });
    await t.call(updateRoleOp, {
      id: t.app.services.roles.getByKey(IMAGE_PROCESSOR_ROLE_KEY).id,
      model: 'local/vision',
    });
    await t.call(updateSettingsOp, { 'ai.imageAnalysisTimeoutSeconds': 240 });
    const image = await uploaded(Buffer.from(WHITE_PNG_BASE64, 'base64'), 'slow.png');
    const { body: conversation } = await t.call(createConversationOp, {});
    const started = Promise.withResolvers<void>();
    vi.spyOn(t.fake, 'promptImage').mockImplementation(({ signal }) => {
      started.resolve();
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    });
    t.fake.enqueue(
      script().callDeferredTool('analyze_image', {
        source: { attachment_id: image.id },
        question: 'Describe slowly',
      }),
      { agent: OPENCODE_ASSISTANT_AGENT },
    );

    const result = say(conversation.id, '慢慢读图', [image.id]);
    await started.promise;
    clock.advance(180_000);
    expect((await t.call(getModelSlotsOp, {})).body.inUse).toBe(1);
    clock.advance(60_000);
    await result;
    expect(deferredResult('analyze_image')).toMatchObject({
      isError: true,
      result: { code: ErrorCode.ImageAnalysisFailed, message: 'Image analysis timed out' },
    });
    expect((await t.call(getModelSlotsOp, {})).body.inUse).toBe(0);
  });

  it.each([
    { scenario: '正常清理', stalled: null },
    { scenario: '中止请求无响应', stalled: 'abort' },
    { scenario: '删除请求无响应', stalled: 'deleteSession' },
  ] as const)('图像处理员超时后归还并发名额（$scenario）', async ({ stalled }) => {
    t.fake.models.push({
      providerId: 'local',
      modelId: 'vision',
      name: 'Vision',
      contextLimit: null,
      supportsImage: true,
    });
    await t.call(updateRoleOp, {
      id: t.app.services.roles.getByKey(IMAGE_PROCESSOR_ROLE_KEY).id,
      model: 'local/vision',
    });
    await t.call(updateSettingsOp, { 'scheduler.maxConcurrentAttempts': 1 });
    const image = await uploaded(Buffer.from(WHITE_PNG_BASE64, 'base64'), 'screen.png');
    const { body: conversation } = await t.call(createConversationOp, {});
    const started = Promise.withResolvers<string>();
    vi.spyOn(t.fake, 'promptImage').mockImplementation(({ sessionId, signal }) => {
      started.resolve(sessionId);
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    });
    const cleaning = Promise.withResolvers<void>();
    if (stalled !== null) {
      vi.spyOn(t.fake, stalled).mockImplementation(({ signal }) => {
        cleaning.resolve();
        return new Promise((_, reject) =>
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true }),
        );
      });
    }
    t.fake.enqueue(
      script().callDeferredTool('analyze_image', {
        source: { attachment_id: image.id },
        question: 'What is visible?',
      }),
      { agent: OPENCODE_ASSISTANT_AGENT },
    );

    const result = say(conversation.id, '请读图', [image.id]);
    const reader = await started.promise;
    const work = async () => (await t.call(listCollaborationsOp, { id: conversation.id })).body.items;
    expect(await work()).toMatchObject([{ kind: 'specialist', title: '图像处理员', status: 'running' }]);
    expect((await t.call(getModelSlotsOp, {})).body.inUse).toBe(1);
    clock.advance(SETTING_DEFAULTS['ai.imageAnalysisTimeoutSeconds'] * 1000);
    if (stalled !== null) {
      await cleaning.promise;
      clock.advance(IMAGE_ANALYSIS_CLEANUP_TIMEOUT_MS);
    }
    await result;
    expect(deferredResult('analyze_image')).toMatchObject({
      isError: true,
      result: { code: ErrorCode.ImageAnalysisFailed, message: 'Image analysis timed out' },
    });
    expect(await work()).toMatchObject([{ kind: 'specialist', status: 'failed' }]);
    if (stalled === null) {
      expect(t.fake.aborts).toContain(reader);
      expect(t.fake.sessions.some((s) => s.id === reader)).toBe(false);
    }
    expect((await t.call(getModelSlotsOp, {})).body.inUse).toBe(0);
  });

  it('文档处理员续读本地字节页，追问读取改写内容，其他会话无法取路径', async () => {
    const { body: mine } = await t.call(createConversationOp, {});
    const { body: other } = await t.call(createConversationOp, {});
    const path = join(t.dataDir, '分页.log');
    const first = 'x'.repeat(ATTACHMENT_READ_MAX_CHARS - 1);
    await writeFile(path, `${first}好🪴${'y'.repeat(6 * 1024 ** 2)}`);
    const {
      body: { id: attachment_id },
    } = await t.call(addLocalFileOp, { path });
    const api = vi.spyOn(t.fake, 'promptDocument').mockResolvedValue('阅读完成');
    const read = (cursor: number) =>
      script().callDeferredTool('process_document', { instruction: '读这一段', source: { attachment_id, cursor } });
    const options = { agent: OPENCODE_ASSISTANT_AGENT };
    t.fake.enqueue(read(0), options);
    await say(mine.id, '阅读开头', [attachment_id]);
    expect(deferredResult('process_document')?.result).toMatchObject({ next_cursor: first.length });
    t.fake.enqueue(read(first.length), options);
    await say(mine.id, '继续读');
    const second = JSON.parse(api.mock.calls[1]?.[0].text ?? '{}').document;
    expect(second.startsWith('好🪴')).toBe(true);
    expect(Buffer.byteLength(second)).toEqual(ATTACHMENT_READ_MAX_CHARS);
    await writeFile(path, '更新了');
    t.fake.enqueue(
      script()
        .callAppTool('read_attachment', { attachment_id })
        .callAppTool('read_attachment', { attachment_id, mode: 'path' }),
      options,
    );
    await say(mine.id, '读取当前版本和该文件位置');
    expect(toolResult('read_attachment')?.result).toEqual({
      attachment_id,
      name: '分页.log',
      text: '更新了',
      total_bytes: 9,
      total_chars: null,
      next_cursor: null,
    });
    expect(toolResult('read_attachment', 1)?.result).toMatchObject({ mode: 'path', path: await realpath(path) });
    t.fake.enqueue(script().callAppTool('read_attachment', { attachment_id, mode: 'path' }), options);
    await say(other.id, '查看附件位置');
    expect(toolResult('read_attachment', 2)).toMatchObject({
      isError: true,
      result: { code: ErrorCode.AttachmentNotFound },
    });
  });

  it('项目对话只发送本地引用摘要，快照的正文预算独立，删会话不影响原件', async () => {
    const { project } = await addProject(t);
    const path = join(t.dataDir, '交付.jar');
    await writeFile(path, 'private-marker');
    const { body: local } = await t.call(addLocalFileOp, { path });
    const { body: mine } = await t.call(createConversationOp, { projectId: project.id });
    const note = await uploaded('x'.repeat(ATTACHMENT_PROMPT_MAX_CHARS + 1), 'note.txt');
    await say(mine.id, '核对文件', [local.id, note.id]);
    const prompt = t.fake.prompts.find((p) => p.text.includes('核对文件'))?.text;
    expect(prompt).toContain('source="local_file" size_bytes="14" />');
    expect(prompt).toContain(`cursor="${ATTACHMENT_PROMPT_MAX_CHARS}"`);
    expect(prompt).not.toContain(path);
    expect(prompt).not.toContain('private-marker');
    const page: TranscriptPage = (
      await t.request({ method: 'GET', url: `/assistant/conversations/${mine.id}/transcript` })
    ).json();
    expect(page.entries.find((e) => e.kind === 'user_message')?.data).toEqual({
      text: '核对文件',
      attachments: [
        { id: local.id, name: local.name, source: 'local_file', format: 'raw', sizeBytes: 14 },
        { id: note.id, name: note.name },
      ],
    });
    await t.call(deleteConversationOp, { id: mine.id });
    clock.advance(ATTACHMENT_ORPHAN_TTL_MS + 1);
    await t.app.services.attachments.cleanup();
    expect(await readFile(path, 'utf8')).toBe('private-marker');
  });

  it('消息带上附件内容并记在消息流里；助手只能读本对话的附件；删除对话后附件随清理删除', async () => {
    const { body: mine } = await t.call(createConversationOp, {});
    const { body: other } = await t.call(createConversationOp, {});
    const spec = await uploaded('导出按钮放在右上角\n', 'spec.md');

    t.fake.enqueue(script().callAppTool('read_attachment', { attachment_id: spec.id }).text('好的'), {
      agent: OPENCODE_ASSISTANT_AGENT,
    });
    await say(mine.id, '看看这个需求', [spec.id]);
    t.fake.enqueue(script().callAppTool('read_attachment', { attachment_id: spec.id }).text('看不到'), {
      agent: OPENCODE_ASSISTANT_AGENT,
    });
    await say(other.id, '读一下 spec.md');

    expect(t.fake.prompts.find((p) => p.text.includes('看看这个需求'))?.text).toContain('导出按钮放在右上角');
    const page: TranscriptPage = (
      await t.request({ method: 'GET', url: `/assistant/conversations/${mine.id}/transcript` })
    ).json();
    expect(page.entries.find((e) => e.kind === 'user_message')?.data).toEqual({
      text: '看看这个需求',
      attachments: [{ id: spec.id, name: 'spec.md' }],
    });
    expect(toolResult('read_attachment', 0)).toMatchObject({ isError: false, result: { name: 'spec.md' } });
    expect(toolResult('read_attachment', 1)).toMatchObject({
      isError: true,
      result: { code: ErrorCode.AttachmentNotFound },
    });

    const sales = await uploaded(await salesXlsx(), '销售.xlsx');
    t.fake.enqueue(
      script()
        .callDeferredTool('query_sheet', { attachment_id: sales.id, ...byRegion })
        .text('华东最多'),
      {
        agent: OPENCODE_ASSISTANT_AGENT,
      },
    );
    await say(mine.id, '哪个区域卖得最多', [sales.id]);
    t.fake.enqueue(script().callDeferredTool('read_sheet', { attachment_id: sales.id, sheet: '明细' }).text('看不到'), {
      agent: OPENCODE_ASSISTANT_AGENT,
    });
    await say(other.id, '读一下销售表');
    expect(t.fake.prompts.find((p) => p.text.includes('哪个区域卖得最多'))?.text).toContain(
      'app_call for `query_sheet`',
    );
    expect(deferredResult('query_sheet')).toMatchObject({
      isError: false,
      result: {
        rows: [
          ['华东', 1384],
          ['华北', 707.5],
          ['华南', 700],
        ],
      },
    });
    expect(deferredResult('read_sheet')).toMatchObject({
      isError: true,
      result: { code: ErrorCode.AttachmentNotFound },
    });

    await t.call(deleteConversationOp, { id: mine.id });
    clock.advance(ATTACHMENT_ORPHAN_TTL_MS + 1);
    await t.app.services.attachments.cleanup();
    expect((await t.call(getAttachmentOp, { id: spec.id })).status).toBe(404);
  });
});
