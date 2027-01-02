import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { PromptName, type Prompts, renderTemplate } from '@aw/builtin';
import {
  AppError,
  ATTACHMENT_BYTES_MAX,
  ATTACHMENT_CLEANUP_INTERVAL_MS,
  ATTACHMENT_ORPHAN_TTL_MS,
  ATTACHMENT_PROMPT_MAX_CHARS,
  ATTACHMENT_READ_MAX_CHARS,
  ATTACHMENTS_DIR,
  ATTACHMENTS_PER_INPUT_MAX,
  type AttachmentDTO,
  AttachmentFormat,
  AttachmentLimit,
  type AttachmentOwnerKind,
  AttachmentReadMode,
  AttachmentRejection,
  AttachmentSource,
  type AttachmentTextPage,
  type ConventionEvidenceOrigin,
  ErrorCode,
  ExcelVisibility,
  imageMimeByFormat,
  type KnowledgeAttachmentOrigin,
  MCP_ASSISTANT_TOOL_PREFIX,
  McpToolName,
  OFFICE_ATTACHMENT_BYTES_MAX,
  OFFICE_PREVIEW_ROWS,
  type OfficeMeta,
  type QuerySheetInput,
  type QuerySheetOutput,
  type ReadAttachmentInput,
  type ReadAttachmentOutput,
  type ReadSheetInput,
  type ReadSheetOutput,
  type SheetPreviewDTO,
  type SnapshotProjectFileRequest,
  WORKSPACE_REFERENCES_MAX,
  type WorkspaceReference,
} from '@aw/shared';
import type { Clock } from '../../core/clock.ts';
import type { Db } from '../../core/db/database.ts';
import type { UnitOfWork } from '../../core/db/unit-of-work.ts';
import type { Logger } from '../../core/logger.ts';
import { linesOf, locateRepoFile } from '../../core/repo-files.ts';
import {
  detectFormat,
  OFFICE_TEXT_FILE,
  type Office,
  type OfficeFormat,
  OVERVIEW_FILE,
  WORKBOOK_FILE,
} from '../office/index.ts';
import type { ProjectsService } from '../projects/index.ts';
import type { WorktreesService } from '../worktrees/index.ts';
import { isJfr, JFR_TEXT_FILE, printJfr } from './attachments.jfr.ts';
import { openLocalFile, readLocalPage, selectedFile } from './attachments.local.ts';
import { createAttachmentsRepo, type Owner } from './attachments.repo.ts';

export type AttachmentsServiceDeps = {
  env: NodeJS.ProcessEnv;
  db: Db;
  unit: UnitOfWork;
  clock: Clock;
  log: Logger;
  projects: ProjectsService;
  worktrees: WorktreesService;
  prompts: Prompts;
  office: Office;
  dataDir: string;
};

const ORIGINAL = 'original';
const JFR_ORIGINAL = 'original.jfr';
const PNG_SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex');
const JPEG_SIGNATURE = Buffer.from('ffd8ff', 'hex');

function imageFormat(bytes: Buffer) {
  if (bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) return AttachmentFormat.Png;
  if (bytes.subarray(0, JPEG_SIGNATURE.length).equals(JPEG_SIGNATURE)) return AttachmentFormat.Jpeg;
  return undefined;
}
const tooLarge = (reason: AttachmentLimit, limit: number) =>
  new AppError(ErrorCode.AttachmentTooLarge, `Attachment ${reason} limit exceeded`, { reason, limit });
/** Names whose text may come from Excel or Notepad on Chinese Windows, in GBK (D194). */
const LEGACY_TEXT_NAME = /\.(csv|tsv|txt)$/i;

/** File names go into attribute values of the prompt's `<attachment>` tags. */
const attr = (value: string) => value.replaceAll('&', '&amp;').replaceAll('"', '&quot;');

const decode = (encoding: string, bytes: Uint8Array) => {
  try {
    return new TextDecoder(encoding, { fatal: true }).decode(bytes);
  } catch {
    // Translation: a decoding failure is the caller's "not text".
    return undefined;
  }
};

/**
 * Text is strict UTF-8 without NUL bytes, whatever the name or MIME type says (30 §3.1). A `.csv` / `.tsv` / `.txt`
 * that is not UTF-8 is read as GB18030 instead (39 §4); it is stored as UTF-8.
 */
export function asText(bytes: Uint8Array, name: string): string {
  const text = decode('utf-8', bytes) ?? (LEGACY_TEXT_NAME.test(name) ? decode('gb18030', bytes) : undefined);
  if (text === undefined || text.includes('\0')) {
    throw new AppError(ErrorCode.AttachmentInvalidType, 'Not text', { reason: AttachmentRejection.NotText });
  }
  return text;
}

type SnapshotContent =
  | { format: typeof AttachmentFormat.Text; text: string }
  | { format: OfficeFormat | typeof AttachmentFormat.Jfr | typeof AttachmentFormat.Png | typeof AttachmentFormat.Jpeg };

