import { describe, expect, it } from 'vitest';
import {
  createDeckRequestSchema,
  DECK_THEME_IDS,
  DEFAULT_DECK_THEME,
  DeckTemplateLayer,
  DeckThemeId,
  deckSlidePaletteSchema,
  deckTemplateSchema,
  deckThemeIdSchema,
  THEME_IDS,
  ThemePreference,
  themeIdSchema,
  themePreferenceSchema,
  updateDeckRequestSchema,
} from '../../index.ts';
import { DECK_SLIDE_PALETTES, THEMES } from '../../theme/index.ts';

describe('PPT 主题契约', () => {
  it('默认使用浦发银行，并保留六个可选主题', () => {
    expect(DEFAULT_DECK_THEME).toBe(DeckThemeId.SpdbBank);
    expect(DECK_THEME_IDS).toEqual([
      DeckThemeId.SpdbBank,
      DeckThemeId.Default,
      DeckThemeId.ClaudeCode,
      DeckThemeId.Codex,
      DeckThemeId.Deepseek,
      DeckThemeId.Dracula,
    ]);
  });

  it('创建请求接受省略主题，也接受六个显式主题', () => {
    const brief = '季度经营汇报';
    expect(createDeckRequestSchema.parse({ brief })).not.toHaveProperty('theme');
    for (const theme of DECK_THEME_IDS) {
      expect(createDeckRequestSchema.parse({ brief, theme }).theme).toBe(theme);
    }
  });

  it('拒绝未知主题和已移除的旧 spdb 值', () => {
    expect(deckThemeIdSchema.safeParse('not_a_theme').success).toBe(false);
    expect(deckThemeIdSchema.safeParse('spdb').success).toBe(false);
  });

  it('不扩展应用主题与设置可选值', () => {
    expect(THEME_IDS).toEqual([
      DeckThemeId.Default,
      DeckThemeId.ClaudeCode,
      DeckThemeId.Codex,
      DeckThemeId.Deepseek,
      DeckThemeId.Dracula,
    ]);
    expect(Object.keys(ThemePreference)).toHaveLength(6);
    expect(themeIdSchema.safeParse(DeckThemeId.SpdbBank).success).toBe(false);
    expect(themePreferenceSchema.safeParse(DeckThemeId.SpdbBank).success).toBe(false);
  });

  it('每个 PPT 主题都有对应的幻灯片调色板', () => {
    expect(Object.keys(DECK_SLIDE_PALETTES)).toEqual(DECK_THEME_IDS);
    expect(DECK_SLIDE_PALETTES[DeckThemeId.SpdbBank]).toEqual({
      bg: '#ffffff',
      surface: '#f2f6fb',
      ink: '#17233c',
      sub: '#4c5c75',
      accent: '#00529b',
      fill: '#00529b',
      onFill: '#ffffff',
      line: '#c9d6e5',
      codeBg: '#10233f',
      codeInk: '#f2f7ff',
    });
    for (const id of THEME_IDS) {
      expect(DECK_SLIDE_PALETTES[id]).toBe(THEMES[id].slides);
    }
  });

  it('模板创建与更新请求可选用自定义模板并清空回到内置主题', () => {
    expect(createDeckRequestSchema.parse({ brief: '季度经营汇报', templateId: 'tpl-1' }).templateId).toBe('tpl-1');
    expect(updateDeckRequestSchema.parse({ id: 'deck-1', templateId: 'tpl-1' }).templateId).toBe('tpl-1');
    expect(updateDeckRequestSchema.parse({ id: 'deck-1', templateId: null }).templateId).toBeNull();
  });

  it('自定义模板快照只接受不透明调色板、PNG/JPEG 与画布内坐标', () => {
    const palette = {
      bg: '#ffffff',
      surface: '#f5f7fa',
      ink: '#17233c',
      sub: '#4c5c75',
      accent: '#00529b',
      fill: '#00529b',
      onFill: '#ffffff',
      line: '#c9d6e5',
      codeBg: '#10233f',
      codeInk: '#f2f7ff',
    };
    expect(deckSlidePaletteSchema.parse(palette)).toEqual(palette);
    expect(deckSlidePaletteSchema.safeParse({ ...palette, bg: 'white' }).success).toBe(false);
    const template = deckTemplateSchema.parse({
      id: 'tpl-1',
      name: '客户经营',
      palette,
      fontFamily: 'Microsoft YaHei',
      decorations: [
        {
          dataUrl: 'data:image/png;base64,iVBORw0KGgo=',
          x: 0,
          y: 0,
          w: 1280,
          h: 720,
          layer: DeckTemplateLayer.Background,
        },
      ],
      createdAt: 1,
    });
    expect(template.decorations[0]?.layer).toBe(DeckTemplateLayer.Background);
    expect(
      deckTemplateSchema.safeParse({
        ...template,
        decorations: [{ ...template.decorations[0], dataUrl: 'data:image/svg+xml;base64,PHN2Zz4=' }],
      }).success,
    ).toBe(false);
    expect(
      deckTemplateSchema.safeParse({
        ...template,
        decorations: [{ ...template.decorations[0], x: 1281 }],
      }).success,
    ).toBe(false);
  });
});
