import {
  addLocalFileOp,
  getAttachmentOp,
  previewAttachmentSheetOp,
  previewAttachmentTextOp,
  removeAttachmentOp,
  setExcelVisibilityOp,
  snapshotProjectFileOp,
} from '@aw/shared';
import { implement } from '../../core/operations/operations.ts';
import type { AttachmentsService } from './attachments.service.ts';

export function attachmentOperations(attachments: AttachmentsService) {
  return [
    implement(setExcelVisibilityOp, ({ id, visibility }) => attachments.setExcelVisibility(id, visibility)),
    implement(addLocalFileOp, ({ path }) => attachments.addLocalFile(path)),
    implement(getAttachmentOp, ({ id }) => attachments.detail(id)),
    implement(removeAttachmentOp, ({ id }) => attachments.remove(id)),
    implement(previewAttachmentTextOp, ({ id, cursor }) => attachments.read(id, cursor)),
    implement(previewAttachmentSheetOp, ({ id, sheet }) => attachments.previewSheet(id, sheet)),
    implement(snapshotProjectFileOp, (input) => attachments.snapshotProjectFile(input)),
  ];
}
