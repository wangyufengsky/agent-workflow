import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  createDeckOp,
  createDeckTemplateOp,
  DECK_TEMPLATE_NAME_HEADER,
  DECK_TEMPLATES_DIR,
  deckTemplateParseResultSchema,
  deleteDeckTemplateOp,
  ErrorCode,
  getDeckOp,
  getSettingsOp,
  listDeckTemplatesOp,
  SlideLayout,
  ThemeId,
  ThemePreference,
  updateDeckOp,
  updateDeckTemplateOp,
  updateSettingsOp,
} from '@aw/shared';
import JSZip from 'jszip';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';

async function sampleCorporatePptx(): Promise<Buffer> {
  const zip = new JSZip();
  zip.file(
    'ppt/presentation.xml',
    `<?xml version="1.0"?>
<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <p:sldIdLst><p:sldId id="256" r:id="rId1"/><p:sldId id="257" r:id="rId2"/></p:sldIdLst>
  <p:sldSz cx="12192000" cy="6858000"/>
</p:presentation>`,
  );
  zip.file(
    'ppt/_rels/presentation.xml.rels',
    `<?xml version="1.0"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide2.xml"/>
</Relationships>`,
  );
  zip.file(
    'ppt/theme/theme1.xml',
    `<?xml version="1.0"?>
<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:themeElements><a:clrScheme name="T">
  <a:dk1><a:srgbClr val="17233C"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1>
  <a:accent1><a:srgbClr val="00529B"/></a:accent1>
</a:clrScheme></a:themeElements></a:theme>`,
  );
  zip.file(
    'ppt/slideLayouts/slideLayout1.xml',
    `<?xml version="1.0"?>
<p:sldLayout type="title" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld name="封面"><p:bg><p:bgPr><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill></p:bgPr></p:bg><p:spTree/></p:cSld>
</p:sldLayout>`,
  );
  zip.file(
    'ppt/slideLayouts/slideLayout2.xml',
    `<?xml version="1.0"?>
<p:sldLayout type="blank" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld name="致谢尾页"><p:bg><p:bgPr><a:solidFill><a:srgbClr val="003A70"/></a:solidFill></p:bgPr></p:bg><p:spTree/></p:cSld>
</p:sldLayout>`,
  );
  zip.file(
    'ppt/slides/slide1.xml',
    `<?xml version="1.0"?><p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree/></p:cSld></p:sld>`,
  );
  zip.file(
    'ppt/slides/_rels/slide1.xml.rels',
    `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/></Relationships>`,
  );
  zip.file(
    'ppt/slides/slide2.xml',
    `<?xml version="1.0"?><p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:nvSpPr><p:cNvPr id="9" name="End"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="952500" y="2000000"/><a:ext cx="9000000" cy="1400000"/></a:xfrm></p:spPr><p:txBody><a:p><a:r><a:t>谢谢观看</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`,
  );
  zip.file(
    'ppt/slides/_rels/slide2.xml.rels',
    `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout2.xml"/></Relationships>`,
  );
  return zip.generateAsync({ type: 'nodebuffer' });
}

let t: TestApp;
beforeEach(async () => {
  t = await createTestApp();
});
afterEach(async () => {
  await t.close();
});

