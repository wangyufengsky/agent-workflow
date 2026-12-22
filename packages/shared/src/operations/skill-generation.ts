import { z } from 'zod';
import { SKILL_GENERATION_REQUEST_MAX_BYTES, skillGenerationSchema } from '../contracts/api/skill-generation.ts';
import { getSkillVersionSchema, skillPackageSchema } from '../contracts/api/skills.ts';
import { OperationRisk } from '../enums/system.ts';
import { defineOperationContract } from './define.ts';

const common = { expose: { palette: false, assistant: false }, credentialFields: [] } as const;

export const generateSkillOp = defineOperationContract({
  ...common,
  id: 'skills.generate',
  title: 'op.skills.generate',
  description: 'Draft a Skill package from explicitly selected excerpts without saving or running it',
  input: skillGenerationSchema,
  output: skillPackageSchema,
  risk: OperationRisk.Write,
  http: { method: 'POST', path: '/skills/generate', bodyLimit: SKILL_GENERATION_REQUEST_MAX_BYTES },
});
export const cancelSkillGenerationOp = defineOperationContract({
  ...common,
  id: 'skills.cancelGeneration',
  title: 'op.skills.cancelGeneration',
  description: 'Stop the current generation request',
  input: z.object({ requestId: z.uuid() }),
  output: z.void(),
  risk: OperationRisk.Write,
  http: { method: 'DELETE', path: '/skills/generate/:requestId' },
});
export const exportSkillOp = defineOperationContract({
  ...common,
  id: 'skills.export',
  title: 'op.skills.export',
  description: 'Export the selected Skill version as a portable ZIP',
  input: getSkillVersionSchema,
  output: z.object({ filename: z.string(), zip: z.base64() }),
  risk: OperationRisk.Read,
  http: { method: 'GET', path: '/skills/:id/versions/:version/export' },
});
export const skillGenerationOperations = [generateSkillOp, cancelSkillGenerationOp, exportSkillOp] as const;
