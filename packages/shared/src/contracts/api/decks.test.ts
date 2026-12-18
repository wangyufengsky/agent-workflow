import { describe, expect, it } from 'vitest';
import {
  createDeckRequestSchema,
  DECK_THEME_IDS,
  DEFAULT_DECK_THEME,
  DeckThemeId,
  deckThemeIdSchema,
  THEME_IDS,
  ThemePreference,
  themeIdSchema,
  themePreferenceSchema,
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
});
