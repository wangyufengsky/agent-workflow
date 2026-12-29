import { z } from 'zod';
import {
  attachmentDetailSchema,
  attachmentSchema,
  ExcelVisibility,
  sheetPreviewSchema,
  snapshotProjectFileSchema,
} from '../contracts/api/attachments.ts';
import { attachmentTextPageSchema } from '../contracts/mcp/read-attachment.ts';
import { OperationRisk } from '../enums/system.ts';
import { defineOperationContract } from './define.ts';

const byId = z.object({ id: z.string() });
// The attachment bar's own calls (30 §2); uploads and contents are binary routes outside the registry (11 §14.1).
const common = { expose: { palette: false, assistant: false }, credentialFields: [] } as const;

export const getAttachmentOp = defineOperationContract({
  ...common,
  id: 'attachments.get',
  title: 'op.attachments.get',
  description: 'An attachment: its name, size and where it came from',
  input: byId,
  output: attachmentDetailSchema,
  risk: OperationRisk.Read,
  http: { method: 'GET', path: '/attachments/:id' },
});

export const addLocalFileOp = defineOperationContract({
  ...common,
  id: 'attachments.addLocalFile',
  title: 'op.attachments.addLocalFile',
  description: 'Attach one file selected on this computer',
  input: z.object({ path: z.string().min(1) }),
  output: attachmentSchema,
  risk: OperationRisk.Write,
  http: { method: 'POST', path: '/attachments/local-file', status: 201 },
});

export const removeAttachmentOp = defineOperationContract({
  ...common,
  id: 'attachments.remove',
  title: 'op.attachments.remove',
  description: 'Remove an attachment that was not sent yet',
  input: byId,
  output: z.void(),
  risk: OperationRisk.Write,
  http: { method: 'DELETE', path: '/attachments/:id' },
});

export const snapshotProjectFileOp = defineOperationContract({
  ...common,
  id: 'attachments.snapshotProjectFile',
  title: 'op.attachments.snapshotProjectFile',
  description: "Save a file of a project, or of a task's worktree, as an attachment",
  input: snapshotProjectFileSchema,
  output: attachmentSchema,
  risk: OperationRisk.Write,
  http: { method: 'POST', path: '/attachments/project-file', status: 201 },
});

export const previewAttachmentTextOp = defineOperationContract({
  ...common,
  id: 'attachments.previewText',
  title: 'op.attachments.previewText',
  description: 'Read one text page of the selected attachment',
  input: byId.extend({ cursor: z.coerce.number().int().nonnegative().default(0) }),
  output: attachmentTextPageSchema,
  risk: OperationRisk.Read,
  http: { method: 'GET', path: '/attachments/:id/text' },
});

export const previewAttachmentSheetOp = defineOperationContract({
  ...common,
  id: 'attachments.previewSheet',
  title: 'op.attachments.previewSheet',
  description: "One sheet of an Excel attachment's preview: its first rows",
  input: z.object({ id: z.string(), sheet: z.string().min(1) }),
  output: sheetPreviewSchema,
  risk: OperationRisk.Read,
  http: { method: 'GET', path: '/attachments/:id/sheet' },
});

export const setExcelVisibilityOp = defineOperationContract({
  ...common,
  id: 'attachments.setExcelVisibility',
  title: 'op.attachments.setExcelVisibility',
  description: 'Choose which parts of an unsent Excel attachment the model may read',
  input: byId.extend({ visibility: z.enum(ExcelVisibility) }),
  output: attachmentSchema,
  risk: OperationRisk.Write,
  http: { method: 'POST', path: '/attachments/:id/excel-visibility' },
});
