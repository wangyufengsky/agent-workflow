import { defineConfig } from 'vitest/config';

// Test layers from docs/07-testing-standards.md §2.
const SOURCES = '{apps,packages}/**';
const IGNORE = ['**/node_modules/**', '**/out/**', '**/dist/**'];
// Each test file's temporary directories are removed after it, and the run's after the run (07 §7).
const TEMP_ROOT = 'packages/server/test/setup/temp-root.ts';
const TEMP_DIR = 'packages/server/test/setup/temp-dir.ts';

const opencode = {
  globalSetup: [TEMP_ROOT],
  exclude: IGNORE,
  testTimeout: 120_000,
  // 每个文件都会启动真实服务，依次运行可避免数据库占用。
  hookTimeout: 60_000,
  fileParallelism: false,
  setupFiles: [TEMP_DIR],
};

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'unit',
          globalSetup: [TEMP_ROOT],
          include: [`${SOURCES}/*.test.{ts,tsx}`],
          exclude: [...IGNORE, '**/*.int.test.ts', '**/*.oc.test.ts'],
          setupFiles: [TEMP_DIR],
        },
      },
      {
        test: {
          name: 'int',
          globalSetup: [TEMP_ROOT],
          include: [`${SOURCES}/*.int.test.ts`],
          exclude:
            process.env.AW_TEST_WITHOUT_DB_CONTAINERS === '1'
              ? [...IGNORE, '**/databases.*int.test.ts', '**/ssh/*.ssh.int.test.ts']
              : IGNORE,
          // Node 24 在 Office 源码 worker 退出时可能重复释放 WASM 包装器，导致整个测试进程崩溃。
          // https://github.com/nodejs/node/issues/66366；Node 24 纳入 #66376 的 V8 修复后移除。
          execArgv: process.versions.node.startsWith('24.') ? ['--no-wasm-code-gc'] : [],
          // Real git and processes: a git-heavy test takes 1–2 s here, several times that on a busy CI runner and on
          // Windows, where process creation is slow (17 §4.1).
          testTimeout: 30_000,
          setupFiles: [TEMP_DIR, 'packages/server/test/setup/git-config.ts'],
        },
      },
      {
        test: {
          ...opencode,
          name: 'oc',
          include: [`${SOURCES}/*.oc.test.ts`],
        },
      },
      {
        test: {
          ...opencode,
          name: 'oc-reuse',
          // 仅复跑使用本地脚本模型的用例。新加入常规 oc 的在线测试不会自动进入此处。
          include: [
            'packages/server/src/modules/opencode/opencode.{compaction,compaction-recovery,continuity,delegation,execution-inventory,permissions,skills,external}.oc.test.ts',
            'packages/server/src/modules/assistant/assistant.{delegated-skills,inventory,review-guide,role-permissions,host-tools,host-skills,host-commands}.oc.test.ts',
            'packages/server/src/modules/browser/browser.screenshot.oc.test.ts',
            'packages/server/src/modules/mcp-servers/mcp-servers.external.oc.test.ts',
          ],
          env: { AW_TEST_OPENCODE_REUSE: '1' },
        },
      },
      {
        // Suites one after another: each hosts its own opencode, and the free model is shared.
        test: {
          name: 'live',
          globalSetup: [TEMP_ROOT],
          include: ['live/**/*.live.test.ts'],
          testTimeout: 1_800_000,
          fileParallelism: false,
          setupFiles: [TEMP_DIR],
        },
      },
    ],
  },
});
