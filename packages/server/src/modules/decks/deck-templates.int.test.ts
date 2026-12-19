import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  API_PREFIX,
  createDeckOp,
  DECK_TEMPLATE_BYTES_MAX,
  DECK_TEMPLATE_COUNT_MAX,
  DECK_TEMPLATE_IMAGE_BYTES_MAX,
  DECK_TEMPLATE_NAME_HEADER,
  DEFAULT_DECK_THEME,
  type DeckDTO,
  DeckThemeId,
  deleteDeckTemplateOp,
  ErrorCode,
  getDeckOp,
  listDecksOp,
  listDeckTemplatesOp,
  ServerEventType,
  SlideLayout,
  updateDeckOp,
} from '@aw/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { z } from 'zod';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { createFakeClock, type FakeClock } from '../../../test/helpers/clock.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { makePptx, ONE_BY_ONE_PNG, pptxPictureXml } from '../../../test/helpers/pptx.ts';
import { DATABASE_FILE } from '../../core/db/database.ts';

const WRITER = { agent: 'aw-slides' };
const ENDED = new Set(['succeeded', 'failed', 'aborted', 'interrupted']);
const OUTLINE = {
  title: '模板文稿',
  understanding: { audience: '团队', duration: '约 10 分钟', assumptions: ['听众了解背景'] },
  slides: [
    { layout: SlideLayout.Cover, title: '模板文稿', points: ['掌握外观'] },
    { layout: SlideLayout.Bullets, title: '正文页', points: ['一', '二'] },
  ],
};

let t: TestApp;
let clock: FakeClock;

beforeEach(async () => {
  clock = createFakeClock();
  t = await createTestApp({ clock });
});
afterEach(() => t.close());

const upload = (content: Buffer, name = '银行样稿.pptx', headers: Record<string, string> = {}) =>
  t.request({
    method: 'POST',
    url: '/deck-templates',
    headers: {
      'content-type': 'application/octet-stream',
      [DECK_TEMPLATE_NAME_HEADER]: encodeURIComponent(name),
      ...headers,
    },
    payload: content,
  });

const uploaded = async (content: Buffer, name?: string) => {
  const response = await upload(content, name);
  expect(response.statusCode, response.body).toBe(201);
  return response.json();
};

function highEntropyBytes(size: number): Buffer {
  const bytes = Buffer.allocUnsafe(size);
  let state = 0x6d2b79f5;
  for (let index = 0; index < size; index += 1) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    bytes[index] = state & 0xff;
  }
  return bytes;
}

async function filesUnder(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const nested = await Promise.all(
    entries.map(async (entry) => {
      const path = join(dir, entry.name);
      return entry.isDirectory() ? filesUnder(path) : [path];
    }),
  );
  return nested.flat();
}

async function outlined(input: z.input<typeof createDeckOp.input>): Promise<DeckDTO> {
  const ended = waitForEvent(
    t.app.events,
    ServerEventType.AttemptUpdated,
    (data) => data.attempt.kind.startsWith('deck_') && ENDED.has(data.attempt.status),
  );
  t.fake.enqueue(script().callTool('submit_outline', OUTLINE), WRITER);
  const response = await t.call(createDeckOp, input);
  expect(response.status, JSON.stringify(response.body)).toBe(201);
  await ended;
  await t.fake.settled();
  return (await t.call(getDeckOp, { id: response.body.id })).body;
}

