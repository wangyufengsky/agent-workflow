import {
  createSkillOp,
  deleteSkillOp,
  discoverSkillsOp,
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
import { createSkillsService } from './skills.service.ts';

export { withUserSkills } from './skill-markdown.ts';
export { createSkillRuntime, type SkillRuntime } from './skill-runtime.ts';
export type { SkillsService } from './skills.service.ts';

export function createSkillsModule(deps: Parameters<typeof createSkillsService>[0]) {
  const service = createSkillsService(deps);
  return {
    service,
    operations: [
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
