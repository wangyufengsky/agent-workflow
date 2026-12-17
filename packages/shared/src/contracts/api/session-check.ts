import { z } from 'zod';

const id = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .regex(/^[\p{L}\p{N}_.-]+$/u);
// 精确 GET 目标由用户选择。禁止凭据、查询串、片段与路径模板。
const address = z
  .string()
  .max(1024)
  .refine((s) => {
    if (!URL.canParse(s) || /[\s\\?#@{}]/u.test(s)) return false;
    const u = new URL(s);
    return (
      ['http:', 'https:'].includes(u.protocol) &&
      !u.username &&
      !u.password &&
      u.pathname !== '//' &&
      !/(?:^|\/)(?:secrets?|tokens?|api[-_]?key|credentials?)(?:\/|$)/iu.test(u.pathname)
    );
  });
export const checkTargetSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('service'), id, url: address }),
  z.strictObject({ kind: z.literal('build'), id, url: address }),
  z.strictObject({ kind: z.literal('task'), id }),
]);
export type CheckTarget = z.infer<typeof checkTargetSchema>;
export const followUpSchema = z.strictObject({
  target: checkTargetSchema,
  expiresAt: z.int().positive().max(8640000000000000),
  maxChecks: z.int().min(1).max(12),
  costLimitUsd: z.number().positive().optional(),
  saveReceipt: z.boolean(),
});
export type FollowUp = z.infer<typeof followUpSchema>;
export const checkEvidenceSchema = z.object({
  id,
  state: z.enum(['pending', 'success', 'failure', 'blocked']),
  checkedAt: z.int(),
  http: z.int().optional(),
  taskStatus: z.string().optional(),
  zone: z.string().optional(),
  commit: z.string().nullable().optional(),
  branch: z.string().nullable().optional(),
  clean: z.boolean().optional(),
  recent: z
    .array(z.object({ id, key: id, status: z.string(), updatedAt: z.number() }))
    .max(10)
    .optional(),
  problem: z
    .enum([
      'offline',
      'target',
      'condition',
      'redirect',
      'mismatch',
      'unavailable',
      'authorization',
      'scope',
      'limit',
      'unconfirmed',
    ])
    .optional(),
});
export type CheckEvidence = z.infer<typeof checkEvidenceSchema>;
export const followUpViewSchema = checkEvidenceSchema.extend({
  kind: z.enum(['service', 'build', 'task']),
  used: z.int().nonnegative(),
  maxChecks: z.int().positive(),
  expiresAt: z.int(),
  costLimitUsd: z.number().positive().optional(),
  saveReceipt: z.boolean(),
  file: z.string().optional(),
});
export type FollowUpView = z.infer<typeof followUpViewSchema>;
