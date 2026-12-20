import { z } from 'zod';
import { DECK_TEMPLATE_NAME_MAX_CHARS } from '../../constants/limits.ts';
import { DeckTemplateRole, deckTemplateRoleSchema } from '../../enums/deck.ts';

export const hexColorSchema = z.string().regex(/^#[0-9a-fA-F]{6}$/);

/** Rectangle on the 1280×720 slide canvas (CSS pixels; 96 px = 1 inch in PowerPoint export). */
export const deckTemplateRectSchema = z.object({
  x: z.number().min(0).max(1280),
  y: z.number().min(0).max(720),
  w: z.number().min(80).max(1280),
  h: z.number().min(40).max(720),
});
export type DeckTemplateRect = z.infer<typeof deckTemplateRectSchema>;

/** Opaque palette matching `SlidePalette`, automatically extracted from an imported PPTX theme and contrast-checked. */
export const deckTemplatePaletteSchema = z.object({
  bg: hexColorSchema,
  surface: hexColorSchema,
  ink: hexColorSchema,
  sub: hexColorSchema,
  accent: hexColorSchema,
  fill: hexColorSchema,
  onFill: hexColorSchema,
  line: hexColorSchema,
  codeBg: hexColorSchema,
  codeInk: hexColorSchema,
});
export type DeckTemplatePalette = z.infer<typeof deckTemplatePaletteSchema>;

export const deckTemplateAssetMimeSchema = z.enum(['image/png', 'image/svg+xml']);
export type DeckTemplateAssetMime = z.infer<typeof deckTemplateAssetMimeSchema>;

/** Visual geometry, colours and asset presence for one template role (cover / section / content / ending). */
export const deckTemplateRoleSpecSchema = z.object({
  frame: deckTemplateRectSchema,
  titleBox: deckTemplateRectSchema.optional(),
  subtitleBox: deckTemplateRectSchema.optional(),
  bg: hexColorSchema,
  ink: hexColorSchema,
  sub: hexColorSchema,
  accent: hexColorSchema,
  titleSize: z.number().int().min(24).max(96).optional(),
  subtitleSize: z.number().int().min(16).max(48).optional(),
  align: z.enum(['left', 'center']).optional(),
  /** True when the role's visual artwork already carries baked-in copy (e.g. a graphic "Thanks" ending slide). */
  staticVisual: z.boolean().optional(),
  hasImage: z.boolean(),
  imageMime: deckTemplateAssetMimeSchema.optional(),
  sourceLabel: z.string().max(120).optional(),
});
export type DeckTemplateRoleSpec = z.infer<typeof deckTemplateRoleSpecSchema>;

export const deckTemplateRolesSchema = z.object({
  [DeckTemplateRole.Cover]: deckTemplateRoleSpecSchema,
  [DeckTemplateRole.Section]: deckTemplateRoleSpecSchema,
  [DeckTemplateRole.Content]: deckTemplateRoleSpecSchema,
  [DeckTemplateRole.Ending]: deckTemplateRoleSpecSchema.nullable(),
});
export type DeckTemplateRoles = z.infer<typeof deckTemplateRolesSchema>;

export const deckTemplateSchema = z.object({
  id: z.string(),
  name: z.string(),
  sourceFileName: z.string().nullable(),
  palette: deckTemplatePaletteSchema,
  roles: deckTemplateRolesSchema,
  isDefault: z.boolean(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type DeckTemplateDTO = z.infer<typeof deckTemplateSchema>;

/** One candidate slide or layout extracted from an uploaded `.pptx` / `.potx` file during import preview. */
export const deckTemplateCandidateSchema = z.object({
  id: z.string(),
  kind: z.enum(['layout', 'slide']),
  name: z.string(),
  detectedRole: deckTemplateRoleSchema.nullable(),
  roleSpec: deckTemplateRoleSpecSchema,
});
export type DeckTemplateCandidateDTO = z.infer<typeof deckTemplateCandidateSchema>;

export const deckTemplateAssignmentsSchema = z.object({
  [DeckTemplateRole.Cover]: z.string().min(1),
  [DeckTemplateRole.Section]: z.string().min(1),
  [DeckTemplateRole.Content]: z.string().min(1),
  [DeckTemplateRole.Ending]: z.string().min(1).nullable(),
});
export type DeckTemplateAssignments = z.infer<typeof deckTemplateAssignmentsSchema>;

/** Response of `POST /deck-templates/parse`: auto-classified candidates ready for user review and save. */
export const deckTemplateParseResultSchema = z.object({
  draftId: z.string(),
  suggestedName: z.string(),
  sourceFileName: z.string(),
  slideWidthPx: z.number(),
  slideHeightPx: z.number(),
  palette: deckTemplatePaletteSchema,
  candidates: z.array(deckTemplateCandidateSchema),
  assignments: deckTemplateAssignmentsSchema,
  warnings: z.array(z.string()),
});
export type DeckTemplateParseResultDTO = z.infer<typeof deckTemplateParseResultSchema>;

export const deckTemplateNameSchema = z.string().trim().min(1).max(DECK_TEMPLATE_NAME_MAX_CHARS);

export const createDeckTemplateRequestSchema = z.object({
  name: deckTemplateNameSchema,
  draftId: z.string().min(1),
  assignments: deckTemplateAssignmentsSchema,
  palette: deckTemplatePaletteSchema.optional(),
  roleOverrides: z
    .object({
      [DeckTemplateRole.Cover]: deckTemplateRoleSpecSchema.partial().optional(),
      [DeckTemplateRole.Section]: deckTemplateRoleSpecSchema.partial().optional(),
      [DeckTemplateRole.Content]: deckTemplateRoleSpecSchema.partial().optional(),
      [DeckTemplateRole.Ending]: deckTemplateRoleSpecSchema.partial().optional(),
    })
    .optional(),
  setAsDefault: z.boolean().optional(),
});
export type CreateDeckTemplateRequest = z.infer<typeof createDeckTemplateRequestSchema>;

export const updateDeckTemplateRequestSchema = z.object({
  id: z.string(),
  name: deckTemplateNameSchema.optional(),
  palette: deckTemplatePaletteSchema.optional(),
  roles: deckTemplateRolesSchema.optional(),
  setAsDefault: z.boolean().optional(),
});
export type UpdateDeckTemplateRequest = z.infer<typeof updateDeckTemplateRequestSchema>;
