import { mkdir, readdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type AssistantPageRef,
  ATTACHMENT_NAME_HEADER,
  type AttachmentDTO,
  createAssistantContinuationOp,
  createConversationOp,
  DevelopmentRole,
  DevelopmentWorkspaceKind,
  deleteConversationOp,
  ErrorCode,
  ExcelVisibility,
  LOCAL_EXCEL_PREFIX,
  listAssistantAttachmentsOp,
  listAssistantFilesOp,
  MCP_APP_CALL,
  OPENCODE_ASSISTANT_AGENT,
  openDevelopmentConversationOp,
  previewAssistantFileOp,
  ServerEventType,
  sendAssistantMessageOp,
  setExcelVisibilityOp,
  snapshotAssistantContextOp,
  type TranscriptPage,
} from '@aw/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { addProject } from '../../../test/helpers/tasks.ts';

const HOME: AssistantPageRef = { page: 'home', params: {} };

let t: TestApp;
beforeEach(async () => {
  t = await createTestApp();
});
afterEach(() => t.close());

async function uploaded(content: Buffer, name: string): Promise<AttachmentDTO> {
  const res = await t.request({
    method: 'POST',
    url: '/attachments',
    headers: { 'content-type': 'application/octet-stream', [ATTACHMENT_NAME_HEADER]: encodeURIComponent(name) },
    payload: content,
  });
  expect(res.statusCode).toBe(201);
  return res.json();
}

async function say(id: string, text: string, attachmentIds?: string[]) {
  const idle = waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && !c.busy);
  await t.call(sendAssistantMessageOp, {
    id,
    text,
    context: HOME,
    ...(attachmentIds === undefined ? {} : { attachmentIds }),
  });
  await idle;
}

const toolResults = (name: string) =>
  t.fake.toolCalls.filter((c) => c.name === MCP_APP_CALL && c.requestedName === name);
const salesXlsx = () => readFile(new URL('../../../test/fixtures/office/sales.libreoffice.xlsx', import.meta.url));
it('工作区引用表格时只解析当前工作树里的文件，保留来源，其他会话不能发送', async () => {
  const { project, repo } = await addProject(t);
  const { id, workspace } = (await t.call(openDevelopmentConversationOp, { projectId: project.id, kind: 'isolated' }))
    .body;
  if (!workspace) throw new Error('Expected an isolated workspace');
  const path = '核对.xlsx';
  await writeFile(join(repo.path, path), '主目录同名文本');
  await writeFile(join(workspace.directory, path), await salesXlsx());
  const source = { kind: 'workspaceFile' as const, id, workspaceId: workspace.id, path };
  const captured = await t.call(snapshotAssistantContextOp, { source });
  expect(captured.status).toBe(201);
  expect(captured.body).toMatchObject({
    format: 'xlsx',
    origin: { projectId: project.id, workspaceId: workspace.id, path },
  });
  await writeFile(join(workspace.directory, path), '实际内容已改为文本，须通过带版本的引用发送');
  const changed = await t.call(snapshotAssistantContextOp, { source });
  expect(changed.body).toMatchObject({ error: { code: ErrorCode.ValidationFailed } });
  const other = (await t.call(createConversationOp, {})).body;
  const mismatch = await t.call(snapshotAssistantContextOp, { source: { ...source, id: other.id } });
  expect(mismatch.body).toMatchObject({ error: { code: ErrorCode.AssistantWorkspaceUnavailable } });
  const rejected = await t.call(sendAssistantMessageOp, {
    id: other.id,
    attachmentIds: [captured.body.id],
    text: '检查',
    context: HOME,
  });
  expect(rejected.body).toMatchObject({ error: { code: ErrorCode.AssistantWorkspaceUnavailable } });
  expect(t.fake.prompts).toHaveLength(0);
});

