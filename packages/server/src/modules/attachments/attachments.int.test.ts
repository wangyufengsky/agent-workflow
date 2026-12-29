import { readdir, readFile, realpath, rename, stat, symlink, truncate, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ATTACHMENT_BYTES_MAX,
  ATTACHMENT_NAME_HEADER,
  ATTACHMENT_ORPHAN_TTL_MS,
  ATTACHMENT_READ_MAX_CHARS,
  ATTACHMENTS_DIR,
  ATTACHMENTS_PER_INPUT_MAX,
  type AttachmentDTO,
  AttachmentOwnerKind,
  AttachmentReadMode,
  addLocalFileOp,
  createProjectOp,
  ErrorCode,
  ExcelVisibility,
  getAttachmentOp,
  OFFICE_ATTACHMENT_BYTES_MAX,
  previewAttachmentSheetOp,
  previewAttachmentTextOp,
  readAttachmentInputSchema,
  removeAttachmentOp,
  setExcelVisibilityOp,
  snapshotProjectFileOp,
} from '@aw/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { createFakeClock } from '../../../test/helpers/clock.ts';
import { createTestRepo } from '../../../test/helpers/git.ts';
import { makeZip } from '../../../test/helpers/zip.ts';

const HOUR = 60 * 60 * 1000;

let t: TestApp;
let clock: ReturnType<typeof createFakeClock>;
beforeEach(async () => {
  clock = createFakeClock();
  t = await createTestApp({ clock });
});
afterEach(() => t.close());

const upload = (content: string | Buffer, name = 'notes.md') =>
  t.request({
    method: 'POST',
    url: '/attachments',
    headers: { 'content-type': 'application/octet-stream', [ATTACHMENT_NAME_HEADER]: encodeURIComponent(name) },
    payload: content,
  });
const uploaded = async (content: string | Buffer, name?: string): Promise<AttachmentDTO> => {
  const res = await upload(content, name);
  expect(res.statusCode).toBe(201);
  return res.json();
};
const contentOf = async (id: string) => (await t.request({ method: 'GET', url: `/attachments/${id}/content` })).body;
const storedDirs = () => readdir(join(t.dataDir, ATTACHMENTS_DIR));
const officeFixture = (name: string) =>
  readFile(fileURLToPath(new URL(`../../../test/fixtures/office/${name}`, import.meta.url)));
const service = () => t.app.services.attachments;
const task = (id: string) => ({ kind: AttachmentOwnerKind.TaskInput, id });

async function addProject(files: Record<string, string>) {
  const repo = await createTestRepo({ files });
  const project = (await t.call(createProjectOp, { repoPath: repo.path })).body;
  return { repo, project };
}

