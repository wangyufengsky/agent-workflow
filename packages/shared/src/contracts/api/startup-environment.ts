import { z } from 'zod';

// 只对来源仓库有意义的定位和配置覆盖。代理、凭据、签名和全局配置仍按用户设置生效。
const gitCheckout = new Set([
  'GIT_DIR',
  'GIT_COMMON_DIR',
  'GIT_WORK_TREE',
  'GIT_IMPLICIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_GRAFT_FILE',
  'GIT_SHALLOW_FILE',
  'GIT_REPLACE_REF_BASE',
  'GIT_PREFIX',
  'GIT_NAMESPACE',
  'GIT_CONFIG',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT',
]);

export function isGitCheckoutEnvironmentName(name: string): boolean {
  return gitCheckout.has(name) || /^GIT_CONFIG_(KEY|VALUE)_\d+$/.test(name);
}

const reserved = new Set([
  'AW_API_TOKEN',
  'AW_MCP_TOKEN',
  'AW_ASSISTANT_MCP_TOKEN',
  'AW_DATA_DIR',
  'AW_PORT',
  'AW_WEB_DIR',
  'AW_MIGRATIONS_DIR',
  'AW_PROMPTS_DIR',
  'AW_SKILLS_DIR',
  'AW_RIPGREP_DIR',
  'AW_OFFICE_WORKER_FILE',
  'AW_OPENCODE_PLUGIN_FILE',
  'AW_DESKTOP_EXECUTABLE',
  'AW_OPENCODE_MANAGED_ONLY',
  'AW_DESKTOP_ENTRY',
  'AW_APP_VERSION',
  'AW_FAKE_OPENCODE',
  'AW_FAKE_HOSTING_TOKEN',
  'AW_FAKE_HOSTING_REPO',
  'ELECTRON_RUN_AS_NODE',
  'OPENCODE_CONFIG_CONTENT',
]);

/** These settings go to build and tool processes after boot so they cannot reconfigure the backend's own loader. */
const toolOnly = new Set([
  'NODE_ENV',
  'NODE_OPTIONS',
  'NODE_PATH',
  'LD_AUDIT',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'DYLD_FRAMEWORK_PATH',
  'DYLD_FALLBACK_LIBRARY_PATH',
  'DYLD_FALLBACK_FRAMEWORK_PATH',
  'OPENSSL_CONF',
  'OPENSSL_MODULES',
]);

export function isStartupEnvironmentToolOnly(name: string): boolean {
  return toolOnly.has(name.toUpperCase());
}

export function isReservedStartupEnvironmentName(name: string): boolean {
  const key = name.toUpperCase();
  return reserved.has(key) || isGitCheckoutEnvironmentName(key);
}

const name = z
  .string()
  .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'Use a standard environment variable name')
  .refine((value) => !isReservedStartupEnvironmentName(value), 'This name is managed by the application');
const value = z.string().refine((value) => !value.includes('\0'), 'Environment values cannot contain NUL');

function inputSchema(name: z.ZodString, value: z.ZodString) {
  return z
    .object({
      expectedRevision: z
        .string()
        .regex(/^[a-f0-9]{64}$/)
        .optional(),
      items: z.array(
        z.discriminatedUnion('secret', [
          z.object({ name, secret: z.literal(true), value: value.optional() }),
          z.object({ name, secret: z.literal(false), value }),
        ]),
      ),
    })
    .superRefine(({ items }, ctx) => {
      const keys = new Set<string>();
      for (const [index, item] of items.entries()) {
        const key = item.name.toUpperCase();
        if (keys.has(key))
          ctx.addIssue({
            code: 'custom',
            path: ['items', index, 'name'],
            message: 'Duplicate name',
          });
        keys.add(key);
      }
    });
}

export const startupEnvironmentInputSchema = inputSchema(name, value);
const transportHeaders = new Set([
  'host',
  'content-length',
  'transfer-encoding',
  'connection',
  'keep-alive',
  'upgrade',
  'trailer',
  'te',
  'proxy-authorization',
  'proxy-connection',
  'content-encoding',
]);
const headerName = z
  .string()
  .regex(/^[!#$%&'*+.^_`|~0-9a-zA-Z-]+$/)
  .refine((key) => !transportHeaders.has(key.toLowerCase()));
const headerValue = z.string().regex(/^[\t\x20-\x7e]*$/);
export const opencodeHeadersInputSchema = inputSchema(headerName, headerValue);
export type StartupEnvironmentInput = z.infer<typeof startupEnvironmentInputSchema>;

export const startupEnvironmentSchema = z.object({
  revision: z.string(),
  items: z.array(
    z.discriminatedUnion('secret', [
      z.object({ name: z.string(), secret: z.literal(true) }),
      z.object({ name: z.string(), secret: z.literal(false), value: z.string() }),
    ]),
  ),
});
export type StartupEnvironment = z.infer<typeof startupEnvironmentSchema>;
