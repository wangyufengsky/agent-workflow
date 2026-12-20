import type { Db } from '../../core/db/database.ts';
import { searchOperations } from './search.operations.ts';
import { createSearchService } from './search.service.ts';

export function createSearchModule({ db }: { db: Db }) {
  const service = createSearchService({ db });
  return { service, operations: searchOperations(service) };
}

export type { SearchService } from './search.service.ts';
