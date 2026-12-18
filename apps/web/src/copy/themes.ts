import { DeckThemeId, ThemePreference } from '@aw/shared';

export const THEME_LABEL: Record<ThemePreference, string> = {
  [ThemePreference.Default]: '默认',
  [ThemePreference.ClaudeCode]: 'Claude Code',
  [ThemePreference.Codex]: 'Codex',
  [ThemePreference.Deepseek]: 'DeepSeek',
  [ThemePreference.Dracula]: 'Dracula',
  [ThemePreference.System]: '跟随系统',
};

/** PPT 的六套风格；「浦发银行」只用于幻灯片，不参与应用换肤。 */
export const DECK_THEME_LABEL: Record<DeckThemeId, string> = {
  [DeckThemeId.SpdbBank]: '浦发银行',
  [DeckThemeId.Default]: '默认',
  [DeckThemeId.ClaudeCode]: 'Claude Code',
  [DeckThemeId.Codex]: 'Codex',
  [DeckThemeId.Deepseek]: 'DeepSeek',
  [DeckThemeId.Dracula]: 'Dracula',
};
