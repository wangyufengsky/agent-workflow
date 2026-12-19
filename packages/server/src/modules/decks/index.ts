import type { FastifyInstance } from 'fastify';
import { registerDeckTemplateRoutes } from './deck-templates.routes.ts';
import { createDeckTemplatesService } from './deck-templates.service.ts';
import { decksOperations } from './decks.operations.ts';
import { createDecksService, type DecksServiceDeps } from './decks.service.ts';

export type { DeckTemplatesService } from './deck-templates.service.ts';
export type { DecksService } from './decks.service.ts';
export { deckMaterialsTable, deckRunsTable, deckSlidesTable, decksTable, deckTemplatesTable } from './decks.table.ts';

export function createDecksModule(deps: DecksServiceDeps) {
  const templates = createDeckTemplatesService({
    db: deps.db,
    unit: deps.unit,
    clock: deps.clock,
    settings: deps.settings,
    dataDir: deps.dataDir,
  });
  const service = createDecksService(deps, templates);
  return {
    service,
    templates,
    operations: decksOperations(service, templates),
    registerRoutes: (server: FastifyInstance) => registerDeckTemplateRoutes(server, templates),
  };
}
