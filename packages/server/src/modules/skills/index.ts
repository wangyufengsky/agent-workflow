import {
  cancelSkillGenerationOp,
  createSkillOp,
  deleteSkillOp,
  discoverSkillsOp,
  exportSkillOp,
  generateSkillOp,
  getSkillCatalogOp,
  getSkillVersionOp,
  listProjectSkillBindingsOp,
  listSkillsOp,
  previewSkillOp,
  setProjectSkillBindingOp,
  setSkillScopeOp,
  updateSkillOp,
} from '@aw/shared';
import { implement } from '../../core/operations/operations.ts';
import { createSkillGeneration, type GenerationDeps } from './skill-generation.ts';
import { createSkillsService } from './skills.service.ts';

export type { ExcelSkills } from './skill-excel.ts';
export type { HostSnapshot } from './skill-host.ts';
export { createSkillRuntime, type SkillRuntime } from './skill-runtime.ts';
export type { FixedPromptCost, SkillsService } from './skills.service.ts';

export function createSkillsModule(deps: Parameters<typeof createSkillsService>[0] & GenerationDeps) {
  const service = createSkillsService(deps);
  const generation = createSkillGeneration(deps, service);
  return {
    service,
    operations: [
      implement(generateSkillOp, generation.generate),
      implement(cancelSkillGenerationOp, ({ requestId }) => generation.cancel(requestId)),
      implement(exportSkillOp, ({ id, version }) => generation.exportVersion(id, version)),
      implement(listSkillsOp, () => ({ items: service.list() })),
      implement(getSkillCatalogOp, () => service.catalog()),
      implement(setSkillScopeOp, (input) => service.setScope(input)),
      implement(discoverSkillsOp, ({ projectId }) => service.discover(projectId)),
      implement(previewSkillOp, async ({ input }) => ({ items: await service.preview(input) })),
      implement(getSkillVersionOp, ({ id, version }) => service.version(id, version)),
      implement(createSkillOp, service.create),
      implement(updateSkillOp, service.update),
      implement(deleteSkillOp, ({ id }) => service.remove(id)),
      implement(listProjectSkillBindingsOp, ({ projectId }) => ({ items: service.bindings(projectId) })),
      implement(setProjectSkillBindingOp, (input) => service.bind(input)),
    ],
  };
}
