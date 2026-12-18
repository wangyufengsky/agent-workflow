import { DeckThemeId } from '../enums/deck.ts';
import { ThemeId } from '../enums/ui.ts';
import { THEMES } from './registry.ts';
import type { SlidePalette } from './theme-definition.ts';

const spdbBankPalette: SlidePalette = {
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
};

/** Opaque colours used by PPT rendering and PowerPoint export, keyed by the deck's own theme. */
export const DECK_SLIDE_PALETTES: Record<DeckThemeId, SlidePalette> = {
  [DeckThemeId.SpdbBank]: spdbBankPalette,
  [DeckThemeId.Default]: THEMES[ThemeId.Default].slides,
  [DeckThemeId.ClaudeCode]: THEMES[ThemeId.ClaudeCode].slides,
  [DeckThemeId.Codex]: THEMES[ThemeId.Codex].slides,
  [DeckThemeId.Deepseek]: THEMES[ThemeId.Deepseek].slides,
  [DeckThemeId.Dracula]: THEMES[ThemeId.Dracula].slides,
};
