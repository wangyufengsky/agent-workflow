import type { DeckTemplateAppearanceDTO, DeckTemplateSnapshotDTO, DeckThemeId } from '@aw/shared';
import { DECK_SLIDE_PALETTES } from '@aw/shared/theme';
import type { SlidePalette } from '../../theme/theme-definition.ts';

export type DeckTemplateLikeness = DeckTemplateAppearanceDTO | DeckTemplateSnapshotDTO;

/** A custom template replaces the built-in palette; its absence falls back to the stored theme. */
export function deckPaletteOf(deck: { theme: DeckThemeId; template: DeckTemplateLikeness | null }): SlidePalette {
  return deck.template?.palette ?? DECK_SLIDE_PALETTES[deck.theme];
}