it('续接估算期间草稿表格的可见范围变化，保留草稿，重新发送只带当前范围', async () => {
  const source = (await t.call(createConversationOp, {})).body;
  await say(source.id, '核对销售数据');
  const { id } = (
    await t.call(createAssistantContinuationOp, {
      id: source.id,
      requestId: crypto.randomUUID(),
      attachmentIds: [],
    })
  ).body;
  const sales = await uploaded(await salesXlsx(), '销售.xlsx');
  const sent = t.fake.prompts.length;
  const list = t.fake.listModels;
  vi.spyOn(t.fake, 'listModels').mockImplementationOnce(async (...args) => {
    const updated = await t.call(setExcelVisibilityOp, { id: sales.id, visibility: ExcelVisibility.Structure });
    expect(updated.status).toBe(200);
    return list(...args);
  });
  const request = { id, text: '汇总区域', context: HOME, attachmentIds: [sales.id] };
  const response = await t.call(sendAssistantMessageOp, request);
  expect(response.body).toMatchObject({ error: { code: ErrorCode.ValidationFailed } });
  expect(t.fake.prompts).toHaveLength(sent);
  expect((await t.call(listAssistantAttachmentsOp, { id })).body.items).toEqual([]);
  await say(id, request.text, request.attachmentIds);
  const text = t.fake.prompts.at(-1)?.text;
  expect(text).toContain('structure_only="true"');
  expect(text).toContain(`attachment_id="${sales.id}"`);
  expect(text).toMatch(/attachment_id.{0,60}run_excel_script.{0,100}output directory/);
  expect(text).toContain('核对销售数据');
});

it.each([DevelopmentRole.Readonly, DevelopmentRole.Plan, DevelopmentRole.Build])(
  '发给 %s 的工作簿只提示该角色能用的处理方式',
  async (role) => {
    const { project } = await addProject(t);
    const { body } = await t.call(openDevelopmentConversationOp, {
      projectId: project.id,
      kind: DevelopmentWorkspaceKind.Direct,
      agentId: role,
    });
    const sales = await uploaded(await salesXlsx(), '销售.xlsx');
    await say(body.id, '汇总区域', [sales.id]);
    const sent = t.fake.prompts.at(-1)?.text;
    expect(sent).toContain('query_sheet');
    expect(sent?.includes('run_excel_script')).toBe(role === DevelopmentRole.Build);
  },
);

const byRegion = {
  sheet: '明细',
  group_by: ['区域'],
  aggregates: [{ fn: 'sum', column: '金额' }],
  order_by: [{ column: 'sum(金额)', desc: true }],
};

