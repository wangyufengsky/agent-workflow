import { z } from 'zod';
import {
  createDeckRequestSchema,
  deckSchema,
  deckSlideRefSchema,
  deckSummarySchema,
  deleteDeckTemplateRequestSchema,
  generateDeckRequestSchema,
  insertSlideRequestSchema,
  listDecksQuerySchema,
  listDeckTemplatesOutputSchema,
  moveSlideRequestSchema,
  reviseOutlineRequestSchema,
  reviseSlidesRequestSchema,
  updateDeckRequestSchema,
  updateOutlineRequestSchema,
  updateSlideRequestSchema,
} from '../contracts/api/decks.ts';
import { EntityKind, InputRef } from '../enums/entity.ts';
import { OperationRisk } from '../enums/system.ts';
import { defineOperationContract } from './define.ts';

const byId = z.object({ id: z.string() });
// PPT is a feature the assistant can use too (D96); creating and changing one needs its confirmation.
const common = { expose: { palette: false, assistant: true }, credentialFields: [] } as const;
const deckRef = { id: InputRef.Deck } as const;
const produces = { kind: EntityKind.Deck, ref: (d: z.output<typeof deckSchema>) => ({ id: d.id, title: d.title }) };
const templateExposure = { expose: { palette: false, assistant: false }, credentialFields: [] } as const;
/** Imported master images stay out of model context and assistant transcripts; UI and REST still receive the snapshot. */
const deckForAssistant = (deck: z.output<typeof deckSchema>) => ({
  ...deck,
  template: deck.template === null ? null : { ...deck.template, decorations: [] },
});
const deckResult = { ...common, assistantOutput: deckForAssistant } as const;

export const listDeckTemplatesOp = defineOperationContract({
  ...templateExposure,
  id: 'deckTemplates.list',
  title: 'op.deckTemplates.list',
  description: 'Saved custom PPT templates built from user-provided PowerPoint files, newest first',
  input: z.object({}),
  output: listDeckTemplatesOutputSchema,
  risk: OperationRisk.Read,
  http: { method: 'GET', path: '/deck-templates' },
});

export const deleteDeckTemplateOp = defineOperationContract({
  ...templateExposure,
  id: 'deckTemplates.delete',
  title: 'op.deckTemplates.delete',
  description: 'Delete a saved custom PPT template; PPTs already using it keep their saved appearance',
  input: deleteDeckTemplateRequestSchema,
  output: z.void(),
  risk: OperationRisk.Write,
  http: { method: 'DELETE', path: '/deck-templates/:id' },
});

export const listDecksOp = defineOperationContract({
  ...common,
  id: 'decks.list',
  title: 'op.decks.list',
  description: 'PPTs (slide decks the app makes from a brief and material), most recently updated first',
  input: listDecksQuerySchema,
  output: z.object({ items: z.array(deckSummarySchema), nextCursor: z.string().nullable() }),
  risk: OperationRisk.Read,
  http: { method: 'GET', path: '/decks' },
});

export const getDeckOp = defineOperationContract({
  ...deckResult,
  id: 'decks.get',
  refs: deckRef,
  title: 'op.decks.get',
  description: 'A PPT: its brief, material, the AI understanding, every page (outline and content) and its AI work',
  input: byId,
  output: deckSchema,
  risk: OperationRisk.Read,
  http: { method: 'GET', path: '/decks/:id' },
});

export const createDeckOp = defineOperationContract({
  ...deckResult,
  id: 'decks.create',
  refs: { projectId: InputRef.Project },
  title: 'op.decks.create',
  description:
    'Create a PPT from a brief and material such as pasted text, a task result, a specific document or spreadsheet ' +
    'version (artifact with taskId and artifactVersionId), a knowledge conversation, a project design (design with refId), ' +
    'or a completed Git review or comparison (git_review with refId). ' +
    'A saved custom template can be selected with templateId; otherwise the default bank theme is used. ' +
    'The user confirms the outline before pages are made.',
  input: createDeckRequestSchema,
  output: deckSchema,
  risk: OperationRisk.Write,
  produces,
  http: { method: 'POST', path: '/decks', status: 201 },
});

export const updateDeckOp = defineOperationContract({
  ...deckResult,
  id: 'decks.update',
  refs: deckRef,
  title: 'op.decks.update',
  description: 'Rename a PPT or change its theme or custom template (no AI work; pages update their look at once)',
  input: updateDeckRequestSchema,
  output: deckSchema,
  risk: OperationRisk.Write,
  http: { method: 'PATCH', path: '/decks/:id' },
});