describe('PPT 自定义模板导入与复用集成测试', () => {
  it('上传解析 .pptx → 预览候选素材 → 保存为默认模板 → 新建 PPT 自动套用且不受应用换肤影响 → 删除后干净回退', async () => {
    const pptx = await sampleCorporatePptx();

    // 1. Parse uploaded PPTX via binary route.
    const parseRes = await t.request({
      method: 'POST',
      url: '/deck-templates/parse',
      headers: {
        'content-type': 'application/octet-stream',
        [DECK_TEMPLATE_NAME_HEADER]: encodeURIComponent('我的企业模板.pptx'),
      },
      payload: pptx,
    });
    expect(parseRes.statusCode).toBe(201);
    const parsed = deckTemplateParseResultSchema.parse(parseRes.json());
    expect(parsed.suggestedName).toBe('我的企业模板');
    expect(parsed.assignments.ending).not.toBeNull();

    // 2. Preview candidate chrome asset from draft.
    const previewRes = await t.request({
      method: 'GET',
      url: `/deck-templates/drafts/${parsed.draftId}/candidates/${parsed.assignments.ending}/preview`,
    });
    expect(previewRes.statusCode).toBe(200);
    expect(previewRes.headers['content-type']).toContain('image/svg+xml');

    // 3. Save template as default.
    const created = (
      await t.call(createDeckTemplateOp, {
        name: '公司季度汇报模板',
        draftId: parsed.draftId,
        assignments: parsed.assignments,
        setAsDefault: true,
      })
    ).body;
    expect(created.isDefault).toBe(true);
    expect(created.roles.ending).not.toBeNull();

    const list = (await t.call(listDeckTemplatesOp, {})).body.items;
    expect(list).toHaveLength(1);
    expect(list[0]?.id).toBe(created.id);

    // 4. Asset route serves saved ending chrome.
    const assetRes = await t.request({
      method: 'GET',
      url: `/deck-templates/${created.id}/assets/ending`,
    });
    expect(assetRes.statusCode).toBe(200);

    // 5. Switch app theme to Dracula: new deck omitting templateId still uses default imported template.
    await t.call(updateSettingsOp, { 'ui.theme': ThemePreference.Dracula });
    t.fake.enqueue(
      script().callTool('submit_outline', {
        title: '季度复盘',
        understanding: { audience: '管理层', duration: '10 分钟', assumptions: [] },
        slides: [
          { layout: SlideLayout.Cover, title: '季度复盘', points: ['概览'] },
          { layout: SlideLayout.Ending, title: '感谢聆听', points: ['Q&A'] },
        ],
      }),
      { agent: 'aw-slides' },
    );
    const defaultDeck = (await t.call(createDeckOp, { brief: '做一份季度复盘 PPT' })).body;
    expect(defaultDeck.templateId).toBe(created.id);
    await t.fake.settled();
    // Outline prompt informed the AI that this template has an ending slide.
    expect(t.fake.prompts.at(-1)?.text).toContain('ending');

    // 6. Explicitly passing templateId: null chooses a built-in theme instead of the default template.
    t.fake.enqueue(script(), { agent: 'aw-slides' });
    const builtinDeck = (
      await t.call(createDeckOp, { brief: '用内置 Codex 风格', theme: ThemeId.Codex, templateId: null })
    ).body;
    expect(builtinDeck.templateId).toBeNull();
    expect(builtinDeck.theme).toBe(ThemeId.Codex);
    await t.fake.settled();

    // 7. Update template name & toggle default off/on; switch existing deck onto template.
    const updatedTpl = (await t.call(updateDeckTemplateOp, { id: created.id, name: '新版汇报模板' })).body;
    expect(updatedTpl.name).toBe('新版汇报模板');
    const switched = (await t.call(updateDeckOp, { id: builtinDeck.id, templateId: created.id })).body;
    expect(switched.templateId).toBe(created.id);

    // 8. Delete template: deck references revert to null, default setting clears, disk assets removed.
    const assetDir = join(t.dataDir, DECK_TEMPLATES_DIR, created.id);
    expect(existsSync(assetDir)).toBe(true);
    await t.call(deleteDeckTemplateOp, { id: created.id });
    expect((await t.call(getDeckOp, { id: defaultDeck.id })).body.templateId).toBeNull();
    expect((await t.call(getSettingsOp, {})).body['ppt.defaultTemplateId']).toBeNull();
    expect(existsSync(assetDir)).toBe(false);
  });

  it('无效文件返回 DECK_TEMPLATE_INVALID，未知模板 ID 返回 DECK_TEMPLATE_NOT_FOUND', async () => {
    const bad = await t.request({
      method: 'POST',
      url: '/deck-templates/parse',
      headers: {
        'content-type': 'application/octet-stream',
        [DECK_TEMPLATE_NAME_HEADER]: encodeURIComponent('broken.pptx'),
      },
      payload: Buffer.from('not a pptx'),
    });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.code).toBe(ErrorCode.DeckTemplateInvalid);

    const missing = await t.call(createDeckOp, { brief: 'test', templateId: 'does-not-exist' });
    expect(missing.status).toBe(404);
    expect(missing.body).toMatchObject({ error: { code: ErrorCode.DeckTemplateNotFound } });
  });
});
