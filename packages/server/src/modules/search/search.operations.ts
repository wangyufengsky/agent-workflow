import { unifiedSearchOp } from '@aw/shared';
import { implement } from '../../core/operations/operations.ts';
import type { SearchService } from './search.service.ts';

export function searchOperations(search: SearchService) {
  return [implement(unifiedSearchOp, ({ q, limit }) => search.unified(q, limit))];
}
