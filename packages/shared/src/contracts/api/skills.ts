import { z } from 'zod';
import { SKILL_SELECTION_MAX, USER_SKILL_MAX_CHARS } from '../../constants/limits.ts';
import { SessionAgent } from '../../enums/workflow.ts';
import { DEFINITION_KEY_PATTERN } from './workflows.ts';

export const builtinSkillId = (name: string) => 'builtin:' + name;
// 宿主条目只在草稿与消息回执中以名称标识。个人库、委派和工作流仍只接受原来的固定版本。
export const hostSkillId = (name: string) => 'host:' + name;
export const hostSkillName = (id: string) => (id.startsWith('host:') ? id.slice(5) : undefined);
export const hostSkillSchema = z.object({
  name: z.string().min(1),
  description: z.string(),
  source: z.enum(['user', 'project', 'opencode']),
  resources: z.boolean(),
});
export type HostSkillDTO = z.infer<typeof hostSkillSchema>;
const assistantSkillId = z.union([z.uuid(), z.string().regex(/^builtin:aw-[a-z0-9-]+$/)]);
export const assistantSkillIdsSchema = z.array(assistantSkillId).max(SKILL_SELECTION_MAX);
export const skillRefSchema = z.object({
  id: assistantSkillId,
  name: z.string(),
  version: z.number().int().positive(),
});
export const usedSkillRefSchema = z.union([
  skillRefSchema,
  z.object({ id: z.string().startsWith('host:'), name: z.string().min(1), version: z.literal(0) }),
]);
export type SkillRef = z.infer<typeof skillRefSchema>;

const roleIdsSchema = z.array(z.uuid()).min(1).nullable();
// 旧任务正文快照没有 roleIds，继续适用于该任务的所有会话。
export const skillSnapshotSchema = skillRefSchema.extend({
  body: z.string(),
  description: z.string().optional(),
  automatic: z.boolean().optional(),
  roleIds: roleIdsSchema.optional(),
});
export type SkillSnapshot = z.infer<typeof skillSnapshotSchema>;
export const skillSnapshotsSchema = z.array(skillSnapshotSchema);

export const userSkillSchema = skillRefSchema.extend({
  description: z.string(),
  source: z.string(),
  assistantEnabled: z.boolean(),
  projectId: z.string().optional(),
  origin: z.string().optional(),
});
export type UserSkillDTO = z.infer<typeof userSkillSchema>;

export const skillIdsSchema = z.array(z.uuid()).max(SKILL_SELECTION_MAX);
export const SKILL_PACKAGE_MAX_BYTES = 128 * 1024 * 1024;
export const SKILL_PACKAGE_MAX_FILES = 2048;
// Base64 正文外另有转义后的入口、路径和 JSON 元数据。
export const SKILL_REQUEST_MAX_BYTES = SKILL_PACKAGE_MAX_BYTES * 2;
const skillFileSchema = z.object({ path: z.string().min(1), data: z.base64() });
export type SkillFile = z.infer<typeof skillFileSchema>;
const files = z.array(skillFileSchema).max(SKILL_PACKAGE_MAX_FILES);
const origin = z.string().min(1).max(4096).optional();
const projectId = z.string().min(1).optional();
export const saveSkillSchema = z.object({
  source: z.string().min(1).max(USER_SKILL_MAX_CHARS),
  files: files.optional(),
  origin,
  projectId,
});
export type SaveSkill = z.infer<typeof saveSkillSchema>;
export const updateSkillSchema = saveSkillSchema.extend({
  id: z.uuid(),
  baseVersion: z.number().int().positive().optional(),
});
export const discoverSkillsSchema = z.object({ projectId });
export const skillIssueSchema = z.object({
  path: z.string(),
  reason: z.enum([
    'frontmatter',
    'yaml',
    'name',
    'description',
    'cycle',
    'outside',
    'link',
    'path',
    'conflict',
    'size',
    'utf8',
    'length',
    'missing',
    'checksum',
    'zip',
    'read',
    'write',
    'stale',
    'project',
  ]),
});
export type SkillIssue = z.infer<typeof skillIssueSchema>;
export const skillCandidateSchema = z.object({
  location: z.string(),
  projectId,
  name: z.string(),
  description: z.string(),
  conflict: z.boolean(),
});
export type SkillCandidate = z.infer<typeof skillCandidateSchema>;
export const previewSkillSchema = z.object({
  input: z.union([
    z.object({ files }),
    z.object({ zip: z.base64(), filename: z.string().min(1) }),
    z.object({ location: z.string(), projectId }),
  ]),
});
export type SkillImport = z.infer<typeof previewSkillSchema>['input'];
export const skillPackageSchema = z.object({
  name: z.string(),
  source: z.string(),
  files,
  origin,
  projectId,
});
export type SkillPackage = z.infer<typeof skillPackageSchema>;
export const getSkillVersionSchema = z.object({ id: z.uuid(), version: z.coerce.number().int().positive() });
export const skillVersionSchema = skillPackageSchema.extend({ versions: z.array(z.number().int().positive()) });
export const projectSkillBindingSchema = z.object({
  projectId: z.string().min(1),
  workflowKey: z.string().regex(DEFINITION_KEY_PATTERN),
  skillIds: skillIdsSchema,
});
export type ProjectSkillBinding = z.infer<typeof projectSkillBindingSchema>;

export const workflowSkillScopeSchema = projectSkillBindingSchema
  .omit({ skillIds: true })
  .extend({ roleIds: roleIdsSchema });
export type WorkflowSkillScope = z.infer<typeof workflowSkillScopeSchema>;
// 不接受意外传入的流程字段，避免无效的旧绑定被解释为跨流程授权。
const roleSkillScopeSchema = z.strictObject({
  projectId: z.string().min(1).nullable(),
  roleIds: roleIdsSchema.unwrap(),
});
export type RoleSkillScope = z.infer<typeof roleSkillScopeSchema>;
export const skillBindingScopeSchema = z.union([workflowSkillScopeSchema, roleSkillScopeSchema]);
export type SkillBindingScope = z.infer<typeof skillBindingScopeSchema>;

export const userSkillScopeSchema = z.object({
  id: z.uuid(),
  assistantEnabled: z.boolean(),
  assistantAuto: z.boolean().optional(),
  bindings: z.array(skillBindingScopeSchema),
});
export type UserSkillScope = z.infer<typeof userSkillScopeSchema>;

export const builtinSkillSchema = z.object({
  name: z.string(),
  description: z.string(),
  source: z.string(),
  assistantEnabled: z.boolean(),
  agents: z.array(z.enum(SessionAgent)),
  workflows: z.array(z.string()).optional(),
});
export type BuiltinSkillDTO = z.infer<typeof builtinSkillSchema>;

export const skillCatalogSchema = z.object({
  builtin: z.array(builtinSkillSchema),
  scopes: z.array(userSkillScopeSchema),
});
