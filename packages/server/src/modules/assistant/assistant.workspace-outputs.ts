import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { runGit } from '../git/index.ts';

const packageMetadata =
  /(?:^|\/)(?:package\.json|tsconfig\.json|\.package-lock\.json|\.modules\.yaml|\.pnpm-workspace-state-v1\.json|LICENSE(?:\.txt)?|(?:README|CHANGELOG)\.(?:md|markdown))$/iu;
const dependency = /\.(?:[cm]?[jt]sx?|css|map|node|wasm|woff2?|dll|dylib|so|exe)$/iu;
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
  return ['index.js', 'index.cjs', 'index.mjs', 'index.d.ts'].some((entry) => paths.has(dir + entry));
}

// 只识别包管理器、编译器的常见产物。逐层保护隐藏文件、本地资料和 Git 折叠的嵌套仓库。
function outputDirectory(cwd: string, path: string, paths: ReadonlySet<string>) {
  if (path.endsWith('/') || localData.test(path)) return;
  const root = /^(?:[^/]+\/)*?(?:node_modules|dist|target)\//u.exec(path)?.[0];
  if (!root || /(?:^|\/)\./u.test(root)) return;
  const file = path.slice(root.length);
  if (root.endsWith('node_modules/')) {
    if (/(?:^|\/)\.(?!pnpm\/|bin\/|package-lock\.json$|modules\.yaml$|pnpm-workspace-state-v1\.json$)/u.test(file))
      return;
    if (
      packageMetadata.test(file) ||
      dependency.test(file) ||
      binaries.test(file) ||
      file === '.pnpm/lock.yaml' ||
      isPackageDocs(path, paths)
    )
      return root;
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
  const ignored: string[] = [];
  const outputs = new Set<string>();
  const revision = createHash('sha256');
  const paths = new Set(stdout.split('\0'));
  for (const path of paths) {
    if (!path) continue;
    const root = outputDirectory(cwd, path, paths);
    if (root) {
      outputs.add(root);
      revision.update(path).update('\0');
    } else ignored.push(path);
  }
  return { ignored, outputs: [...outputs], ...(outputs.size > 0 && { outputsRevision: revision.digest('hex') }) };
}
