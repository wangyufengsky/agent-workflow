import { AttachmentFormat, TranscriptEntryKind as Kind, type TranscriptEntry } from '@aw/shared';
import { languageOf } from '../../components/diff/highlight.ts';
import { isMarkdownFile } from './code-highlight.ts';
import { portablePath } from './file-scope.ts';

export const officeKind = (path: string) =>
  /\.docx$/i.test(path) ? AttachmentFormat.Docx : /\.xlsx$/i.test(path) ? AttachmentFormat.Xlsx : undefined;

const IMAGE_TYPES: Readonly<Record<string, string>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  svg: 'image/svg+xml',
  avif: 'image/avif',
};
export function imageType(path: string) {
  const dot = path.lastIndexOf('.');
  return dot < 0 ? undefined : IMAGE_TYPES[path.slice(dot + 1).toLowerCase()];
}

export function fileDisplay(path: string) {
  const office = officeKind(path);
  if (office === AttachmentFormat.Docx) return { kind: office, icon: 'file', tone: 'accent' } as const;
  if (office === AttachmentFormat.Xlsx) return { kind: office, icon: 'table', tone: 'ok' } as const;
  if (isMarkdownFile(path)) return { kind: 'markdown', icon: 'file', tone: 'accent' } as const;
  if (/\.(txt|log)$/i.test(path)) return { kind: 'text', icon: 'file', tone: 'idle' } as const;
  if (/\.html?$/i.test(path)) return { kind: 'html', icon: 'browser', tone: 'warn' } as const;
  if (/\.[ct]sv$/i.test(path))
    return { kind: /\.csv$/i.test(path) ? 'csv' : 'tsv', icon: 'table', tone: 'ok' } as const;
  if (/\.jsonl?$/i.test(path)) return { kind: 'json', icon: 'code', tone: 'done' } as const;
  if (/\.ya?ml$/i.test(path)) return { kind: 'yaml', icon: 'code', tone: 'done' } as const;
  if (/\.xml$/i.test(path)) return { kind: 'xml', icon: 'code', tone: 'done' } as const;
  if (/\.pdf$/i.test(path)) return { kind: 'pdf', icon: 'file', tone: 'danger' } as const;
  if (imageType(path)) return { kind: 'image', icon: 'image', tone: 'wait' } as const;
  if (languageOf(portablePath(path))) return { kind: 'code', icon: 'code', tone: 'done' } as const;
  return { kind: 'file', icon: 'file', tone: 'idle' } as const;
}

type Output = Extract<TranscriptEntry, { kind: typeof Kind.Attachment }>;
export const VISIBLE_FILES = 2;

/** 只调整展示顺序。原生工具即时产出的文件和轮末补记的脚本产物一起放在回复下，沿用首张卡的键。 */
export function fileBundles(entries: readonly TranscriptEntry[]) {
  const ordered: TranscriptEntry[] = [];
  const bundles = new Map<number, Output[]>();
  let run: Output[] = [];
  let afterReply = false;
  function flush() {
    const first = run[0];
    if (first) {
      ordered.push(first);
      bundles.set(first.seq, run);
      run = [];
    }
  }
  for (const entry of entries) {
    if (entry.kind === Kind.Attachment) {
      run.push(entry);
      continue;
    }
    const reply = entry.kind === Kind.Text;
    if (afterReply || (!reply && entry.kind !== Kind.ToolCall && entry.kind !== Kind.ToolResult)) flush();
    ordered.push(entry);
    afterReply = reply;
  }
  flush();
  return { ordered, bundles };
}
