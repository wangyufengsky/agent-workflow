import assert from 'node:assert/strict';
import { ATTACHMENT_NAME_HEADER, attachmentSchema, type ExcelVisibility, setExcelVisibilityOp } from '@aw/shared';
import ExcelJS from 'exceljs';
import type { TestApp } from './app.ts';

export async function uploadExcel(
  t: TestApp,
  book: ExcelJS.Workbook,
  visibility?: ExcelVisibility,
  name = '数据.xlsx',
) {
  const bytes = Buffer.from(await book.xlsx.writeBuffer());
  const response = await t.request({
    method: 'POST',
    url: '/attachments',
    headers: { 'content-type': 'application/octet-stream', [ATTACHMENT_NAME_HEADER]: encodeURIComponent(name) },
    payload: bytes,
  });
  assert.equal(response.statusCode, 201);
  const { id } = attachmentSchema.parse(response.json());
  if (visibility) assert.equal((await t.call(setExcelVisibilityOp, { id, visibility })).status, 200);
  return { id, bytes };
}

export async function downloadExcel(t: TestApp, id: string, file: string) {
  const response = await t.request({
    method: 'GET',
    url: `/assistant/conversations/${id}/files/raw?path=${encodeURIComponent(file)}`,
  });
  assert.equal(response.statusCode, 200);
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(Uint8Array.from(response.rawPayload).buffer);
  return book;
}

export const newWorkbook = () => new ExcelJS.Workbook();

export const skillFile = (path: string, body: string | Buffer) => ({
  path,
  data: Buffer.from(body).toString('base64'),
});