describe('桌面文件引用', () => {
  it('大文件、压缩包和普通二进制只登记位置，移除及回收都保留原件', async () => {
    const ids: string[] = [];
    for (const [name, size] of [
      ['应用 日志.log', 2 * 1024 ** 3],
      ['服务.jar', 86 * 1024 ** 2],
      ['小包.zip', 80],
      ['二进制.bin', 7],
      ['大图.png', 6 * 1024 ** 2],
      ['表.xlsx', OFFICE_ATTACHMENT_BYTES_MAX + 1],
    ] as const) {
      const path = join(t.dataDir, name);
      await writeFile(path, '');
      await truncate(path, size);
      const { body: file, status } = await t.call(addLocalFileOp, { path });
      expect(status).toBe(201);
      expect(file).toMatchObject({
        name,
        source: 'local_file',
        format: 'raw',
        sizeBytes: size,
        meta: null,
        origin: null,
      });
      expect(file).not.toHaveProperty('localPath');
      expect((await t.call(getAttachmentOp, { id: file.id })).body.localPath).toBe(await realpath(path));
      expect(service().get(file.id)).toEqual(file);
      expect((await t.request({ method: 'GET', url: `/attachments/${file.id}/content` })).json().error.code).toBe(
        ErrorCode.AttachmentInvalidType,
      );
      ids.push(file.id);
    }
    expect(await storedDirs()).toEqual([]);
    expect(service().imageSources(service().assertBindable(ids, null))).toEqual([]);
    const [first, ...rest] = ids;
    if (!first) throw new Error('Missing file');
    await t.call(removeAttachmentOp, { id: first });
    service().bind(task('owner'), rest, null);
    clock.advance(ATTACHMENT_ORPHAN_TTL_MS + 1);
    await service().cleanup();
    expect(
      service()
        .listByOwner(task('owner'))
        .map((a) => a.id),
    ).toEqual(rest);
    service().release(AttachmentOwnerKind.TaskInput, ['owner']);
    await service().cleanup();
    expect((await stat(join(t.dataDir, '应用 日志.log'))).size).toBe(2 * 1024 ** 3);
    expect((await stat(join(t.dataDir, '服务.jar'))).size).toBe(86 * 1024 ** 2);
    expect((await t.call(getAttachmentOp, { id: ids[1] as string })).status).toBe(404);
  });
  it('小文件按内容保存快照，位置错误与实际解析失败仍返回原错误', async () => {
    const path = join(t.dataDir, '原文.txt');
    for (const invalid of [path, t.dataDir, 'relative.txt']) {
      expect((await t.call(addLocalFileOp, { path: invalid })).raw.json().error.code).toBe(
        ErrorCode.AttachmentSourceInvalid,
      );
    }
    await writeFile(path, '原记录');
    const { body: note } = await t.call(addLocalFileOp, { path });
    await writeFile(path, await officeFixture('sales.libreoffice.xlsx'));
    const { body: book } = await t.call(addLocalFileOp, { path });
    expect(await contentOf(note.id)).toBe('原记录');
    expect(book.meta).toMatchObject({ format: 'xlsx', formulas: 9 });
    await writeFile(path, Buffer.from([80, 75, 3, 4]));
    expect((await t.call(addLocalFileOp, { path })).raw.json().error.code).toBe(ErrorCode.AttachmentParseFailed);
    expect((await storedDirs()).sort()).toEqual([note.id, book.id].sort());
  });
});

