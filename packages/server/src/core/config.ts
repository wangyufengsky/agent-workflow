import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

const envSchema = z.object({
  AW_API_TOKEN: z.string().min(32),
  AW_DATA_DIR: z.string().min(1),
  AW_PORT: z.coerce.number().int().min(0).max(65535).default(0),
  AW_WEB_DIR: z.string().min(1).optional(),
  /** The bundled backend (out/main/server.js) is passed the packaged migrations folder by the Electron main process. */
  AW_MIGRATIONS_DIR: z.string().min(1).optional(),
  /** Likewise the packaged builtin prompts and the built opencode bridge plugin. */
  AW_DESIGN_SITE_COPY_FILE: z.string().min(1).optional(),
  AW_DESIGN_SITE_ASSETS_DIR: z.string().min(1).optional(),
  AW_PROMPTS_DIR: z.string().min(1).optional(),
  AW_OPENCODE_PLUGIN_FILE: z.string().min(1).optional(),
  AW_DESKTOP_EXECUTABLE: z.string().min(1).optional(),
  AW_DESKTOP_ENTRY: z.string().optional(),
  AW_SKILLS_DIR: z.string().min(1).optional(),
  /** The installer's ripgrep, packaged only (D213). */
  AW_RIPGREP_DIR: z.string().min(1).optional(),
  /** And the bundled worker that parses Word and Excel files (39 §5.1). */
  AW_OFFICE_WORKER_FILE: z.string().min(1).optional(),
  AW_APP_VERSION: z.string().default('0.0.0-dev'),
  AW_LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  NODE_ENV: z.enum(['development', 'production', 'test']).default('production'),
});

export type AppConfig = {
  apiToken: string;
  dataDir: string;
  port: number;
  /** Built renderer served by the backend; absent when the Vite dev server serves it. */
  webDir: string | undefined;
  migrationsDir: string;
  promptsDir: string;
  designSiteAssetsDir: string;
  designSiteCopyFile: string;
  /** `agent-workflow-bridge.js`, loaded by opencode as a plugin (12 §3). */
  opencodePluginFile: string;
  /** 桌面主进程给出本次安装的启动入口，后端自身是 utilityProcess。 */
  desktop?: { executable: string; args: string[] };
  /** The app's own skills, given to opencode as `skills.paths` (41, D206). */
  skillsDir: string;
  /** The bundled ripgrep, added to opencode's PATH (D213); absent when running from source. */
  ripgrepDir: string | undefined;
  /** The worker thread entry that parses Word and Excel attachments (39 §5.1). */
  officeWorkerFile: string;
  appVersion: string;
  logLevel: 'debug' | 'info' | 'warn' | 'error';
  nodeEnv: 'development' | 'production' | 'test';
};

/** Locations relative to this source file; valid when running from source (development, tests). */
const SOURCE_MIGRATIONS_DIR = fileURLToPath(new URL('../../migrations', import.meta.url));
const SOURCE_PROMPTS_DIR = fileURLToPath(new URL('../../../builtin/prompts', import.meta.url));
export const SOURCE_DESIGN_SITE_ASSETS_DIR = fileURLToPath(
  new URL('../../../../apps/web/src/features/designs/site-assets', import.meta.url),
);
export const SOURCE_DESIGN_SITE_COPY_FILE = fileURLToPath(
  new URL('../../../../apps/web/src/copy/design-site.json', import.meta.url),
);
const SOURCE_SKILLS_DIR = fileURLToPath(new URL('../../../builtin/skills', import.meta.url));
/** Node strips the types of the worker's TypeScript source itself. */
const SOURCE_OFFICE_WORKER_FILE = fileURLToPath(new URL('../modules/office/office.worker.ts', import.meta.url));
/** Built by `pnpm build:plugin`. */
const SOURCE_PLUGIN_FILE = fileURLToPath(
  new URL('../../../opencode-plugin/dist/agent-workflow-bridge.js', import.meta.url),
);

export function loadConfig(env: NodeJS.ProcessEnv): AppConfig {
  const e = envSchema.parse(env);
  return {
    apiToken: e.AW_API_TOKEN,
    dataDir: path.resolve(e.AW_DATA_DIR),
    port: e.AW_PORT,
    webDir: e.AW_WEB_DIR === undefined ? undefined : path.resolve(e.AW_WEB_DIR),
    migrationsDir: e.AW_MIGRATIONS_DIR === undefined ? SOURCE_MIGRATIONS_DIR : path.resolve(e.AW_MIGRATIONS_DIR),
    designSiteAssetsDir:
      e.AW_DESIGN_SITE_ASSETS_DIR === undefined
        ? SOURCE_DESIGN_SITE_ASSETS_DIR
        : path.resolve(e.AW_DESIGN_SITE_ASSETS_DIR),
    designSiteCopyFile:
      e.AW_DESIGN_SITE_COPY_FILE === undefined
        ? SOURCE_DESIGN_SITE_COPY_FILE
        : path.resolve(e.AW_DESIGN_SITE_COPY_FILE),
    promptsDir: e.AW_PROMPTS_DIR === undefined ? SOURCE_PROMPTS_DIR : path.resolve(e.AW_PROMPTS_DIR),
    ...(e.AW_DESKTOP_EXECUTABLE
      ? {
          desktop: {
            executable: e.AW_DESKTOP_EXECUTABLE,
            // 自定义用户目录的实例必须回到自己的设置、凭据和单实例锁。
            args: [
              ...(e.AW_DESKTOP_ENTRY ? [e.AW_DESKTOP_ENTRY] : []),
              `--user-data-dir=${path.resolve(e.AW_DATA_DIR)}`,
            ],
          },
        }
      : {}),
    opencodePluginFile:
      e.AW_OPENCODE_PLUGIN_FILE === undefined ? SOURCE_PLUGIN_FILE : path.resolve(e.AW_OPENCODE_PLUGIN_FILE),
    skillsDir: e.AW_SKILLS_DIR === undefined ? SOURCE_SKILLS_DIR : path.resolve(e.AW_SKILLS_DIR),
    ripgrepDir: e.AW_RIPGREP_DIR === undefined ? undefined : path.resolve(e.AW_RIPGREP_DIR),
    officeWorkerFile:
      e.AW_OFFICE_WORKER_FILE === undefined ? SOURCE_OFFICE_WORKER_FILE : path.resolve(e.AW_OFFICE_WORKER_FILE),
    appVersion: e.AW_APP_VERSION,
    logLevel: e.AW_LOG_LEVEL,
    nodeEnv: e.NODE_ENV,
  };
}