export const reviseOutlineOp = defineOperationContract({
  ...deckResult,
  id: 'decks.reviseOutline',
  refs: deckRef,
  title: 'op.decks.reviseOutline',
  description:
    "Let the AI rewrite a PPT's outline following an instruction (or write it again without one), before the outline is confirmed",
  input: reviseOutlineRequestSchema,
  output: deckSchema,
  risk: OperationRisk.Write,
  http: { method: 'POST', path: '/decks/:id/outline/revise' },
});

export const updateOutlineOp = defineOperationContract({
  ...deckResult,
  id: 'decks.updateOutline',
  refs: deckRef,
  title: 'op.decks.updateOutline',
  description: "Save a PPT's outline as edited (pages with layout, title and points), before it is confirmed",
  input: updateOutlineRequestSchema,
  output: deckSchema,
  risk: OperationRisk.Write,
  http: { method: 'PUT', path: '/decks/:id/outline' },
});

export const generateDeckOp = defineOperationContract({
  ...deckResult,
  id: 'decks.generate',
  refs: deckRef,
  title: 'op.decks.generate',
  description:
    "Confirm a PPT's outline (the first time) and let the AI make every page not made yet; also continues after a stop",
  input: generateDeckRequestSchema,
  output: deckSchema,
  risk: OperationRisk.Write,
  http: { method: 'POST', path: '/decks/:id/generate' },
});

export const reviseSlidesOp = defineOperationContract({
  ...deckResult,
  id: 'decks.reviseSlides',
  refs: deckRef,
  title: 'op.decks.reviseSlides',
  description: 'Let the AI revise made pages of a PPT following an instruction; what it replaces can be restored',
  input: reviseSlidesRequestSchema,
  output: deckSchema,
  risk: OperationRisk.Write,
  http: { method: 'POST', path: '/decks/:id/revise' },
});

export const updateSlideOp = defineOperationContract({
  ...deckResult,
  id: 'decks.updateSlide',
  refs: deckRef,
  title: 'op.decks.updateSlide',
  description: "Change one page's content and speaker notes by hand",
  input: updateSlideRequestSchema,
  output: deckSchema,
  risk: OperationRisk.Write,
  http: { method: 'PUT', path: '/decks/:id/slides/:slideId' },
});

export const restoreSlideOp = defineOperationContract({
  ...deckResult,
  id: 'decks.restoreSlide',
  refs: deckRef,
  title: 'op.decks.restoreSlide',
  description: 'Undo the latest AI change of one page',
  input: deckSlideRefSchema,
  output: deckSchema,
  risk: OperationRisk.Write,
  http: { method: 'POST', path: '/decks/:id/slides/:slideId/restore' },
});

export const insertSlideOp = defineOperationContract({
  ...deckResult,
  id: 'decks.insertSlide',
  refs: deckRef,
  title: 'op.decks.insertSlide',
  description: 'Add a page (layout, title, points) to a PPT whose outline is confirmed; the AI makes only that page',
  input: insertSlideRequestSchema,
  output: deckSchema,
  risk: OperationRisk.Write,
  http: { method: 'POST', path: '/decks/:id/slides' },
});

export const moveSlideOp = defineOperationContract({
  ...deckResult,
  id: 'decks.moveSlide',
  refs: deckRef,
  title: 'op.decks.moveSlide',
  description: 'Move one page of a PPT to another position (from 1)',
  input: moveSlideRequestSchema,
  output: deckSchema,
  risk: OperationRisk.Write,
  http: { method: 'POST', path: '/decks/:id/slides/:slideId/move' },
});

export const deleteSlideOp = defineOperationContract({
  ...deckResult,
  id: 'decks.deleteSlide',
  refs: deckRef,
  title: 'op.decks.deleteSlide',
  description: 'Delete one page of a PPT (not its last page)',
  input: deckSlideRefSchema,
  output: deckSchema,
  risk: OperationRisk.Write,
  http: { method: 'DELETE', path: '/decks/:id/slides/:slideId' },
});

export const stopDeckOp = defineOperationContract({
  ...deckResult,
  id: 'decks.stop',
  refs: deckRef,
  title: 'op.decks.stop',
  description: "Stop a PPT's AI work in progress; pages made so far are kept",
  input: byId,
  output: deckSchema,
  risk: OperationRisk.Write,
  http: { method: 'POST', path: '/decks/:id/stop' },
});

export const deleteDeckOp = defineOperationContract({
  ...common,
  id: 'decks.delete',
  refs: deckRef,
  title: 'op.decks.delete',
  description: 'Delete a PPT with its pages and AI records',
  input: byId,
  output: z.void(),
  risk: OperationRisk.Critical,
  http: { method: 'DELETE', path: '/decks/:id' },
});