describe('按需读取和原件传输', () => {
  const where = (attachment_id: string) =>
    service().readAttachment({ attachment_id, mode: AttachmentReadMode.Path, cursor: 0 });
  const original = async (id: string) => {
    const { file, sizeBytes } = await service().openOriginal(id);
    try {
      const bytes = await file.readFile();
      expect(bytes.length).toBe(sizeBytes);
      return bytes;
    } finally {
      await file.close();
    }
  };

  it('翻页保留跨界中文、emoji 与 BOM，逐字节续读到结尾，快照仍按字符计数', async () => {
    const path = join(t.dataDir, '跨页.log');
    await writeFile(path, '');
    await truncate(path, ATTACHMENT_BYTES_MAX + 1);
    const {
      body: { id },
    } = await t.call(addLocalFileOp, { path });
    const max = ATTACHMENT_READ_MAX_CHARS;
    const parts = [`\ufeff${'a'.repeat(max - 4)}`, `好${'b'.repeat(max - 6)}`, '🪴末页'];
    const text = parts.join('');
    const size = Buffer.byteLength(text);
    await writeFile(path, text);
    let cursor = 0;
    for (const part of parts) {
      const { body, status } = await t.call(previewAttachmentTextOp, { id, cursor });
      expect(status).toBe(200);
      const end = cursor + Buffer.byteLength(part);
      expect(body).toEqual({
        attachment_id: id,
        name: '跨页.log',
        text: part,
        total_chars: null,
        total_bytes: size,
        next_cursor: end === size ? null : end,
      });
      cursor = end;
    }
    expect((await service().read(id, size)).next_cursor).toBeNull();
    const snapshot = await uploaded('你好🪴');
    expect(await service().read(snapshot.id, 2)).toEqual({
      attachment_id: snapshot.id,
      name: 'notes.md',
      text: '🪴',
      total_chars: 4,
      next_cursor: null,
    });
    await expect(where(snapshot.id)).rejects.toMatchObject({ code: ErrorCode.AttachmentInvalidType });
    expect(readAttachmentInputSchema.safeParse({ attachment_id: id, path }).success).toBe(false);
  });

  it('重启后读取同一位置的新版本，路径仅在显式指定模式时返回，失效只影响此文件', async () => {
    const path = join(t.dataDir, '当前.jar');
    await writeFile(path, 'first');
    const {
      body: { id },
    } = await t.call(addLocalFileOp, { path });
    service().bind(task('handoff'), [id], null);
    const { dataDir } = t;
    await t.close();
    t = await createTestApp({ clock, dataDir });
    const updated = '新数据 42';
    await writeFile(path, updated);
    expect(await where(id)).toEqual({
      attachment_id: id,
      mode: 'path',
      name: '当前.jar',
      path: await realpath(path),
      total_bytes: Buffer.byteLength(updated),
    });
    expect(await original(id)).toEqual(Buffer.from(updated));
    expect(await service().read(id, 0)).not.toHaveProperty('path');
    expect(() => service().officeOriginalPath(id)).toThrowError(
      expect.objectContaining({ code: ErrorCode.AttachmentInvalidType }),
    );
    await rename(path, `${path}.old`);
    await expect(where(id)).rejects.toMatchObject({ code: ErrorCode.AttachmentSourceInvalid });
    await expect(service().read(id, 0)).rejects.toMatchObject({ code: ErrorCode.AttachmentSourceInvalid });
    await expect(where('missing')).rejects.toMatchObject({ code: ErrorCode.AttachmentNotFound });
    expect(service().listByOwner(task('handoff'))).toMatchObject([{ id }]);
  });

  it('含 NUL、无效或残缺 UTF-8 的当前页不当作文本，原件字节仍可读', async () => {
    const path = join(t.dataDir, '资料.zip');
    await writeFile(path, '');
    const {
      body: { id },
    } = await t.call(addLocalFileOp, { path });
    expect(await service().read(id, 0)).toMatchObject({ text: '', next_cursor: null, total_bytes: 0 });
    for (const bytes of [Buffer.from('a\0b'), Buffer.from([0xff]), Buffer.from([0xf0, 0x9f, 0x8c])]) {
      await writeFile(path, bytes);
      await expect(service().read(id, 0)).rejects.toMatchObject({ code: ErrorCode.AttachmentInvalidType });
      expect(await original(id)).toEqual(bytes);
    }
  });

  it('传输以工作簿原件为准，受限表格不提供通用内容、路径或原件', async () => {
    const bytes = await officeFixture('sales.libreoffice.xlsx');
    const { id } = await uploaded(bytes, '销售.xlsx');
    expect(await original(id)).toEqual(bytes);
    for (const visibility of [ExcelVisibility.Structure, ExcelVisibility.Headers]) {
      expect((await t.call(setExcelVisibilityOp, { id, visibility })).status).toBe(200);
      const denied = { code: ErrorCode.McpToolNotAllowed };
      await expect(service().read(id, 0)).rejects.toMatchObject(denied);
      await expect(where(id)).rejects.toMatchObject(denied);
      await expect(service().openOriginal(id)).rejects.toMatchObject(denied);
      expect((await t.call(previewAttachmentTextOp, { id, cursor: 0 })).raw.json().error.code).toBe(
        ErrorCode.McpToolNotAllowed,
      );
    }
  });
});

