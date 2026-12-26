import { unifiedSearchQuerySchema, unifiedSearchResponseSchema } from '../contracts/api/search.ts';
import { OperationRisk } from '../enums/system.ts';
import { defineOperationContract } from './define.ts';

export const unifiedSearchOp = defineOperationContract({
  id: 'search.unified',
  title: 'op.search.unified',
  description: 'Search memories, Q&A turns, design sections, PPT page titles and task step titles',
  input: unifiedSearchQuerySchema,
  output: unifiedSearchResponseSchema,
  risk: OperationRisk.Read,
  http: { method: 'GET', path: '/search' },
  expose: { palette: false, assistant: false },
  credentialFields: [],
});
