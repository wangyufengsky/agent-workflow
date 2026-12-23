import { readFile, writeFile } from 'node:fs/promises';
import { parentPort, workerData } from 'node:worker_threads';
import { AppError, AttachmentFormat, type OfficeLossItem } from '@aw/shared';
import { systemClock } from '../../core/clock.ts';
import { evaluateExcelData } from './excel.evaluate.ts';
import { selectExcelData } from './excel.selection.ts';
import { documentStyles, editXlsx, readSource, reviseDocx } from './office.edit.ts';
import type { OfficeJob, OfficeReply, OfficeWritten } from './office.job.ts';
import { officeFileText, parseOffice, previewOffice, readOfficeFile } from './office.parse.ts';
import { workbookStructure } from './office.sheet-text.ts';
import { querySheet, readSheetPage, sheetPreview } from './office.sheets.ts';
import type { Workbook } from './office.workbook.ts';
import { sourceRows, writeDocx, writeXlsx } from './office.write.ts';

/**
 * Entry of the worker thread that runs one office job (39 §5.1), so a large workbook neither blocks the backend's
 * event loop nor grows its heap. Built as its own bundle (`office-worker.js`) next to `server.js`.
 */
if (parentPort === null) throw new Error('office.worker.ts runs only as a worker thread');
const port = parentPort;

/** `workbook.json` is written by `parseOffice` alone, so it is trusted as it was written. */
const workbookAt = async (path: string): Promise<Workbook> => JSON.parse(await readFile(path, 'utf8'));

async function run(job: OfficeJob): Promise<unknown> {
  switch (job.kind) {
    case 'excel_structure':
      return workbookStructure(await workbookAt(job.workbook), job.headers);
    case 'excel_select':
      return selectExcelData(job.work, systemClock);
    case 'excel_evaluate':
      return evaluateExcelData(job.work, job.selection, job.preview, systemClock);
    case 'parse':
      return parseOffice(job.format, job.source, job.outDir);
    case 'read_sheet':
      return readSheetPage(await workbookAt(job.workbook), job.request);
    case 'query_sheet':
      return querySheet(await workbookAt(job.workbook), job.query);
    case 'preview_sheet':
      return sheetPreview(await workbookAt(job.workbook), job.sheet, job.rows);
    case 'preview_file':
      return previewOffice(job.file, job.sheet);
    case 'office_file_text':
      return officeFileText(job.file, job.limit);
    case 'read_office_file':
      return readOfficeFile(job.file, job.input);
    case 'create_docx': {
      const styles =
        job.styleFrom === undefined
          ? undefined
          : documentStyles(await readSource(job.styleFrom, AttachmentFormat.Docx));
      return written(job.out, { bytes: await writeDocx(job.input, styles), lost: [] });
    }
    case 'create_xlsx': {
      const { workbooks } = job;
      const bytes = await writeXlsx(job.input.sheets, async ({ rows_from }) =>
        rows_from === undefined
          ? undefined
          : sourceRows(await workbookAt(workbooks[rows_from.attachment_id] as string), rows_from),
      );
      return written(job.out, { bytes, lost: [] });
    }
    case 'revise_docx':
      return written(job.out, await reviseDocx(await readSource(job.source, AttachmentFormat.Docx), job.input));
    case 'edit_xlsx':
      return written(
        job.out,
        await editXlsx(await readSource(job.source, AttachmentFormat.Xlsx), job.input.operations),
      );
  }
}

/** `wx`: the caller picked a name nobody has taken; a file appearing there meanwhile is not overwritten. */
async function written(
  out: string,
  { bytes, lost }: { bytes: Buffer; lost: OfficeLossItem[] },
): Promise<OfficeWritten> {
  await writeFile(out, bytes, { flag: 'wx' });
  return { size: bytes.length, lost };
}

let reply: OfficeReply;
try {
  reply = { ok: true, value: await run(workerData as OfficeJob) };
} catch (err) {
  // Only expected failures cross back as a reply; anything else surfaces as the worker's own error.
  if (!(err instanceof AppError)) throw err;
  reply = { ok: false, error: err.toInfo() };
}
port.postMessage(reply);