describe('上传', () => {
  it('UTF-8 文本按原样保存，可以读回元信息与内容', async () => {
    const text = '# 需求\n订单列表要能搜索\n';
    const attachment = await uploaded(text, '需求 说明.md');
    expect(attachment).toMatchObject({
      source: 'upload',
      name: '需求 说明.md',
      sizeBytes: Buffer.byteLength(text),
      origin: null,
    });
    expect((await t.call(getAttachmentOp, { id: attachment.id })).body).toEqual(attachment);
    expect(await contentOf(attachment.id)).toBe(text);
  });

  it('不是文本或超过大小时拒绝，不留下记录和文件', async () => {
    const invalid = [
      [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe]), ErrorCode.AttachmentInvalidType],
      ['a\0b', ErrorCode.AttachmentInvalidType],
    ] as const;
    for (const [content, code] of invalid) {
      expect((await upload(content)).json().error.code).toBe(code);
    }
    // Text keeps its own limit; a Word or Excel file may be larger (39 §10).
    const limits = [
      ['x'.repeat(ATTACHMENT_BYTES_MAX + 1), ATTACHMENT_BYTES_MAX],
      [Buffer.alloc(OFFICE_ATTACHMENT_BYTES_MAX + 1), OFFICE_ATTACHMENT_BYTES_MAX],
    ] as const;
    for (const [content, limit] of limits) {
      expect((await upload(content)).json().error).toMatchObject({
        code: ErrorCode.AttachmentTooLarge,
        details: { reason: 'bytes', limit },
      });
    }
    expect(await storedDirs()).toEqual([]);
  });

  it('GBK 编码的 CSV 按 GB18030 读出、存成 UTF-8；其他名字的非 UTF-8 文件仍被拒', async () => {
    const gbk = Buffer.from([0xc7, 0xf8, 0xd3, 0xf2, 0x2c, 0xbd, 0xf0, 0xb6, 0xee, 0x0a]); // 「区域,金额」
    const csv = await uploaded(gbk, '销售.csv');
    expect(await contentOf(csv.id)).toBe('区域,金额\n');
    expect((await upload(gbk, '销售.md')).json().error).toMatchObject({ details: { reason: 'not_text' } });
  });
});

describe('Word 与 Excel（39）', () => {
  it('Word 读成 Markdown：模型与内容接口读到的都是它，原件另存', async () => {
    const attachment = await uploaded(await officeFixture('report.libreoffice.docx'), '需求.docx');
    expect(attachment).toMatchObject({
      name: '需求.docx',
      format: 'docx',
      meta: { format: 'docx', headings: 3, tables: 1, images: 1 },
    });
    const text = await contentOf(attachment.id);
    expect(text).toContain('| order_id | string | 订单号 |');
    expect((await service().read(attachment.id, 0)).text).toBe(text);
    expect(service().promptSection([attachment], 'read_attachment')).toContain('# 订单导出需求');
    expect((await readdir(join(t.dataDir, ATTACHMENTS_DIR, attachment.id))).sort()).toEqual(['original', 'text.md']);
  });

  it('Excel 另存每个单元格，供预览与表格工具读取', async () => {
    const attachment = await uploaded(await officeFixture('sales.libreoffice.xlsx'), '销售.xlsx');
    expect(attachment).toMatchObject({ format: 'xlsx', meta: { formulas: 9, sheets: [{ name: '明细' }, {}, {}] } });
    expect(await contentOf(attachment.id)).toContain('## 工作表「汇总」');
    expect((await readdir(join(t.dataDir, ATTACHMENTS_DIR, attachment.id))).sort()).toEqual([
      'original',
      'overview.md',
      'text.md',
      'workbook.json',
    ]);
  });

  it('Excel 预览按工作表读前几行；工作表名不对或不是 Excel 时说明', async () => {
    const sales = await uploaded(await officeFixture('sales.libreoffice.xlsx'), '销售.xlsx');
    const notes = await uploaded('# 说明\n', 'notes.md');
    expect((await t.call(previewAttachmentSheetOp, { id: sales.id, sheet: '汇总' })).body).toMatchObject({
      name: '汇总',
      range: 'A1:B7',
      left: 1,
      columns: 2,
      merges: ['A1:B1'],
      totalRows: 7,
      rows: [
        { r: 1, cells: [{ c: 1, v: '区域汇总' }] },
        {},
        {},
        {},
        {},
        { r: 6, cells: [{ v: '合计' }, { v: 2791.5 }] },
        {},
      ],
    });
    for (const [id, sheet] of [
      [sales.id, '没有'],
      [notes.id, '明细'],
    ]) {
      const res = await t.call(previewAttachmentSheetOp, { id: id as string, sheet: sheet as string });
      expect([res.status, res.raw.json().error.code]).toEqual([400, ErrorCode.ValidationFailed]);
    }
  });

  it('旧格式、加密、损坏的文件被拒并说明原因，不留下记录和文件', async () => {
    const broken = makeZip([
      {
        name: '[Content_Types].xml',
        content:
          '<Types><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
      },
      { name: 'word/document.xml', content: '<w:document' },
    ]);
    const cases = [
      [await officeFixture('report.doc'), ErrorCode.AttachmentInvalidType, 'legacy_office'],
      [await officeFixture('report.encrypted.docx'), ErrorCode.AttachmentInvalidType, 'encrypted'],
      [broken, ErrorCode.AttachmentParseFailed, 'corrupt'],
    ] as const;
    for (const [content, code, reason] of cases) {
      expect((await upload(content, 'x.docx')).json().error).toMatchObject({ code, details: { reason } });
    }
    await service().settled();
    expect(await storedDirs()).toEqual([]);
  });
});

