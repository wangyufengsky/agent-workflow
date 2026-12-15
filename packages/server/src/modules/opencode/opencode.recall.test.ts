import { RECALL_PAGE_MAX_CHARS, recallToolInputSchema, type WindowIndexEntry } from '@aw/shared';
import { expect, it } from 'vitest';
import { coordinatePage } from './opencode.recall.ts';

it('K05 按消息翻页后可分页取同批第 42 个工具的坐标，受限和推理部件没有入口', () => {
  const row: WindowIndexEntry = {
    seq: 1,
    role: 'assistant',
    id: 'msg_first',
    disposition: 'receipt',
    digest: 'a'.repeat(64),
    parts: [
      { kind: 'reasoning', id: 'prt_no' },
      ...Array.from({ length: 42 }, (_, i) => ({ kind: 'tool', id: 'prt_' + i })),
    ],
  };
  const overview = coordinatePage([row], 1, recallToolInputSchema.parse({ browse: true }));
  expect(overview.content).not.toContain('prt_no');
  expect(overview.content).toContain('"nextPartOffset":18');
  let offset: number | null = 0;
  const ids: string[] = [];
  while (offset !== null) {
    const args = recallToolInputSchema.parse({ browse: true, messageId: 'msg_first', offset, limit: 7 });
    const page = coordinatePage([row], 1, args);
    expect(page.content.length).toBeLessThanOrEqual(RECALL_PAGE_MAX_CHARS);
    expect(page.totalLength).toBe(42);
    ids.push(...Array.from(page.content.matchAll(/prt_\d+/g), (m) => m[0]));
    offset = page.nextOffset;
    expect(ids.length).toBeLessThanOrEqual(42);
  }
  expect(ids).toEqual(row.parts.slice(1).map((p) => p.id));
  expect(
    coordinatePage([{ ...row, disposition: 'restricted' }], 1, recallToolInputSchema.parse({ browse: true })).content,
  ).not.toContain('prt_');
  expect(recallToolInputSchema.safeParse({ browse: true, messageId: 'msg_first', partId: 'prt_0' }).success).toBe(
    false,
  );
});
it('K05 4096 字符短页按实际返回数量续页，不能跳过一整行的后半批', () => {
  const row: WindowIndexEntry = {
    seq: 1,
    role: 'assistant',
    id: 'msg_long',
    disposition: 'history',
    digest: 'a'.repeat(64),
    parts: Array.from({ length: 18 }, (_, i) => ({ kind: 'tool', id: 'prt_' + i + 'x'.repeat(300) })),
  };
  const page = coordinatePage([row], 1, recallToolInputSchema.parse({ browse: true, messageId: 'msg_long' }));
  expect(page.content.length).toBeLessThanOrEqual(RECALL_PAGE_MAX_CHARS);
  expect(page.nextOffset).toBe((page.content.match(/prt_/g) ?? []).length);
  expect(page.nextOffset).toBeGreaterThan(0);
});
