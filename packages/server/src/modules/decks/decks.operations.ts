import {
  createDeckOp,
  createDeckTemplateOp,
  deleteDeckOp,
  deleteDeckTemplateOp,
  deleteSlideOp,
  generateDeckOp,
  getDeckOp,
  getDeckTemplateOp,
  insertSlideOp,
  listDecksOp,
  listDeckTemplatesOp,
  moveSlideOp,
  restoreSlideOp,
  reviseOutlineOp,
  reviseSlidesOp,
  stopDeckOp,
  updateDeckOp,
  updateDeckTemplateOp,
  updateOutlineOp,
  updateSlideOp,
} from '@aw/shared';
import { implement } from '../../core/operations/operations.ts';
import type { DeckTemplatesService } from './deck-templates.service.ts';
import type { DecksService } from './decks.service.ts';

export function decksOperations(decks: DecksService, templates: DeckTemplatesService) {
  return [
    implement(listDecksOp, (input) => decks.list(input)),
    implement(getDeckOp, ({ id }) => decks.get(id)),
    implement(createDeckOp, (input) => decks.create(input)),
    implement(updateDeckOp, ({ id, title, theme, templateId }) => decks.update(id, { title, theme, templateId })),
    implement(reviseOutlineOp, ({ id, instruction, model }) => decks.reviseOutline(id, instruction, model)),
    implement(updateOutlineOp, ({ id, slides }) => decks.updateOutline(id, { slides })),
    implement(generateDeckOp, ({ id, model }) => decks.generate(id, model)),
    implement(reviseSlidesOp, ({ id, slideIds, instruction, model }) =>
      decks.reviseSlides(id, slideIds, instruction, model),
    ),
    implement(updateSlideOp, ({ id, slideId, content, notes }) =>
      decks.updateSlide(id, slideId, { author: 'user', content, notes }),
    ),
    implement(restoreSlideOp, ({ id, slideId }) => decks.restoreSlide(id, slideId)),
    implement(insertSlideOp, ({ id, model, ...page }) => decks.insertSlide(id, page, model)),
    implement(moveSlideOp, ({ id, slideId, toSeq }) => decks.moveSlide(id, slideId, toSeq)),
    implement(deleteSlideOp, ({ id, slideId }) => decks.deleteSlide(id, slideId)),
    implement(stopDeckOp, ({ id }) => decks.stop(id)),
    implement(deleteDeckOp, ({ id }) => decks.delete(id)),
    implement(listDeckTemplatesOp, () => ({ items: templates.list() })),
    implement(getDeckTemplateOp, ({ id }) => templates.get(id)),
    implement(createDeckTemplateOp, (input) => templates.create(input)),
    implement(updateDeckTemplateOp, (input) => templates.update(input)),
    implement(deleteDeckTemplateOp, ({ id }) => templates.delete(id)),
  ];
}