describe('自定义 PPT 模板目录', () => {
  it('原始上传返回 201，可按时间列出和删除，原 PPTX 不落盘；重复删除报不存在', async () => {
    const bytes = makePptx({
      media: [{ id: 'logo', bytes: ONE_BY_ONE_PNG }],
      masterBackgroundEmbed: 'logo',
    });
    const template = await uploaded(bytes);
    expect(template).toMatchObject({
      name: '银行样稿',
      fontFamily: 'Aptos',
      decorations: [expect.objectContaining({ x: 0, y: 0, w: 1280, h: 720, layer: 'background' })],
    });
    const listed = await t.call(listDeckTemplatesOp, {});
    expect(listed.body.items).toEqual([template]);

    const db = new DatabaseSync(join(t.dataDir, DATABASE_FILE), { readOnly: true });
    try {
      expect((db.prepare('SELECT count(*) AS count FROM attachments').get() as { count: number }).count).toBe(0);
    } finally {
      db.close();
    }
    expect(t.fake.sessions).toEqual([]);
    expect(t.fake.prompts).toEqual([]);

    const stored = await filesUnder(t.dataDir);
    expect(stored.some((path) => path.toLowerCase().endsWith('.pptx'))).toBe(false);
    for (const path of stored) {
      expect((await readFile(path)).includes(bytes), path).toBe(false);
    }

    const removed = await t.call(deleteDeckTemplateOp, { id: template.id });
    expect(removed.status).toBe(204);
    expect((await t.call(listDeckTemplatesOp, {})).body.items).toEqual([]);
    expect((await t.call(deleteDeckTemplateOp, { id: template.id })).body).toMatchObject({
      error: { code: ErrorCode.DeckTemplateNotFound },
    });
  });

  it('接受超过 Fastify 默认 1 MiB、但未超过模板上限的 PPTX', async () => {
    const bytes = makePptx({
      extraParts: [{ name: 'ppt/unused-padding.bin', content: highEntropyBytes(1_100_000) }],
    });
    expect(bytes.length).toBeGreaterThan(1024 * 1024);
    expect(bytes.length).toBeLessThan(DECK_TEMPLATE_BYTES_MAX);
    const template = await uploaded(bytes, '大样稿.pptx');
    expect(template.name).toBe('大样稿');
    expect((await t.call(deleteDeckTemplateOp, { id: template.id })).status).toBe(204);
  });

  it('非法文件、图片与请求头按约定报错，失败不写入目录', async () => {
    const valid = makePptx();
    const cases: Array<[Promise<{ statusCode: number; json(): unknown }>, ErrorCode, number]> = [
      [upload(valid, '旧稿.ppt'), ErrorCode.DeckTemplateInvalid, 400],
      [upload(makePptx({ slideWidth: 9_144_000 })), ErrorCode.DeckTemplateInvalid, 400],
      [
        upload(
          makePptx({
            media: [{ id: 'svg', bytes: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>') }],
            masterBackgroundEmbed: 'svg',
          }),
        ),
        ErrorCode.DeckTemplateInvalid,
        400,
      ],
      [
        upload(
          makePptx({
            media: [
              {
                id: 'huge',
                bytes: Buffer.alloc(DECK_TEMPLATE_IMAGE_BYTES_MAX + 1),
              },
            ],
            masterBackgroundEmbed: 'huge',
          }),
        ),
        ErrorCode.DeckTemplateTooLarge,
        413,
      ],
      [upload(Buffer.alloc(DECK_TEMPLATE_BYTES_MAX + 1)), ErrorCode.DeckTemplateTooLarge, 413],
    ];
    for (const [request, code, status] of cases) {
      const response = await request;
      expect(response.statusCode).toBe(status);
      expect(response.json()).toMatchObject({ error: { code } });
    }
    expect((await t.call(listDeckTemplatesOp, {})).body.items).toEqual([]);

    const missingName = await t.request({
      method: 'POST',
      url: '/deck-templates',
      headers: { 'content-type': 'application/octet-stream' },
      payload: valid,
    });
    expect(missingName.statusCode).toBe(400);
    expect(missingName.json()).toMatchObject({ error: { code: ErrorCode.ValidationFailed } });

    const unauthenticated = await t.app.server.inject({
      method: 'POST',
      url: `${API_PREFIX}/deck-templates`,
      headers: {
        'content-type': 'application/octet-stream',
        [DECK_TEMPLATE_NAME_HEADER]: encodeURIComponent('样稿.pptx'),
      },
      payload: valid,
    });
    expect(unauthenticated.statusCode).toBe(401);
    expect(unauthenticated.json()).toMatchObject({ error: { code: ErrorCode.Unauthorized } });
  });

  it(`最多保存 ${DECK_TEMPLATE_COUNT_MAX} 个；超限返回 409，删除释放名额，列表按创建时间倒序`, async () => {
    const bytes = makePptx();
    for (let index = 0; index < DECK_TEMPLATE_COUNT_MAX; index += 1) {
      clock.advance(1000);
      const template = await uploaded(bytes, `模板-${index}.pptx`);
      expect(template.name).toBe(`模板-${index}`);
    }
    const before = (await t.call(listDeckTemplatesOp, {})).body.items;
    expect(before).toHaveLength(DECK_TEMPLATE_COUNT_MAX);
    expect(before[0]?.name).toBe(`模板-${DECK_TEMPLATE_COUNT_MAX - 1}`);
    expect(before.at(-1)?.name).toBe('模板-0');

    const rejected = await upload(bytes, '第 51 个.pptx');
    expect(rejected.statusCode).toBe(409);
    expect(rejected.json()).toMatchObject({ error: { code: ErrorCode.DeckTemplateLimitReached } });
    expect((await t.call(listDeckTemplatesOp, {})).body.items).toHaveLength(DECK_TEMPLATE_COUNT_MAX);

    expect((await t.call(deleteDeckTemplateOp, { id: before.at(-1)?.id ?? '' })).status).toBe(204);
    clock.advance(1000);
    await uploaded(bytes, '新模板.pptx');
    const after = (await t.call(listDeckTemplatesOp, {})).body.items;
    expect(after).toHaveLength(DECK_TEMPLATE_COUNT_MAX);
    expect(after[0]?.name).toBe('新模板');
  });
});

describe('文稿保存自定义模板快照', () => {
  it('默认仍为浦发，选择模板保存不可变快照，切换和删除遵循回退语义', async () => {
    const bytes = makePptx({
      media: [{ id: 'logo', bytes: ONE_BY_ONE_PNG }],
      masterBackgroundEmbed: 'logo',
      masterDecorationsXml: pptxPictureXml({
        embed: 'logo',
        x: 6_096_000,
        y: 3_429_000,
        cx: 3_048_000,
        cy: 1_714_500,
      }),
    });
    const template = await uploaded(bytes);
    const { createdAt: _createdAt, ...snapshot } = template;
    const appearance = {
      id: template.id,
      name: template.name,
      palette: template.palette,
      fontFamily: template.fontFamily,
    };

    const defaults = await outlined({ brief: '默认浦发文稿' });
    expect(defaults.theme).toBe(DEFAULT_DECK_THEME);
    expect(defaults.theme).toBe(DeckThemeId.SpdbBank);
    expect(defaults.template).toBeNull();

    const custom = await outlined({ brief: '使用上传模板', templateId: template.id });
    expect(custom.theme).toBe(DeckThemeId.Default);
    expect(custom.template).toEqual(snapshot);
    let summaries = (await t.call(listDecksOp, {})).body.items;
    expect(summaries.find((item) => item.id === custom.id)?.template).toEqual(appearance);
    expect(Object.keys(summaries.find((item) => item.id === custom.id)?.template ?? {})).not.toContain('decorations');

    const renamed = (await t.call(updateDeckOp, { id: custom.id, title: '只改标题' })).body;
    expect(renamed).toMatchObject({ title: '只改标题', theme: DeckThemeId.Default, template: snapshot });

    const conflict = await t.call(updateDeckOp, {
      id: custom.id,
      theme: DeckThemeId.Dracula,
      templateId: template.id,
    });
    expect(conflict.status).toBe(400);
    expect(conflict.body).toMatchObject({ error: { code: ErrorCode.ValidationFailed } });
    expect((await t.call(getDeckOp, { id: custom.id })).body.template).toEqual(snapshot);

    const clearedConflict = await t.call(updateDeckOp, {
      id: custom.id,
      theme: DeckThemeId.Dracula,
      templateId: null,
    });
    expect(clearedConflict.status).toBe(400);

    const unknown = await t.call(updateDeckOp, { id: custom.id, templateId: 'missing-template' });
    expect(unknown.status).toBe(404);
    expect(unknown.body).toMatchObject({ error: { code: ErrorCode.DeckTemplateNotFound } });
    expect((await t.call(getDeckOp, { id: custom.id })).body.template).toEqual(snapshot);

    const builtin = (await t.call(updateDeckOp, { id: custom.id, theme: DeckThemeId.Dracula })).body;
    expect(builtin).toMatchObject({ theme: DeckThemeId.Dracula, template: null });
    const restored = (await t.call(updateDeckOp, { id: custom.id, templateId: template.id })).body;
    expect(restored).toMatchObject({ theme: DeckThemeId.Default, template: snapshot });

    const second = await outlined({ brief: '删除后的旧稿', templateId: template.id });
    expect((await t.call(deleteDeckTemplateOp, { id: template.id })).status).toBe(204);
    const afterDelete = (await t.call(getDeckOp, { id: second.id })).body;
    expect(afterDelete.template).toEqual(snapshot);
    summaries = (await t.call(listDecksOp, {})).body.items;
    expect(summaries.find((item) => item.id === second.id)?.template).toEqual(appearance);

    const countBefore = (await t.call(listDecksOp, {})).body.items.length;
    const missingCreate = await t.call(createDeckOp, {
      brief: '引用已删除模板',
      templateId: template.id,
    });
    expect(missingCreate.status).toBe(404);
    expect(missingCreate.body).toMatchObject({ error: { code: ErrorCode.DeckTemplateNotFound } });
    expect((await t.call(listDecksOp, {})).body.items).toHaveLength(countBefore);

    const reset = (await t.call(updateDeckOp, { id: second.id, templateId: null })).body;
    expect(reset).toMatchObject({ theme: DEFAULT_DECK_THEME, template: null });

    const createConflict = await t.call(createDeckOp, {
      brief: '冲突外观',
      theme: DeckThemeId.Codex,
      templateId: 'any-id',
    });
    expect(createConflict.status).toBe(400);
    expect(createConflict.body).toMatchObject({ error: { code: ErrorCode.ValidationFailed } });
  });
});
