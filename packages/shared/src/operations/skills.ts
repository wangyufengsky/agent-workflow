import { z } from 'zod';
import {
  discoverSkillsSchema,
  getSkillVersionSchema,
  hostSkillSchema,
  previewSkillSchema,
  projectSkillBindingSchema,
  SKILL_REQUEST_MAX_BYTES,
  saveSkillSchema,
  skillCandidateSchema,
  skillCatalogSchema,
  skillIssueSchema,
  skillPackageSchema,
  skillVersionSchema,
  updateSkillSchema,
  userSkillSchema,
  userSkillScopeSchema,
} from '../contracts/api/skills.ts';
import { OperationRisk } from '../enums/system.ts';
import { defineOperationContract } from './define.ts';

const common = { expose: { palette: false, assistant: false }, credentialFields: [] } as const;
const skillId = z.object({ id: z.uuid() });

const hostScope = z.object({ id: z.string().min(1).optional() });
export const listHostSkillsOp = defineOperationContract({
  ...common,
  id: 'skills.listHost',
  title: 'op.skills.listHost',
  description: 'List effective OpenCode skills for this conversation without reading package files',
  input: hostScope,
  output: z.object({ items: z.array(hostSkillSchema) }),
  risk: OperationRisk.Read,
  http: { method: 'GET', path: '/skills/host' },
});
export const previewHostSkillOp = defineOperationContract({
  ...common,
  id: 'skills.previewHost',
  title: 'op.skills.previewHost',
  description: 'Preview an effective OpenCode skill before saving it to the library',
  input: hostScope.extend({ name: z.string().min(1) }),
  output: skillPackageSchema,
  risk: OperationRisk.Read,
  http: { method: 'POST', path: '/skills/host/preview' },
});

export const listSkillsOp = defineOperationContract({
  ...common,
  id: 'skills.list',
  title: 'op.skills.list',
  description: 'List the user’s saved skills',
  input: z.object({}),
  output: z.object({ items: z.array(userSkillSchema) }),
  risk: OperationRisk.Read,
  http: { method: 'GET', path: '/skills' },
});

export const createSkillOp = defineOperationContract({
  ...common,
  id: 'skills.create',
  title: 'op.skills.create',
  description: 'Save an editable SKILL.md draft to My Skills',
  input: saveSkillSchema,
  output: userSkillSchema,
  risk: OperationRisk.Write,
  http: { method: 'POST', path: '/skills', status: 201, bodyLimit: SKILL_REQUEST_MAX_BYTES },
});

export const updateSkillOp = defineOperationContract({
  ...common,
  id: 'skills.update',
  title: 'op.skills.update',
  description: 'Save a new version of a user skill',
  input: updateSkillSchema,
  output: userSkillSchema,
  risk: OperationRisk.Write,
  http: { method: 'PUT', path: '/skills/:id', bodyLimit: SKILL_REQUEST_MAX_BYTES },
});

export const deleteSkillOp = defineOperationContract({
  ...common,
  id: 'skills.delete',
  title: 'op.skills.delete',
  description: 'Delete a user skill and release its role and workflow bindings',
  input: skillId,
  output: z.void(),
  risk: OperationRisk.Critical,
  http: { method: 'DELETE', path: '/skills/:id' },
});

export const listProjectSkillBindingsOp = defineOperationContract({
  ...common,
  id: 'skills.listProjectBindings',
  title: 'op.skills.listProjectBindings',
  description: 'List the skills applied to each workflow in a project',
  input: projectSkillBindingSchema.pick({ projectId: true }),
  output: z.object({ items: z.array(projectSkillBindingSchema) }),
  risk: OperationRisk.Read,
  http: { method: 'GET', path: '/projects/:projectId/skill-bindings' },
});

export const setProjectSkillBindingOp = defineOperationContract({
  ...common,
  id: 'skills.setProjectBinding',
  title: 'op.skills.setProjectBinding',
  description: 'Choose the user skills for new tasks of one project workflow',
  input: projectSkillBindingSchema,
  output: projectSkillBindingSchema,
  risk: OperationRisk.Write,
  http: { method: 'PUT', path: '/projects/:projectId/skill-bindings/:workflowKey' },
});

export const getSkillCatalogOp = defineOperationContract({
  ...common,
  id: 'skills.catalog',
  title: 'op.skills.catalog',
  description: 'Read the built-in skill catalog and user skill usage scopes',
  input: z.object({}),
  output: skillCatalogSchema,
  risk: OperationRisk.Read,
  http: { method: 'GET', path: '/skills/catalog' },
});

export const setSkillScopeOp = defineOperationContract({
  ...common,
  id: 'skills.setScope',
  title: 'op.skills.setScope',
  description:
    'Set assistant use and task roles for all projects or individual projects, preserving any legacy workflow restrictions',
  input: userSkillScopeSchema,
  output: userSkillScopeSchema,
  risk: OperationRisk.Write,
  http: { method: 'PUT', path: '/skills/:id/scope' },
});

export const discoverSkillsOp = defineOperationContract({
  ...common,
  id: 'skills.discover',
  title: 'op.skills.discover',
  description: 'List local skill sources without enabling them',
  input: discoverSkillsSchema,
  output: z.object({ items: z.array(skillCandidateSchema), issues: z.array(skillIssueSchema) }),
  risk: OperationRisk.Read,
  http: { method: 'GET', path: '/skills/discover' },
});
export const previewSkillOp = defineOperationContract({
  ...common,
  id: 'skills.preview',
  title: 'op.skills.preview',
  description: 'Preview a folder, ZIP archive or discovered skill without saving',
  input: previewSkillSchema,
  output: z.object({ items: z.array(skillPackageSchema) }),
  risk: OperationRisk.Read,
  http: { method: 'POST', path: '/skills/preview', bodyLimit: SKILL_REQUEST_MAX_BYTES },
});
export const getSkillVersionOp = defineOperationContract({
  ...common,
  id: 'skills.getVersion',
  title: 'op.skills.getVersion',
  description: 'Read a published skill version and all its files',
  input: getSkillVersionSchema,
  output: skillVersionSchema,
  risk: OperationRisk.Read,
  http: { method: 'GET', path: '/skills/:id/versions/:version' },
});
