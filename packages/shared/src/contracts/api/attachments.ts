import { z } from 'zod';
import { ATTACHMENT_NAME_MAX_CHARS, ATTACHMENTS_PER_INPUT_MAX } from '../../constants/limits.ts';
import {
  AttachmentFormat,
  AttachmentSource,
  attachmentFormatSchema,
  attachmentSourceSchema,
} from '../../enums/attachment.ts';

/** A 1-based, inclusive line range of a project file. */
export const lineRangeSchema = z
  .object({ from: z.number().int().min(1), to: z.number().int().min(1) })
  .refine((r) => r.from <= r.to, { message: 'from must not be after to', path: ['to'] });
export type LineRange = z.infer<typeof lineRangeSchema>;

/** Where a project file snapshot was read (30 §2.1); paths are relative to the project or worktree root. */
const projectFileOriginSchema = z.object({
  projectId: z.string(),
  workspaceId: z.string().optional(),
  version: z.string().optional(),
  /** The task whose worktree was read; null for the project's main working tree. */
  taskId: z.string().nullable(),
  path: z.string(),
  lines: lineRangeSchema.nullable(),
  readAt: z.number(),
});
export const knowledgeAttachmentOriginSchema = z.object({
  kind: z.literal(AttachmentSource.KnowledgeAnswer),
  projectId: z.string(),
  conversationId: z.string(),
  turnId: z.string(),
  answeredAt: z.number(),
  readAt: z.number(),
});
export type KnowledgeAttachmentOrigin = z.infer<typeof knowledgeAttachmentOriginSchema>;
export const conventionEvidenceOriginSchema = z.object({
  kind: z.literal(AttachmentSource.ConventionEvidence),
  projectId: z.string(),
  readAt: z.number(),
});
export type ConventionEvidenceOrigin = z.infer<typeof conventionEvidenceOriginSchema>;
export const attachmentOriginSchema = z.union([
  projectFileOriginSchema,
  knowledgeAttachmentOriginSchema,
  conventionEvidenceOriginSchema,
]);
export type AttachmentOrigin = z.infer<typeof attachmentOriginSchema>;

/** What a Word attachment holds (39 §5), as read when it was uploaded. */
export const docxMetaSchema = z.object({
  format: z.literal(AttachmentFormat.Docx),
  /** Characters of the body text the model reads. */
  chars: z.number(),
  headings: z.number(),
  tables: z.number(),
  /** Pictures in the body; the model sees a placeholder for each. */
  images: z.number(),
});

export type DocxMeta = z.infer<typeof docxMetaSchema>;

/** One sheet of an Excel attachment: its used range (null when empty) and size. */
export const sheetMetaSchema = z.object({
  name: z.string(),
  range: z.string().nullable(),
  rows: z.number(),
  columns: z.number(),
  hidden: z.boolean(),
});

/** What an Excel attachment holds (39 §5); charts, pictures and pivot tables are counted but not read. */
export const ExcelVisibility = { Standard: 'standard', Structure: 'structure', Headers: 'headers' } as const;
export type ExcelVisibility = (typeof ExcelVisibility)[keyof typeof ExcelVisibility];

export const xlsxMetaSchema = z.object({
  format: z.literal(AttachmentFormat.Xlsx),
  visibility: z.enum(ExcelVisibility).optional(),
  modelStructure: z.string().optional(),
  sheets: z.array(sheetMetaSchema),
  formulas: z.number(),
  charts: z.number(),
  images: z.number(),
  pivotTables: z.number(),
});

export type XlsxMeta = z.infer<typeof xlsxMetaSchema>;

export const officeMetaSchema = z.discriminatedUnion('format', [docxMetaSchema, xlsxMetaSchema]);
export type OfficeMeta = z.infer<typeof officeMetaSchema>;

/** An attachment's metadata (11 §14.1); never the server path. Its text is `GET /attachments/:id/content`. */
export const attachmentSchema = z.object({
  id: z.string(),
  source: attachmentSourceSchema,
  name: z.string(),
  sizeBytes: z.number(),
  /** Snapshots of project files or verified knowledge answers. */
  origin: attachmentOriginSchema.nullable(),
  format: attachmentFormatSchema,
  /** Word and Excel attachments only. */
  meta: officeMetaSchema.nullable(),
  createdAt: z.number(),
});
export type AttachmentDTO = z.infer<typeof attachmentSchema>;

/** 大小预判沿用文件名，是否能解析仍由服务端按实际内容决定。 */
export const looksLikeOffice = (name: string) => /\.(docx|docm|xlsx|xlsm)$/i.test(name);
export const attachmentDetailSchema = attachmentSchema.extend({ localPath: z.string().optional() });

/** The display name sent with an upload, URL-encoded in the `ATTACHMENT_NAME_HEADER` header. */
export const attachmentNameSchema = z.string().trim().min(1).max(ATTACHMENT_NAME_MAX_CHARS);

/** The attachments sent with one input, in their order (30 §2); bound to it in the same transaction. */
export const attachmentIdsSchema = z.array(z.string()).max(ATTACHMENTS_PER_INPUT_MAX);

/** `POST /attachments/project-file` (30 §2.1). */
export const snapshotProjectFileSchema = z.object({
  projectId: z.string(),
  /** Read the task's worktree instead of the project's main working tree. */
  taskId: z.string().optional(),
  /** Relative to the root; `/` separated. */
  path: z.string().min(1),
  lines: lineRangeSchema.optional(),
});
export type SnapshotProjectFileRequest = z.infer<typeof snapshotProjectFileSchema>;

/**
 * One sheet of an Excel attachment as its preview shows it (39 §8.1): the first `OFFICE_PREVIEW_ROWS` rows with
 * content, cells by 1-based column; `left` and `columns` place them under column letters.
 */
export const sheetPreviewSchema = z.object({
  name: z.string(),
  range: z.string().nullable(),
  hidden: z.boolean(),
  left: z.number(),
  columns: z.number(),
  merges: z.array(z.string()),
  rows: z.array(
    z.object({
      r: z.number(),
      hidden: z.boolean(),
      cells: z.array(
        z.object({
          c: z.number(),
          v: z.union([z.string(), z.number(), z.boolean(), z.null()]),
          /** Only a formula whose result the file did not save: the preview shows it as `=…`, as the AI reads it. */
          f: z.string().optional(),
        }),
      ),
    }),
  ),
  /** Rows with content in the whole sheet. */
  totalRows: z.number(),
});
export type SheetPreviewDTO = z.infer<typeof sheetPreviewSchema>;

/**
 * A Word or Excel file the assistant wrote, as its card's preview shows it (39 §8.2): read on demand, the same way an
 * attachment is. An Excel file gives one sheet, the first unless one is asked for.
 */
export const officeFilePreviewSchema = z.discriminatedUnion('format', [
  z.object({ format: z.literal(AttachmentFormat.Docx), meta: docxMetaSchema, markdown: z.string() }),
  z.object({ format: z.literal(AttachmentFormat.Xlsx), meta: xlsxMetaSchema, sheet: sheetPreviewSchema }),
]);
export type OfficeFilePreviewDTO = z.infer<typeof officeFilePreviewSchema>;