describe('项目文件快照', () => {
  it('保存读取时的内容与来源；之后文件改变不影响它', async () => {
    const { repo, project } = await addProject({ 'src/order.ts': 'line 1\nline 2\nline 3\nline 4\n' });
    const whole = (await t.call(snapshotProjectFileOp, { projectId: project.id, path: 'src/order.ts' })).body;
    const part = (
      await t.call(snapshotProjectFileOp, { projectId: project.id, path: 'src/order.ts', lines: { from: 2, to: 3 } })
    ).body;
    await writeFile(join(repo.path, 'src/order.ts'), 'changed\n');

    expect(whole).toMatchObject({
      source: 'project_file',
      name: 'order.ts',
      origin: { projectId: project.id, taskId: null, path: 'src/order.ts', lines: null },
    });
    expect(part.name).toBe('order.ts:2-3');
    expect(await contentOf(whole.id)).toBe('line 1\nline 2\nline 3\nline 4\n');
    expect(await contentOf(part.id)).toBe('line 2\nline 3\n');
  });

  it('项目目录之外、.git 里、不存在的文件、超出末尾的行号与没有工作区的任务都拒绝', async () => {
    const { repo, project } = await addProject({ 'a.ts': 'one\n' });
    const outside = await createTestRepo({ files: { 'secret.txt': 'secret\n' } });
    await symlink(join(outside.path, 'secret.txt'), join(repo.path, 'link.txt'));
    const requests = [
      { path: '../outside.txt' },
      { path: join(outside.path, 'secret.txt') },
      { path: 'link.txt' },
      { path: '.git/config' },
      { path: 'missing.ts' },
      { path: 'a.ts', lines: { from: 1, to: 2 } },
      { path: 'a.ts', taskId: 'no-such-task' },
    ];
    for (const request of requests) {
      const res = await t.call(snapshotProjectFileOp, { projectId: project.id, ...request });
      expect(res.body).toMatchObject({ error: { code: ErrorCode.AttachmentSourceInvalid } });
    }
  });
});

describe('项目里的 Word 与 Excel（39 §7.3）', () => {
  it('快照按上传同样读出文字，记下来源；不能选行范围', async () => {
    const { repo, project } = await addProject({});
    await writeFile(join(repo.path, '销售.xlsx'), await officeFixture('sales.libreoffice.xlsx'));
    await repo.git('add', '-A');
    await repo.git('commit', '-q', '-m', 'sales');
    const snapshot = (await t.call(snapshotProjectFileOp, { projectId: project.id, path: '销售.xlsx' })).body;
    expect(snapshot).toMatchObject({
      source: 'project_file',
      name: '销售.xlsx',
      format: 'xlsx',
      meta: { sheets: [{ name: '明细' }, {}, {}] },
      origin: { path: '销售.xlsx', lines: null },
    });
    expect(await contentOf(snapshot.id)).toContain('## 工作表「明细」');
    const ranged = await t.call(snapshotProjectFileOp, {
      projectId: project.id,
      path: '销售.xlsx',
      lines: { from: 1, to: 2 },
    });
    expect([ranged.status, ranged.raw.json().error.code]).toEqual([400, ErrorCode.ValidationFailed]);
  });
});