describe('助手生成 Word 与 Excel（39 §7.2）', () => {
  it('同名普通表格与受限表格按各自目录读取，不允许挪用虚拟前缀，删除会话时一并清理', async () => {
    const {
      body: { id },
    } = await t.call(createConversationOp, {});
    t.fake.enqueue(script().text('准备就绪'), { agent: OPENCODE_ASSISTANT_AGENT });
    await say(id, '准备表格');
    const assistant = t.app.services.assistant;
    const name = '销售.xlsx';
    const ordinary = assistant.newFile(id, name);
    const restricted = assistant.newFile(id, name, true);
    expect(ordinary.path).toBe(name);
    expect(restricted.path).toBe(LOCAL_EXCEL_PREFIX + name);
    expect(restricted.absolutePath).not.toBe(ordinary.absolutePath);
    const workbook = await salesXlsx();
    for (const file of [ordinary, restricted]) {
      await writeFile(file.absolutePath, workbook);
      expect(assistant.fileOf(id, file.path)).toBe(file.absolutePath);
    }
    expect((await t.call(listAssistantFilesOp, { id })).body.items.map((f) => f.path).sort()).toEqual(
      [ordinary.path, restricted.path].sort(),
    );
    const quote = async (path: string) =>
      t.call(snapshotAssistantContextOp, { source: { kind: 'conversationFile', id, path } });
    expect((await quote(ordinary.path)).body.format).toBe('xlsx');
    const local = await quote(restricted.path);
    expect(local.body.format).toBe('text');
    const attachment = await t.request({ method: 'GET', url: `/attachments/${local.body.id}/content` });
    expect(attachment.body).toContain(restricted.path);
    expect(attachment.body).not.toContain(restricted.absolutePath);
    expect(() => assistant.newFile(id, restricted.path)).toThrow(
      expect.objectContaining({ code: ErrorCode.ValidationFailed }),
    );
    expect((await t.call(deleteConversationOp, { id })).status).toBe(204);
    for (const file of [ordinary, restricted])
      await expect(readFile(file.absolutePath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('写进对话目录并在消息流里出现文件卡片；重名加序号；rows_from 只能用本对话的附件；预览与下载读同一个文件', async () => {
    const { body: mine } = await t.call(createConversationOp, {});
    const { body: other } = await t.call(createConversationOp, {});
    const sales = await uploaded(await salesXlsx(), '销售.xlsx');
    const report = {
      file: 'out/周报.docx',
      blocks: [
        { type: 'heading', level: 1, text: '九月销售' },
        { type: 'table', header: ['区域', '金额'], rows: [['华东', '1384']] },
      ],
    };
    const totals = {
      file: '按区域.xlsx',
      sheets: [{ name: '按区域', rows_from: { attachment_id: sales.id, ...byRegion } }],
    };
    t.fake.enqueue(
      script()
        .callDeferredTool('create_docx', report)
        .callDeferredTool('create_docx', report)
        .callDeferredTool('create_xlsx', totals)
        .callDeferredTool('create_docx', { ...report, file: '../逃出去.docx' })
        .text('做好了'),
      { agent: OPENCODE_ASSISTANT_AGENT },
    );
    await say(mine.id, '按区域汇总并写一份周报', [sales.id]);
    t.fake.enqueue(script().callDeferredTool('create_xlsx', totals).text('不行'), { agent: OPENCODE_ASSISTANT_AGENT });
    await say(other.id, '用那份销售表');

    const docx = toolResults('create_docx');
    expect(docx.map((c) => c.result)).toMatchObject([
      { file: join('out', '周报.docx') },
      { file: join('out', '周报 (2).docx') },
      { code: ErrorCode.ValidationFailed },
    ]);
    const xlsx = toolResults('create_xlsx');
    expect(xlsx[0]).toMatchObject({ isError: false, result: { file: '按区域.xlsx' } });
    expect(xlsx[1]).toMatchObject({ isError: true, result: { code: ErrorCode.AttachmentNotFound } });

    const files = (await t.call(listAssistantFilesOp, { id: mine.id })).body.items.map((f) => f.path);
    expect(files).toEqual([join('out', '周报 (2).docx'), join('out', '周报.docx'), '按区域.xlsx']);
    const page: TranscriptPage = (
      await t.request({ method: 'GET', url: `/assistant/conversations/${mine.id}/transcript` })
    ).json();
    expect(page.entries.filter((e) => e.kind === 'attachment').map((e) => e.data)).toEqual([
      { path: join('out', '周报.docx') },
      { path: join('out', '周报 (2).docx') },
      { path: '按区域.xlsx' },
    ]);

    expect((await t.call(previewAssistantFileOp, { id: mine.id, path: 'out/周报.docx' })).body).toMatchObject({
      format: 'docx',
      meta: { headings: 1, tables: 1 },
      markdown: expect.stringContaining('# 九月销售'),
    });
    expect((await t.call(previewAssistantFileOp, { id: mine.id, path: '按区域.xlsx' })).body).toMatchObject({
      format: 'xlsx',
      sheet: {
        name: '按区域',
        rows: [
          { cells: [{ v: '区域' }, { v: 'sum(金额)' }] },
          { cells: [{ v: '华东' }, { v: 1384 }] },
          { cells: [{ v: '华北' }, { v: 707.5 }] },
          { cells: [{ v: '华南' }, { v: 700 }] },
        ],
      },
    });
    const raw = await t.request({
      method: 'GET',
      url: `/assistant/conversations/${mine.id}/files/raw?path=${encodeURIComponent('按区域.xlsx')}`,
    });
    expect(raw.headers['content-disposition']).toBe(
      `attachment; filename*=UTF-8''${encodeURIComponent('按区域.xlsx')}`,
    );
    expect(raw.rawPayload.subarray(0, 2).toString()).toBe('PK');
    const outside = await t.request({
      method: 'GET',
      url: `/assistant/conversations/${mine.id}/files/raw?path=${encodeURIComponent('../../app.db')}`,
    });
    expect([outside.statusCode, outside.json().error.code]).toEqual([400, ErrorCode.ValidationFailed]);
  });

  it('对话目录里指向外面的符号链接不能把文件写出去，也不能借它下载外面的文件', async () => {
    const { body: c } = await t.call(createConversationOp, {});
    const outside = join(tmpdir(), `aw-outside-${c.id}`);
    await mkdir(outside, { recursive: true });
    await writeFile(join(outside, 'secret.txt'), 'secret\n');
    const dir = t.app.services.assistant.filesDir(c.id);
    await mkdir(dir, { recursive: true });
    await symlink(outside, join(dir, 'linked'));
    const report = { file: 'linked/report.docx', blocks: [{ type: 'paragraph', text: '出去' }] };
    t.fake.enqueue(script().callDeferredTool('create_docx', report).text('不行'), { agent: OPENCODE_ASSISTANT_AGENT });
    await say(c.id, '写一份');

    expect(toolResults('create_docx')[0]).toMatchObject({
      isError: true,
      result: { code: ErrorCode.ValidationFailed },
    });
    expect(await readdir(outside)).toEqual(['secret.txt']);
    const raw = await t.request({
      method: 'GET',
      url: `/assistant/conversations/${c.id}/files/raw?path=${encodeURIComponent('linked/secret.txt')}`,
    });
    expect([raw.statusCode, raw.json().error.code]).toEqual([400, ErrorCode.ValidationFailed]);
  });

  it('修改与改写：源可以是本对话的附件或写过的文件，另存新文件、原件不变；丢失的内容随卡片记下；格式不对或别的对话的附件被拒', async () => {
    const { body: mine } = await t.call(createConversationOp, {});
    const { body: other } = await t.call(createConversationOp, {});
    const sales = await uploaded(await salesXlsx(), '销售.xlsx');
    const word = await uploaded(
      await readFile(new URL('../../../test/fixtures/office/report.libreoffice.docx', import.meta.url)),
      '需求.docx',
    );
    const edit = {
      source: { attachment_id: sales.id },
      file: '销售（加备注）.xlsx',
      operations: [
        { op: 'insert_rows', sheet: '汇总', before: 2, count: 1 },
        { op: 'set_cells', sheet: '明细', start: 'G1', values: [['备注']] },
      ],
    };
    const revise = {
      source: { attachment_id: word.id },
      file: '需求（修订）.docx',
      blocks: [{ type: 'heading', level: 1, text: '订单导出需求（修订）' }],
    };
    t.fake.enqueue(
      script()
        .callDeferredTool('edit_xlsx', edit)
        .callDeferredTool('revise_docx', revise)
        .callDeferredTool('revise_docx', { ...revise, source: { file: '需求（修订）.docx' }, file: '再改一次.docx' })
        .callDeferredTool('edit_xlsx', { ...edit, source: { attachment_id: word.id } })
        .text('改好了'),
      { agent: OPENCODE_ASSISTANT_AGENT },
    );
    await say(mine.id, '在销售表上加备注列，再修订需求文档', [sales.id, word.id]);
    t.fake.enqueue(script().callDeferredTool('edit_xlsx', edit).text('不行'), { agent: OPENCODE_ASSISTANT_AGENT });
    await say(other.id, '改那份销售表');

    expect(toolResults('edit_xlsx').map((c) => c.result)).toMatchObject([
      { file: '销售（加备注）.xlsx', lost: [{ kind: 'formula_references', count: 9 }] },
      { code: ErrorCode.ValidationFailed },
      { code: ErrorCode.AttachmentNotFound },
    ]);
    expect(toolResults('revise_docx').map((c) => c.result)).toMatchObject([
      { file: '需求（修订）.docx', lost: [{ kind: 'images', count: 1 }] },
      { file: '再改一次.docx', lost: [] },
    ]);
    const page: TranscriptPage = (
      await t.request({ method: 'GET', url: `/assistant/conversations/${mine.id}/transcript` })
    ).json();
    expect(page.entries.filter((e) => e.kind === 'attachment').map((e) => e.data)).toEqual([
      { path: '销售（加备注）.xlsx', lost: [{ kind: 'formula_references', count: 9 }] },
      { path: '需求（修订）.docx', lost: [{ kind: 'images', count: 1 }] },
      { path: '再改一次.docx' },
    ]);
    const edited = (await t.call(previewAssistantFileOp, { id: mine.id, path: '销售（加备注）.xlsx', sheet: '明细' }))
      .body;
    expect(edited.format === 'xlsx' && edited.sheet.rows[0]?.cells.at(-1)).toEqual({ c: 7, v: '备注' });
    // The attachment itself is untouched.
    expect((await readFile(t.app.services.attachments.officeOriginalPath(sales.id))).equals(await salesXlsx())).toBe(
      true,
    );
  });
});