/** 共用识别结果。无路径上传要解释拒绝原因，桌面选择可保留未解析的原件。 */
function identify(name: string, bytes: Buffer): SnapshotContent | AppError {
  try {
    const format = isJfr(bytes) ? AttachmentFormat.Jfr : (imageFormat(bytes) ?? detectFormat(bytes));
    if (format === AttachmentFormat.Docx || format === AttachmentFormat.Xlsx) return { format };
    if (bytes.length > ATTACHMENT_BYTES_MAX) return tooLarge(AttachmentLimit.Bytes, ATTACHMENT_BYTES_MAX);
    return format === AttachmentFormat.Text ? { format, text: asText(bytes, name) } : { format };
  } catch (error) {
    if (error instanceof AppError && error.code === ErrorCode.AttachmentInvalidType) return error;
    throw error;
  }
}

/** Saves, references and cleans up attachments (30). Owners scope who may see them; this module only checks ids. */
export function createAttachmentsService({
  env,
  db,
  unit,
  clock,
  log,
  projects,
  worktrees,
  prompts,
  office,
  dataDir,
}: AttachmentsServiceDeps) {
  const repo = createAttachmentsRepo(db);
  const root = join(dataDir, ATTACHMENTS_DIR);
  const dirOf = (id: string) => join(root, id);

  function require(id: string): AttachmentDTO {
    const attachment = repo.find(id);
    if (attachment === undefined)
      throw new AppError(ErrorCode.AttachmentNotFound, `Attachment ${id} not found`, { id });
    return attachment;
  }

  /** The original is complete on disk before its row exists: a row always means a readable attachment (30 §3.1). */
  async function save(attachment: AttachmentDTO, content: string | Buffer): Promise<AttachmentDTO> {
    const dir = dirOf(attachment.id);
    await mkdir(dir, { recursive: true });
    const partial = join(dir, `${ORIGINAL}.partial`);
    await writeFile(partial, content);
    await rename(partial, join(dir, ORIGINAL));
    repo.insert(attachment);
    return attachment;
  }

  const snapshotPath = (id: string) => join(dirOf(id), ORIGINAL);
  function originalPath(attachment: AttachmentDTO) {
    if (attachment.source === AttachmentSource.LocalFile) return repo.localPath(attachment.id);
    return attachment.format === AttachmentFormat.Jfr
      ? join(dirOf(attachment.id), JFR_ORIGINAL)
      : snapshotPath(attachment.id);
  }
  /** 图片原件通过与文本相同的受认证附件路由读取。 */
  const contentPath = (attachment: AttachmentDTO) =>
    attachment.format === AttachmentFormat.Jfr
      ? join(dirOf(attachment.id), JFR_TEXT_FILE)
      : attachment.meta === null
        ? snapshotPath(attachment.id)
        : join(dirOf(attachment.id), OFFICE_TEXT_FILE);

  async function saveJfr(name: string, bytes: Buffer): Promise<AttachmentDTO> {
    const id = randomUUID();
    const dir = dirOf(id);
    await mkdir(dir, { recursive: true });
    // JDK 的 jfr print 要求磁盘文件名使用 .jfr 后缀。
    const original = join(dir, JFR_ORIGINAL);
    await writeFile(original, bytes);
    try {
      await printJfr(original, join(dir, JFR_TEXT_FILE), env);
    } catch (error) {
      await rm(dir, { recursive: true, force: true });
      throw error;
    }
    const attachment: AttachmentDTO = {
      id,
      name,
      sizeBytes: bytes.length,
      source: AttachmentSource.Upload,
      origin: null,
      format: AttachmentFormat.Jfr,
      meta: null,
      createdAt: clock.now(),
    };
    repo.insert(attachment);
    return attachment;
  }

  /**
   * Synchronous: prompts are rendered where a step is dispatched, which must not wait (the text of an attachment is
   * bounded by `ATTACHMENT_BYTES_MAX` or `OFFICE_CELLS_MAX`).
   */
  const textOf = (attachment: AttachmentDTO) => readFileSync(contentPath(attachment), 'utf8');

  /**
   * A Word or Excel file (39 §5): the original and what the worker reads out of it are on disk before the row exists.
   * A failed parse leaves nothing behind.
   */
  async function saveOffice(
    name: string,
    format: OfficeFormat,
    bytes: Buffer,
    from: Pick<AttachmentDTO, 'source' | 'origin'> = { source: AttachmentSource.Upload, origin: null },
  ): Promise<AttachmentDTO> {
    const id = randomUUID();
    const dir = dirOf(id);
    await mkdir(dir, { recursive: true });
    const original = join(dir, ORIGINAL);
    await writeFile(original, bytes);
    let meta: OfficeMeta;
    try {
      meta = await office.parse(format, original, dir);
    } catch (err) {
      // Cleanup: the directory has no row, so nothing else will look for it.
      await serialized(() => rm(dir, { recursive: true, force: true }));
      throw err;
    }
    const attachment: AttachmentDTO = {
      id,
      ...from,
      name,
      sizeBytes: bytes.byteLength,
      format,
      meta,
      createdAt: clock.now(),
    };
    repo.insert(attachment);
    return attachment;
  }

  /**
   * One attachment as the prompt shows it: whole, or its first `budget` characters and where to continue. An Excel
   * workbook shows its overview instead (39 §6.1), cut at a line when it must be; the sheet tools read the rest.
   */
  function promptItem(attachment: AttachmentDTO, text: string, budget: number): string {
    const path =
      attachment.origin !== null && 'path' in attachment.origin ? ` path="${attr(attachment.origin.path)}"` : '';
    const head = `<attachment attachment_id="${attachment.id}" name="${attr(attachment.name)}" source="${attachment.source}"${path}`;
    if (attachment.source === AttachmentSource.LocalFile) return `${head} size_bytes="${attachment.sizeBytes}" />`;
    if (attachment.meta?.format === AttachmentFormat.Xlsx) {
      const sheets =
        ` format="xlsx" sheets="${attachment.meta.sheets.length}"` +
        (privateExcel(attachment) ? ' structure_only="true"' : '');
      const shown = text.length <= budget ? text : `${text.slice(0, Math.max(0, text.lastIndexOf('\n', budget)))}\n…`;
      return `${head}${sheets}>\n${shown}\n</attachment>`;
    }
    if (imageMimeByFormat[attachment.format] !== undefined) return `${head} format="${attachment.format}" />`;
    const format = attachment.format === AttachmentFormat.Text ? '' : ` format="${attachment.format}"`;
    if (text.length <= budget) return `${head}${format}>\n${text}\n</attachment>`;
    return `${head}${format} shown="first ${budget} of ${text.length} characters" cursor="${budget}">\n${text.slice(0, budget)}\n</attachment>`;
  }

  /** The parsed cells of an Excel attachment, for the sheet tools (39 §6.2). */
  function privateExcel(attachment: AttachmentDTO) {
    return (
      attachment.meta?.format === AttachmentFormat.Xlsx &&
      attachment.meta.visibility !== undefined &&
      attachment.meta.visibility !== ExcelVisibility.Standard
    );
  }
  function modelReadable(id: string) {
    const attachment = require(id);
    if (privateExcel(attachment))
      throw new AppError(
        ErrorCode.McpToolNotAllowed,
        'This workbook is structure-only. Use run_excel_script for local processing.',
      );
    return attachment;
  }
  async function openOriginal(attachment: AttachmentDTO) {
    const original = await openLocalFile(originalPath(attachment), attachment.source !== AttachmentSource.LocalFile);
    return { ...original, name: attachment.name };
  }

  async function read(id: string, cursor: number): Promise<AttachmentTextPage> {
    const attachment = modelReadable(id);
    if (attachment.source === AttachmentSource.LocalFile) {
      const { file, sizeBytes, name } = await openOriginal(attachment);
      try {
        return { attachment_id: id, name, ...(await readLocalPage(file, sizeBytes, cursor)) };
      } finally {
        await file.close();
      }
    }
    if (imageMimeByFormat[attachment.format] !== undefined) {
      throw new AppError(ErrorCode.AttachmentInvalidType, 'Use analyze_image to read a PNG or JPEG attachment', {
        id,
      });
    }
    const text = textOf(attachment);
    const end = cursor + ATTACHMENT_READ_MAX_CHARS;
    return {
      attachment_id: id,
      name: attachment.name,
      text: text.slice(cursor, end),
      total_chars: text.length,
      next_cursor: end < text.length ? end : null,
    };
  }

  function workbookOf(id: string, local = false): string {
    const attachment = local ? require(id) : modelReadable(id);
    if (attachment.format !== AttachmentFormat.Xlsx) {
      const message = `${attachment.name} is not an Excel workbook; read it with read_attachment`;
      throw new AppError(ErrorCode.ValidationFailed, message, { issues: [{ path: ['attachment_id'], message }] });
    }
    return join(dirOf(id), WORKBOOK_FILE);
  }

  function saveSnapshot(name: string, bytes: Buffer, content: SnapshotContent) {
    const { format } = content;
    if (format === AttachmentFormat.Jfr) return saveJfr(name, bytes);
    if (format === AttachmentFormat.Docx || format === AttachmentFormat.Xlsx) return saveOffice(name, format, bytes);
    return save(
      {
        id: randomUUID(),
        source: AttachmentSource.Upload,
        name,
        sizeBytes: bytes.length,
        origin: null,
        format,
        meta: null,
        createdAt: clock.now(),
      },
      content.format === AttachmentFormat.Text ? content.text : bytes,
    );
  }

  /** The worktree of `taskId` when given, else the project's main working tree (30 §2.1). */
  function rootOf(projectId: string, taskId: string | undefined) {
    if (taskId === undefined) return { path: projects.getRepository(projectId).repoPath };
    projects.getRecord(projectId);
    const worktree = worktrees.readyByTask(taskId, projectId);
    if (worktree === undefined) {
      throw new AppError(ErrorCode.AttachmentSourceInvalid, 'The task has no worktree in this project', {
        projectId,
        taskId,
      });
    }
    return { path: worktree.path, revalidate: () => worktrees.assertCurrentCheckout(worktree) };
  }

  /**
   * Directory removals run one after another: a cleanup round lists the directories and then looks at each, so a
   * removal running alongside it would take a directory away under its feet.
   */
  let removals: Promise<unknown> = Promise.resolve();
  function serialized(work: () => Promise<void>): Promise<void> {
    // The previous step's failure belongs to its own caller; the next step runs either way.
    const step = removals.then(work, work);
    removals = step;
    return step;
  }

  async function cleanRound(): Promise<void> {
    const before = clock.now() - ATTACHMENT_ORPHAN_TTL_MS;
    // Rows go first, in one transaction: a send binding the same attachment either committed its reference before
    // (the row is kept) or finds no row (ATTACHMENT_NOT_FOUND); no reference can end up without its original (30 §4).
    const deleted = unit.transact(() => repo.deleteOrphans(before));
    await Promise.all(deleted.map((id) => rm(dirOf(id), { recursive: true, force: true })));
    const known = repo.ids();
    const entries = await readdir(root);
    // Directories without a row: an earlier round failed to remove them, or an upload never completed.
    const leftovers = await Promise.all(
      entries
        .filter((entry) => !known.has(entry))
        .map(async (entry) => ((await stat(join(root, entry))).mtimeMs < before ? entry : undefined)),
    );
    const stale = leftovers.filter((entry) => entry !== undefined);
    await Promise.all(stale.map((entry) => rm(join(root, entry), { recursive: true, force: true })));
    if (deleted.length > 0 || stale.length > 0) {
      log.info({ deleted: deleted.length, removedDirs: stale.length }, 'attachments cleaned up');
    }
  }

  const cleanup = () => serialized(cleanRound);

  let cancel: (() => void) | undefined;
  function tick(): void {
    cleanup().catch((err: unknown) => {
      // A failed round leaves its leftovers to the next one (30 §4); a person looks at the log.
      log.error({ err }, 'attachment cleanup failed');
    });
    cancel = clock.schedule(ATTACHMENT_CLEANUP_INTERVAL_MS, tick);
  }

  return {
    /** Ensures the directory exists, then cleans up now and every `ATTACHMENT_CLEANUP_INTERVAL_MS`. */
    async startCleanup(): Promise<void> {
      await mkdir(root, { recursive: true });
      tick();
    },
    stopCleanup(): void {
      cancel?.();
      cancel = undefined;
    },
    /** Resolves once the removals queued so far ended, however they ended (their callers hear about failures). */
    settled: async (): Promise<void> => {
      await removals.then(
        () => undefined,
        () => undefined,
      );
    },
    cleanup,

    get: require,
    modelReadable,
    detail(id: string) {
      const attachment = require(id);
      return attachment.source === AttachmentSource.LocalFile
        ? { ...attachment, localPath: originalPath(attachment) }
        : attachment;
    },
    async addLocalFile(path: string) {
      const { name, localPath, sizeBytes, bytes } = await selectedFile(path);
      if (bytes !== undefined) {
        const identified = identify(name, bytes);
        if (!(identified instanceof AppError)) {
          try {
            return await saveSnapshot(name, bytes, identified);
          } catch (error) {
            if (
              !(
                error instanceof AppError &&
                error.code === ErrorCode.AttachmentTooLarge &&
                (error.details?.reason === AttachmentLimit.Cells || error.details?.reason === AttachmentLimit.Unzipped)
              )
            )
              throw error;
          }
        }
      }
      const attachment: AttachmentDTO = {
        id: randomUUID(),
        name,
        sizeBytes,
        source: AttachmentSource.LocalFile,
        format: AttachmentFormat.Raw,
        origin: null,
        meta: null,
        createdAt: clock.now(),
      };
      repo.insert(attachment, localPath);
      return attachment;
    },
    async setExcelVisibility(id: string, visibility: ExcelVisibility) {
      const attachment = require(id);
      if (attachment.meta?.format !== AttachmentFormat.Xlsx || repo.isReferenced(id))
        throw new AppError(ErrorCode.ValidationFailed, 'Only unsent Excel attachments can change visibility');
      const { modelStructure: _old, ...fields } = attachment.meta;
      const meta =
        visibility === ExcelVisibility.Standard
          ? { ...fields, visibility }
          : {
              ...fields,
              visibility,
              modelStructure: await office.structure(workbookOf(id, true), visibility === ExcelVisibility.Headers),
            };
      if (!repo.updateDraftMeta(id, meta))
        throw new AppError(ErrorCode.ValidationFailed, 'Excel draft is no longer available');
      return { ...attachment, meta };
    },
    excelSource(id: string) {
      const attachment = require(id);
      if (attachment.format !== AttachmentFormat.Xlsx)
        throw new AppError(ErrorCode.ValidationFailed, 'Expected an Excel attachment');
      return { name: attachment.name, path: snapshotPath(id), structureOnly: privateExcel(attachment) };
    },
    /** 附件预览读取文字或图片原件，路径不进入 DTO。 */
    content(id: string) {
      const attachment = require(id);
      if (attachment.source === AttachmentSource.LocalFile)
        throw new AppError(ErrorCode.AttachmentInvalidType, 'A local reference is not a snapshot');
      return {
        path: contentPath(attachment),
        mime: imageMimeByFormat[attachment.format] ?? 'text/plain; charset=utf-8',
      };
    },
    /** 调用者先用当前任务或对话校验附件所有权。 */
    image(id: string) {
      const attachment = require(id);
      const mime = imageMimeByFormat[attachment.format];
      if (mime === undefined) {
        throw new AppError(ErrorCode.AttachmentInvalidType, 'The attachment is not a PNG or JPEG image', { id });
      }
      return { name: attachment.name, mime, path: snapshotPath(id) };
    },
    /** 列出附件中的 PNG / JPEG 原图元数据，供支持图片输入的主会话直接发送（30 §3.2）。 */
    imageSources(attachments: readonly AttachmentDTO[]) {
      return attachments.flatMap((attachment) => {
        const mime = imageMimeByFormat[attachment.format];
        return mime === undefined ? [] : [{ mime, filename: attachment.name, path: snapshotPath(attachment.id) }];
      });
    },
    /** 读取附件中的 PNG / JPEG 原图字节，供支持图片输入的主会话直接发送（30 §3.2）。 */
    async readPromptImages(attachments: readonly AttachmentDTO[], signal?: AbortSignal) {
      const sources = this.imageSources(attachments);
      return Promise.all(
        sources.map(async ({ mime, filename, path }) => ({
          mime,
          filename,
          data: await readFile(path, signal === undefined ? undefined : { signal }),
        })),
      );
    },

    /**
     * One upload (11 §14.1): the body is read up to the larger, Word and Excel limit; what it is decides its own
     * limit and how it is checked (39 §4), all before anything is stored.
     */
    async upload(name: string, body: AsyncIterable<Uint8Array>, declaredBytes: number | undefined) {
      if (declaredBytes !== undefined && declaredBytes > OFFICE_ATTACHMENT_BYTES_MAX) {
        throw tooLarge(AttachmentLimit.Bytes, OFFICE_ATTACHMENT_BYTES_MAX);
      }
      const chunks: Uint8Array[] = [];
      let size = 0;
      for await (const chunk of body) {
        size += chunk.byteLength;
        if (size > OFFICE_ATTACHMENT_BYTES_MAX) throw tooLarge(AttachmentLimit.Bytes, OFFICE_ATTACHMENT_BYTES_MAX);
        chunks.push(chunk);
      }
      const bytes = Buffer.concat(chunks);
      const identified = identify(name, bytes);
      if (identified instanceof AppError) throw identified;
      return saveSnapshot(name, bytes, identified);
    },

    saveConventionEvidence(origin: ConventionEvidenceOrigin, text: string): Promise<AttachmentDTO> {
      const bytes = Buffer.from(text, 'utf8');
      if (bytes.length > ATTACHMENT_BYTES_MAX) throw tooLarge(AttachmentLimit.Bytes, ATTACHMENT_BYTES_MAX);
      return save(
        {
          id: randomUUID(),
          source: AttachmentSource.ConventionEvidence,
          name: '项目约定来源.txt',
          sizeBytes: bytes.length,
          origin,
          format: AttachmentFormat.Text,
          meta: null,
          createdAt: origin.readAt,
        },
        asText(bytes, '项目约定来源.txt'),
      );
    },

    saveKnowledgeAnswer(name: string, origin: KnowledgeAttachmentOrigin, text: string): Promise<AttachmentDTO> {
      const bytes = Buffer.from(text, 'utf8');
      if (bytes.length > ATTACHMENT_BYTES_MAX) throw tooLarge(AttachmentLimit.Bytes, ATTACHMENT_BYTES_MAX);
      return save(
        {
          id: randomUUID(),
          source: AttachmentSource.KnowledgeAnswer,
          name,
          sizeBytes: bytes.length,
          origin,
          format: AttachmentFormat.Text,
          meta: null,
          createdAt: origin.readAt,
        },
        asText(bytes, name),
      );
    },

    /** 工作区已核对版本，直接保存同一份内容，避免二次读盘时版本变化。 */
    saveWorkspaceFile(projectId: string, { workspaceId, path, lines, version }: WorkspaceReference, text: string) {
      const now = clock.now();
      const sizeBytes = Buffer.byteLength(text);
      if (sizeBytes > ATTACHMENT_BYTES_MAX) throw tooLarge(AttachmentLimit.Bytes, ATTACHMENT_BYTES_MAX);
      return save(
        {
          id: randomUUID(),
          source: AttachmentSource.ProjectFile,
          name: basename(path) + (lines === undefined ? '' : `:${lines.from}-${lines.to}`),
          sizeBytes,
          origin: { projectId, workspaceId, version, path, lines: lines ?? null, taskId: null, readAt: now },
          format: AttachmentFormat.Text,
          meta: null,
          createdAt: now,
        },
        text,
      );
    },
    /** A snapshot of a project file (30 §2.1): later changes to the file do not change it. */
    async snapshotProjectFile(
      { projectId, taskId, path, lines }: SnapshotProjectFileRequest,
      workspace?: { workspaceId: string; file: { real: string; relativePath: string } },
    ): Promise<AttachmentDTO> {
      // 工作区实路径只能由会话模块在仓库锁内提供，绝不从请求体读取。
      const source = workspace ?? rootOf(projectId, taskId);
      const file = 'file' in source ? source.file : await locateRepoFile(source.path, path);
      if (typeof file === 'string') {
        throw new AppError(ErrorCode.AttachmentSourceInvalid, `${path} cannot be read`, { path, reason: file });
      }
      if ((await stat(file.real)).size > OFFICE_ATTACHMENT_BYTES_MAX) {
        throw tooLarge(AttachmentLimit.Bytes, OFFICE_ATTACHMENT_BYTES_MAX);
      }
      const bytes = await readFile(file.real);
      if ('revalidate' in source) source.revalidate?.();
      const origin = {
        projectId,
        ...(workspace && { workspaceId: workspace.workspaceId }),
        taskId: taskId ?? null,
        path: file.relativePath,
        lines: lines ?? null,
        readAt: clock.now(),
      };
      const image = imageFormat(bytes);
      if (image !== undefined) {
        if (bytes.length > ATTACHMENT_BYTES_MAX) throw tooLarge(AttachmentLimit.Bytes, ATTACHMENT_BYTES_MAX);
        if (lines !== undefined) {
          throw new AppError(ErrorCode.ValidationFailed, 'Attach an image whole, without a line range');
        }
        return save(
          {
            id: randomUUID(),
            source: AttachmentSource.ProjectFile,
            name: basename(file.relativePath),
            sizeBytes: bytes.length,
            origin,
            format: image,
            meta: null,
            createdAt: origin.readAt,
          },
          bytes,
        );
      }
      const format = detectFormat(bytes);
      // A project's Word and Excel files are read like uploads (39 §7.3); they have no lines to pick.
      if (format !== AttachmentFormat.Text) {
        if (lines !== undefined) {
          const message = 'A Word or Excel file is attached whole, without a line range';
          throw new AppError(ErrorCode.ValidationFailed, message, { issues: [{ path: ['lines'], message }] });
        }
        return saveOffice(basename(file.relativePath), format, bytes, { source: AttachmentSource.ProjectFile, origin });
      }
      if (workspace)
        throw new AppError(ErrorCode.ValidationFailed, 'Workspace text requires a versioned file reference', {
          path: file.relativePath,
        });
      if (bytes.length > ATTACHMENT_BYTES_MAX) throw tooLarge(AttachmentLimit.Bytes, ATTACHMENT_BYTES_MAX);
      let content = asText(bytes, file.relativePath);
      if (lines !== undefined) {
        const all = linesOf(content);
        if (lines.to > all.length) {
          throw new AppError(ErrorCode.AttachmentSourceInvalid, 'Line range beyond the end of the file', {
            path,
            lineCount: all.length,
          });
        }
        content = `${all.slice(lines.from - 1, lines.to).join('\n')}\n`;
      }
      const name = basename(file.relativePath) + (lines === undefined ? '' : `:${lines.from}-${lines.to}`);
      return save(
        {
          id: randomUUID(),
          source: AttachmentSource.ProjectFile,
          name,
          sizeBytes: Buffer.byteLength(content),
          origin,
          format: AttachmentFormat.Text,
          meta: null,
          createdAt: origin.readAt,
        },
        content,
      );
    },

    /** Removes an attachment that was not sent; the row before the file, as in `cleanup`. */
    async remove(id: string): Promise<void> {
      unit.transact(() => {
        require(id);
        if (repo.isReferenced(id)) {
          throw new AppError(ErrorCode.ValidationFailed, 'A sent attachment cannot be removed', { id });
        }
        repo.delete(id);
      });
      await serialized(() => rm(dirOf(id), { recursive: true, force: true }));
    },

    /** 准备输入或委派前先核对项目范围，按用户选择的顺序返回已检查的材料。 */
    assertBindable(attachmentIds: readonly string[], projectId: string | null): AttachmentDTO[] {
      if (attachmentIds.length === 0) return [];
      const uniqueIds = new Set(attachmentIds);
      const attachments = repo.findMany([...uniqueIds]);
      const byId = new Map(attachments.map((a) => [a.id, a]));
      // Lightweight `@path:line` workspace references are saved with `workspaceId` and `version`; cap them separately.
      const isWorkspaceRef = (id: string) => {
        const a = byId.get(id);
        return (
          a !== undefined &&
          a.origin !== null &&
          'workspaceId' in a.origin &&
          a.origin.workspaceId !== undefined &&
          a.origin.version !== undefined
        );
      };
      const refCount = attachmentIds.filter(isWorkspaceRef).length;
      const fileCount = attachmentIds.length - refCount;
      if (fileCount > ATTACHMENTS_PER_INPUT_MAX) {
        throw tooLarge(AttachmentLimit.Count, ATTACHMENTS_PER_INPUT_MAX);
      }
      if (refCount > WORKSPACE_REFERENCES_MAX) {
        throw tooLarge(AttachmentLimit.Count, WORKSPACE_REFERENCES_MAX);
      }
      if (uniqueIds.size !== attachmentIds.length) {
        throw new AppError(ErrorCode.ValidationFailed, 'An attachment is listed twice', { attachmentIds });
      }
      const missing = attachmentIds.filter((id) => !byId.has(id));
      if (missing.length > 0) {
        throw new AppError(ErrorCode.AttachmentNotFound, 'Attachments not found', { ids: missing });
      }
      if (
        attachments.some(
          ({ origin }) =>
            origin !== null &&
            'kind' in origin &&
            origin.kind === AttachmentSource.ConventionEvidence &&
            origin.projectId !== projectId,
        )
      ) {
        throw new AppError(ErrorCode.AttachmentSourceInvalid, 'Convention evidence belongs to a different project');
      }
      if (
        projectId !== null &&
        attachments.some(
          ({ origin }) =>
            origin !== null &&
            'kind' in origin &&
            origin.kind === AttachmentSource.KnowledgeAnswer &&
            origin.projectId !== projectId,
        )
      ) {
        throw new AppError(ErrorCode.AttachmentSourceInvalid, 'Knowledge answer belongs to a different project');
      }
      return attachments.sort((a, b) => attachmentIds.indexOf(a.id) - attachmentIds.indexOf(b.id));
    },

    /** 按输入顺序在所有者的事务内绑定。允许转交哪些附件由调用方决定（30 §5）。 */
    bind(
      owner: Owner,
      attachmentIds: readonly string[],
      projectId: string | null,
      prepared?: readonly AttachmentDTO[],
    ): void {
      const current = this.assertBindable(attachmentIds, projectId);
      // 在异步准备提示期间，未发送的表格仍可调整可见范围。不能把旧内容随新范围发出。
      if (prepared && !isDeepStrictEqual(current, prepared))
        throw new AppError(ErrorCode.ValidationFailed, 'Attachment changed while preparing this message');
      repo.insertRefs(owner, attachmentIds, clock.now());
    },
    listByOwner: (owner: Owner): AttachmentDTO[] => repo.listByOwner(owner),
    /** The owners' attachments in order, each once (the same attachment may be referenced by several of them). */
    listByOwners(owners: readonly Owner[]): AttachmentDTO[] {
      const byId = new Map<string, AttachmentDTO>();
      for (const owner of owners) {
        for (const attachment of repo.listByOwner(owner)) {
          if (!byId.has(attachment.id)) byId.set(attachment.id, attachment);
        }
      }
      return [...byId.values()];
    },

    /**
     * The prompt section for these attachments (30 §3.2), empty without any. All text goes in while the total fits
     * `ATTACHMENT_PROMPT_MAX_CHARS`; otherwise each gets an equal share and the model reads the rest with the tools,
     * named with `toolPrefix` (the execution or the assistant MCP's).
     */
    promptSection(
      attachments: readonly AttachmentDTO[],
      toolPrefix: string,
      {
        directImages = false,
        canRunExcelScript = toolPrefix !== MCP_ASSISTANT_TOOL_PREFIX,
      }: {
        directImages?: boolean;
        canRunExcelScript?: boolean;
      } = {},
    ): string {
      if (attachments.length === 0) return '';
      const withText = attachments.map((attachment) => ({
        attachment,
        text:
          attachment.format === AttachmentFormat.Xlsx
            ? privateExcel(attachment)
              ? attachment.meta?.format === AttachmentFormat.Xlsx
                ? (attachment.meta.modelStructure ?? '')
                : ''
              : readFileSync(join(dirOf(attachment.id), OVERVIEW_FILE), 'utf8')
            : attachment.source !== AttachmentSource.LocalFile && imageMimeByFormat[attachment.format] === undefined
              ? textOf(attachment)
              : '',
      }));
      const total = withText.reduce((sum, { text }) => sum + text.length, 0);
      const budget =
        total <= ATTACHMENT_PROMPT_MAX_CHARS
          ? Number.POSITIVE_INFINITY
          : Math.floor(
              ATTACHMENT_PROMPT_MAX_CHARS / attachments.filter((a) => a.source !== AttachmentSource.LocalFile).length,
            );
      const items = withText.map(({ attachment, text }) => promptItem(attachment, text, budget)).join('\n\n');
      const assistant = toolPrefix === MCP_ASSISTANT_TOOL_PREFIX;
      const tool = (name: string) => (assistant ? `app_call for \`${name}\`` : `\`${toolPrefix}${name}\``);
      const script = canRunExcelScript ? tool(McpToolName.RunExcelScript) : undefined;
      const restricted = attachments.some(privateExcel)
        ? `For structure_only Excel attachments only the declared structure is shared. Never ask for raw data via tools.${script ? ` Use the supplied attachment_id with ${script}. Uploads are outside the conversation output directory.` : ''}\n\n`
        : '';
      const sheets = attachments.some((a) => a.format === AttachmentFormat.Xlsx && !privateExcel(a))
        ? `An Excel workbook (\`format="xlsx"\`) is shown as an overview: each sheet's range and size and its first and last rows, under column letters with row numbers on the left. Read more rows with ${tool(McpToolName.ReadSheet)}, and filter, group, total or sort the rows with ${tool(McpToolName.QuerySheet)} instead of reading them all; name cells like \`C17\`.${script ? ` For bulk row logic, cross-file joins and Skill actions use ${script} when available.` : ''}\n\n`
        : '';
      const hasImages = attachments.some((a) => imageMimeByFormat[a.format] !== undefined);
      return renderTemplate(prompts[PromptName.Attachments], {
        readTool: `${toolPrefix}${McpToolName.ReadAttachment}`,
        localFiles: attachments.some((a) => a.source === AttachmentSource.LocalFile)
          ? 'A local_file is a reference to the current file on this computer. Read a short UTF-8 page with mode "text" and continue at next_cursor (bytes). For filtering, tail or a large workbook, request mode "path" with the same attachment_id and use permitted local tools on that file only. For transfer, give ssh_upload the attachment_id directly.\n\n'
          : '',
        sheets: restricted + sheets,
        images: !hasImages
          ? ''
          : directImages
            ? `PNG or JPEG attachments are included directly in this message so you can inspect them yourself without calling ${tool(McpToolName.AnalyzeImage)}.\n\n`
            : `For PNG or JPEG attachments, ${assistant ? 'describe aw-image-analysis via app_tools and use' : 'load the aw-image-analysis skill and call'} ${tool(McpToolName.AnalyzeImage)} when you need evidence from the image.\n\n`,
        items,
      });
    },

    /** A page of an Excel attachment's sheet; the caller has checked the attachment is visible to its reader. */
    readSheet: ({ attachment_id, ...request }: ReadSheetInput): Promise<ReadSheetOutput> =>
      office.readSheet(workbookOf(attachment_id), request).then((page) => ({ attachment_id, ...page })),
    /** 只有已解析的文档可作为 Office 编辑源。 */
    officeOriginalPath(id: string): string {
      const attachment = modelReadable(id);
      if (attachment.format !== AttachmentFormat.Xlsx && attachment.format !== AttachmentFormat.Docx)
        throw new AppError(ErrorCode.AttachmentInvalidType, 'Select a parsed Word or Excel attachment');
      return originalPath(attachment);
    },
    /** Where an Excel attachment's cells are, for work the office worker does on them (39 §7.2 `rows_from`). */
    workbookPath: workbookOf,
    /** The preview of one sheet of an Excel attachment (39 §8.1). */
    previewSheet: (id: string, sheet: string): Promise<SheetPreviewDTO> =>
      office.previewSheet(workbookOf(id, true), sheet, OFFICE_PREVIEW_ROWS),
    /** A query over an Excel attachment's sheet; the caller has checked the attachment is visible to its reader. */
    querySheet: ({ attachment_id, ...query }: QuerySheetInput): Promise<QuerySheetOutput> =>
      office.querySheet(workbookOf(attachment_id), query).then((result) => ({ attachment_id, ...result })),

    read,
    /** 调用方先确认归属，流式消费结束或取消时负责关闭文件。 */
    openOriginal: async (id: string) => openOriginal(modelReadable(id)),
    async readAttachment({ attachment_id, cursor, mode }: ReadAttachmentInput): Promise<ReadAttachmentOutput> {
      if (mode === AttachmentReadMode.Text) return read(attachment_id, cursor);
      const attachment = modelReadable(attachment_id);
      if (attachment.source !== AttachmentSource.LocalFile)
        throw new AppError(ErrorCode.AttachmentInvalidType, 'Only a local_file has a selectable path');
      const { file, name, localPath, sizeBytes } = await openOriginal(attachment);
      await file.close();
      return { mode, attachment_id, name, path: localPath, total_bytes: sizeBytes };
    },
    /** Drops the owners' references, in the owner's deleting transaction; the originals go with the next cleanup. */
    release(kind: AttachmentOwnerKind, ownerIds: readonly string[]): void {
      repo.deleteRefs(kind, ownerIds);
    },
  };
}
export type AttachmentsService = ReturnType<typeof createAttachmentsService>;