describe('引用与清理', () => {
  it('被引用的附件一直保留；最后一个引用释放、超过保留时间后才删除', async () => {
    const attachment = await uploaded('shared\n');
    service().bind(task('t1'), [attachment.id], 'project');
    service().bind({ kind: AttachmentOwnerKind.AssistantMessage, id: 'c1' }, [attachment.id], null);
    expect((await t.call(removeAttachmentOp, { id: attachment.id })).status).toBe(400);

    clock.advance(ATTACHMENT_ORPHAN_TTL_MS + HOUR);
    service().release(AttachmentOwnerKind.TaskInput, ['t1']);
    await service().cleanup();
    expect(service().listByOwner({ kind: AttachmentOwnerKind.AssistantMessage, id: 'c1' })).toEqual([attachment]);

    service().release(AttachmentOwnerKind.AssistantMessage, ['c1']);
    await service().cleanup();
    expect((await t.call(getAttachmentOp, { id: attachment.id })).status).toBe(404);
    expect(await storedDirs()).toEqual([]);
  });

  it('未发送的附件超过保留时间后删除，之后再发送它得到 ATTACHMENT_NOT_FOUND', async () => {
    const old = await uploaded('old\n');
    clock.advance(ATTACHMENT_ORPHAN_TTL_MS + HOUR);
    const recent = await uploaded('recent\n');
    await service().cleanup();

    expect((await t.call(getAttachmentOp, { id: old.id })).status).toBe(404);
    expect(await storedDirs()).toEqual([recent.id]);
    expect(() => service().bind(task('t1'), [old.id, recent.id], 'project')).toThrow(
      expect.objectContaining({ code: ErrorCode.AttachmentNotFound }),
    );
    expect(service().listByOwner(task('t1'))).toEqual([]);
  });

  it('同时进行的清理与移除互不干扰', async () => {
    const orphans = await Promise.all(['a\n', 'b\n', 'c\n'].map((text) => uploaded(text)));
    const draft = await uploaded('draft\n');
    clock.advance(ATTACHMENT_ORPHAN_TTL_MS + HOUR);
    await Promise.all([service().cleanup(), service().cleanup(), t.call(removeAttachmentOp, { id: draft.id })]);
    for (const { id } of orphans) expect((await t.call(getAttachmentOp, { id })).status).toBe(404);
    expect(await storedDirs()).toEqual([]);
  });

  it('没有记录的残留目录按年龄清理', async () => {
    const dir = join(t.dataDir, ATTACHMENTS_DIR, 'left-by-a-crash');
    await writeFile(`${dir}.keep`, '');
    await utimes(`${dir}.keep`, new Date(clock.now()), new Date(clock.now()));
    const stale = new Date(clock.now() - ATTACHMENT_ORPHAN_TTL_MS - HOUR);
    await writeFile(dir, '');
    await utimes(dir, stale, stale);
    await service().cleanup();
    expect(await storedDirs()).toEqual(['left-by-a-crash.keep']);
  });

  it('按顺序绑定；一次最多 ATTACHMENTS_PER_INPUT_MAX 个', async () => {
    const [a, b] = [await uploaded('a\n', 'a.md'), await uploaded('b\n', 'b.md')];
    service().bind(task('t1'), [b.id, a.id], 'project');
    expect(
      service()
        .listByOwner(task('t1'))
        .map((x) => x.name),
    ).toEqual(['b.md', 'a.md']);

    const many = Array.from({ length: ATTACHMENTS_PER_INPUT_MAX + 1 }, () => a.id);
    expect(() => service().bind(task('t2'), many, 'project')).toThrow(
      expect.objectContaining({ code: ErrorCode.AttachmentTooLarge }),
    );
  });

  it('未发送的附件可以移除', async () => {
    const attachment = await uploaded('draft\n');
    expect((await t.call(removeAttachmentOp, { id: attachment.id })).status).toBe(204);
    expect((await t.call(getAttachmentOp, { id: attachment.id })).status).toBe(404);
    expect(await storedDirs()).toEqual([]);
  });
});
