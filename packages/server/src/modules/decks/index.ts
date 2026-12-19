import type { FastifyInstance } from 'fastify';
import { registerDeckTemplateRoutes } from './deck-templates.routes.ts';
import { createDeckTemplatesService } from './deck-templates.service.ts';
import { decksOperations } from './decks.operations.ts';
import { createDecksService, type DecksServiceDeps } from './decks.service.ts';

export { createDeckTemplatesRepo } from './deck-templates.repo.ts';
export type { DeckTemplatesService } from './deck-templates.service.ts';
export { deckTemplatesTable } from './deck-templates.table.ts';
export type { DecksService } from './decks.service.ts';
export { deckMaterialsTable, deckRunsTable, deckSlidesTable, decksTable } from './decks.table.ts';
export { parsePptxTemplate, parseThemeXml, templateNameFromFilename } from './ppt-template.parser.ts';

export function createDecksModule(deps: Omit<DecksServiceDeps, 'templates'>) {
  const templates = createDeckTemplatesService({ db: deps.db, clock: deps.clock });
  const service = createDecksService({ ...deps, templates });
  return {
    service,
    templates,
    operations: decksOperations(service, templates),
    registerRoutes: (server: FastifyInstance) => registerDeckTemplateRoutes(server, templates),
  };
}
