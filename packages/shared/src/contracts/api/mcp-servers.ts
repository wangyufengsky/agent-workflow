import { z } from 'zod';
import { ExternalMcpTransport, externalMcpTransportSchema } from '../../enums/assistant.ts';

export const managedMcpServerNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/);

const stringMapSchema = z.record(z.string().trim().min(1).max(128), z.string().max(4096));

export const managedMcpServerSchema = z.object({
  id: z.string(),
  name: managedMcpServerNameSchema,
  transport: externalMcpTransportSchema,
  command: z.array(z.string().min(1)).nullable(),
  cwd: z.string().nullable(),
  url: z.string().nullable(),
  envKeys: z.array(z.string()),
  hasEnvSecrets: z.boolean(),
  headerKeys: z.array(z.string()),
  hasHeaderSecrets: z.boolean(),
  timeoutMs: z.number().int().positive().nullable(),
  enabled: z.boolean(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type ManagedMcpServerDTO = z.infer<typeof managedMcpServerSchema>;

const httpUrlSchema = z
  .string()
  .trim()
  .url()
  .refine((value) => /^https?:\/\//i.test(value), { message: 'Only http(s) URLs are allowed' });

export const createManagedMcpServerInputSchema = z
  .object({
    name: managedMcpServerNameSchema,
    transport: externalMcpTransportSchema,
    command: z.array(z.string().trim().min(1).max(512)).min(1).max(64).optional(),
    cwd: z.string().trim().min(1).max(1024).nullable().optional(),
    url: httpUrlSchema.optional(),
    env: stringMapSchema.optional(),
    headers: stringMapSchema.optional(),
    timeoutMs: z.number().int().min(1000).max(300_000).nullable().optional(),
    enabled: z.boolean().optional(),
  })
  .superRefine((val, ctx) => {
    if (val.transport === ExternalMcpTransport.Local) {
      if (!val.command || val.command.length === 0) {
        ctx.addIssue({ code: 'custom', path: ['command'], message: 'Local MCP server requires a command' });
      }
      if (val.url !== undefined) {
        ctx.addIssue({ code: 'custom', path: ['url'], message: 'Local MCP server must not set url' });
      }
    } else {
      if (!val.url) {
        ctx.addIssue({ code: 'custom', path: ['url'], message: 'Remote MCP server requires a URL' });
      }
      if (val.command !== undefined) {
        ctx.addIssue({ code: 'custom', path: ['command'], message: 'Remote MCP server must not set command' });
      }
    }
  });
export type CreateManagedMcpServerInput = z.infer<typeof createManagedMcpServerInputSchema>;

export const updateManagedMcpServerInputSchema = z.object({
  id: z.string(),
  name: managedMcpServerNameSchema.optional(),
  transport: externalMcpTransportSchema.optional(),
  command: z.array(z.string().trim().min(1).max(512)).min(1).max(64).nullable().optional(),
  cwd: z.string().trim().min(1).max(1024).nullable().optional(),
  url: httpUrlSchema.nullable().optional(),
  env: stringMapSchema.optional(),
  headers: stringMapSchema.optional(),
  timeoutMs: z.number().int().min(1000).max(300_000).nullable().optional(),
  enabled: z.boolean().optional(),
});
export type UpdateManagedMcpServerInput = z.infer<typeof updateManagedMcpServerInputSchema>;

export const managedMcpToolSchema = z.object({
  name: z.string(),
  description: z.string().nullable(),
});
export type ManagedMcpToolDTO = z.infer<typeof managedMcpToolSchema>;

export const testManagedMcpServerResponseSchema = z.object({
  ok: z.literal(true),
  tools: z.array(managedMcpToolSchema),
  latencyMs: z.number().int().nonnegative(),
});
export type TestManagedMcpServerResponse = z.infer<typeof testManagedMcpServerResponseSchema>;
