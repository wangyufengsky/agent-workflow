import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { runGit } from '../git/index.ts';
import { dependencyFiles } from './assistant.workspace-dependencies.ts';
import { contents, digest } from './assistant.workspace-package-files.ts';

const entries = ['index.js', 'index.cjs', 'index.mjs', 'index.d.ts'];
const binaries = /(?:^|\/)\.?bin\/[\w-]+(?:\.(?:cmd|ps1|bat))?$/u;
const packageLink = /(?:^|\/)node_modules\/(?:@[^/]+\/)?[^/]+$/u;
// 连字符和下划线只在文件名中分隔本地资料标识，避免误拦 local-pkg、token-types 等依赖目录。
const localData = /(?:^|\/)(?:secrets?|private|credentials?|local|backup|tokens?)(?:[./]|[-_][^/]*\.[^/]+$|$)/iu;

// TSDoc 在包入口旁生成元数据。按最近的 node_modules 定位包（含作用域和 pnpm 嵌套），
// 只用 Git 已列出的路径，不读链接目标，也不把同包里其它 JSON 当作产物。
function isPackageDocs(path: string, paths: ReadonlySet<string>) {
  if (!path.endsWith('/tsdoc-metadata.json')) return false;
  const owner = /^(?:[^/]+\/)*node_modules\/(?:@[^/]+\/)?[^@./][^/]*\//u.exec(path)?.[0];
  if (!owner || !paths.has(`${owner}package.json`)) return false;
  const dir = path.slice(0, path.lastIndexOf('/') + 1);
  return entries.some((entry) => paths.has(dir + entry));
}

// 只识别包管理器、编译器的常见产物。逐层保护隐藏文件、本地资料和 Git 折叠的嵌套仓库。
function outputDirectory(cwd: string, path: string, paths: ReadonlySet<string>, verified: boolean) {
  if (path.endsWith('/') || /(?:^|\/)\.env(?:\.|$)/iu.test(path)) return;
  const root = /^(?:[^/]+\/)*?node_modules\//u.exec(path)?.[0] ?? /^(?:[^/]+\/)*?(?:dist|target)\//u.exec(path)?.[0];
  if (!root || /(?:^|\/)\./u.test(root)) return;
  if (verified) return root;
  if (localData.test(path)) return;
  const file = path.slice(root.length);
  if (root.endsWith('node_modules/')) {
    if (/(?:^|\/)\.(?!pnpm\/|bin\/|package-lock\.json$|modules\.yaml$|pnpm-workspace-state-v1\.json$)/u.test(file))
      return;
    const owner = /^(?:[^/]+\/)*node_modules\/(?:@[^/]+\/)?[^@./][^/]*\//u.exec(path)?.[0];
    const entry = owner && path.slice(owner.length);
    // 没有 npm 锁的旧工作区仍识别模块入口、TSDoc 与可执行入口，不把同目录的任意脚本视作入口。
    if (isPackageDocs(path, paths)) return root;
    if (
      owner &&
      entry &&
      (entries.includes(entry) ||
        entry === 'package.json' ||
        (entry.endsWith('.node') &&
          paths.has(owner + 'package.json') &&
          entries.some((name) => paths.has(owner + name))))
    )
      return root;
    if (binaries.test(file) && (lstatSync(join(cwd, path), { throwIfNoEntry: false })?.mode ?? 0) & 0o111) return root;
    if (file === '.pnpm/lock.yaml' || file === '.modules.yaml' || file === '.pnpm-workspace-state-v1.json') return root;
    // pnpm 入口可能指向包目录或另一个项目。仅确认链接本身，不打开其指向的目录。
    if (packageLink.test(path) && lstatSync(join(cwd, path), { throwIfNoEntry: false })?.isSymbolicLink()) return root;
    return;
  }
  if (/(?:^|\/)\./u.test(file)) return;
  if (root.endsWith('target/')) {
    if (
      /\.(?:class|jar|war|ear|o|rlib|rmeta)$/iu.test(file) ||
      /^maven-(?:status\/.+\.lst|archiver\/pom\.properties)$/u.test(file)
    )
      return root;
  } else if (/\.(?:[cm]?js|css|map|html|wasm|woff2?|d\.ts)$/iu.test(file)) return root;
}

/** 逐文件列出忽略内容，不用 --directory 折叠未知文件，也不跟随目录链接。 */
export async function workspaceOutputs(cwd: string) {
  const { stdout } = await runGit(['ls-files', '--others', '--ignored', '--exclude-standard', '-z'], { cwd });
  const ignored = new Set<string>();
  const outputs = new Set<string>();
  const revision = createHash('sha256');
  const paths = new Set(stdout.split('\0'));
  const { hashes, blocked } = await dependencyFiles(cwd, paths);
  for (const path of paths) {
    if (!path) continue;
    const hash = hashes.get(path);
    const root = !blocked.has(path) && outputDirectory(cwd, path, paths, hash !== undefined);
    if (root) {
      outputs.add(root);
      revision.update(path).update('\0');
      if (hash) revision.update(hash);
      else if (root.endsWith('node_modules/')) {
        // 无锁入口和包管理器生成的索引也要防止预览后同路径的内容替换。
        const data = await contents(join(cwd, path), true);
        if (data) revision.update(digest(data));
      }
    } else ignored.add(blocked.get(path) ?? path);
  }
  return {
    ignored: [...ignored],
    outputs: [...outputs],
    ...(outputs.size > 0 && { outputsRevision: revision.digest('hex') }),
  };
}
