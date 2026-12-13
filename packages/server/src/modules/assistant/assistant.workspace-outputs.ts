import { createHash } from 'node:crypto';
import { lstatSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';
import { Platform } from '@aw/shared';
import { host } from '../../core/platform.ts';
import { runGit } from '../git/index.ts';
import { dependencyFiles } from './assistant.workspace-dependencies.ts';
import { contents, digest, packageLink, packageOwner } from './assistant.workspace-package-files.ts';

const entries = ['index.js', 'index.cjs', 'index.mjs', 'index.d.ts'];
const binaries = /(?:^|\/)\.?bin\/[\w-]+(?:\.(?:cmd|ps1|bat))?$/u;
// 连字符和下划线只在文件名中分隔本地资料标识，避免误拦 local-pkg、token-types 等依赖目录。
const localData = /(?:^|\/)(?:secrets?|private|credentials?|local|backup|tokens?)(?:[./]|[-_][^/]*\.[^/]+$|$)/iu;

// TSDoc 在包入口旁生成元数据。按最近的 node_modules 定位包（含作用域和 pnpm 嵌套），
// 只用 Git 已列出的路径，不读链接目标，也不把同包里其它 JSON 当作产物。
function isPackageDocs(owner: string, path: string, paths: ReadonlySet<string>) {
  if (!path.endsWith('/tsdoc-metadata.json')) return false;
  if (!paths.has(`${owner}package.json`)) return false;
  const dir = path.slice(0, path.lastIndexOf('/') + 1);
  return entries.some((entry) => paths.has(dir + entry));
}

// 只识别包管理器、编译器的常见产物。逐层保护隐藏文件、本地资料和 Git 折叠的嵌套仓库。
function outputDirectory(
  cwd: string,
  path: string,
  paths: ReadonlySet<string>,
  verified: boolean,
  copies: ReadonlySet<string>,
) {
  if (path.endsWith('/') || /(?:^|\/)\.env(?:\.|$)/iu.test(path)) return;
  const root = /^(?:[^/]+\/)*?node_modules\//u.exec(path)?.[0] ?? /^(?:[^/]+\/)*?(?:dist|target)\//u.exec(path)?.[0];
  if (!root || /(?:^|\/)\./u.test(root)) return;
  if (verified) return root;
  if (localData.test(path)) return;
  const file = path.slice(root.length);
  if (root.endsWith('node_modules/')) {
    if (/(?:^|\/)\.(?!pnpm\/|bin\/|package-lock\.json$|modules\.yaml$|pnpm-workspace-state-v1\.json$)/u.test(file))
      return;
    const owner = packageOwner(path);
    const entry = owner && path.slice(owner.length);
    // 没有锁文件的旧工作区仍识别模块入口、TSDoc 与可执行入口，不把同目录的任意脚本视作入口。
    if (
      owner &&
      entry &&
      (isPackageDocs(owner, path, paths) ||
        entries.includes(entry) ||
        entry === 'package.json' ||
        (entry.endsWith('.node') &&
          paths.has(`${owner}package.json`) &&
          entries.some((name) => paths.has(owner + name))))
    )
      return root;
    if (
      binaries.test(file) &&
      (copies.has(path) || (lstatSync(join(cwd, path), { throwIfNoEntry: false })?.mode ?? 0) & 0o111)
    )
      return root;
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

// Git for Windows 会把目录联接展开为目标下的文件。依赖校验前先收回到链接本身，
// 从外向内检查，每个目录只查一次，遇到联接即止。
function listedPaths(cwd: string, files: string[]) {
  if (host.os !== Platform.Win32) return new Set(files);
  const links = new Map<string, boolean>();
  const paths = new Set<string>();
  for (const file of files) {
    let path = file;
    if (/(?:^|\/)node_modules\//u.test(file)) {
      for (let end = file.indexOf('/'); end >= 0; end = file.indexOf('/', end + 1)) {
        const dir = file.slice(0, end);
        if (!links.has(dir))
          links.set(dir, lstatSync(join(cwd, dir), { throwIfNoEntry: false })?.isSymbolicLink() === true);
        if (links.get(dir)) {
          path = dir;
          break;
        }
      }
    }
    paths.add(path);
  }
  return paths;
}

/** 逐文件列出忽略内容，不用 --directory 折叠未知文件，也不跟随目录链接。 */
export async function workspaceOutputs(cwd: string) {
  const { stdout } = await runGit(['ls-files', '--others', '--ignored', '--exclude-standard', '-z'], { cwd });
  const ignored = new Set<string>();
  const outputs = new Set<string>();
  const revision = createHash('sha256');
  const junctions = new Map<string, string>();
  const paths = listedPaths(cwd, stdout.split('\0'));
  const { hashes, blocked, copies } = await dependencyFiles(cwd, paths);
  for (const path of paths) {
    if (!path) continue;
    const hash = hashes.get(path);
    const root = !blocked.has(path) && outputDirectory(cwd, path, paths, hash !== undefined, copies);
    if (root) {
      outputs.add(root);
      revision.update(path).update('\0');
      // Git for Windows 递归清理时可能进入目录联接，或留下无法删除的工作树。
      // 仅记录本次确认可释放的依赖入口，预览版本同时覆盖链接指向。
      const file = join(cwd, path);
      if (
        host.os === Platform.Win32 &&
        packageLink.test(path) &&
        lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()
      ) {
        const target = readlinkSync(file);
        junctions.set(file, target);
        revision.update(target);
      } else if (hash) revision.update(hash);
      else if (root.endsWith('node_modules/')) {
        // 无锁入口和包管理器生成的索引也要防止预览后同路径的内容替换。
        const data = await contents(join(cwd, path), true);
        if (data) revision.update(digest(data));
      }
    } else ignored.add(blocked.get(path) ?? path);
  }
  return {
    junctions,
    preview: {
      ignored: [...ignored],
      outputs: [...outputs],
      ...(outputs.size > 0 && { outputsRevision: revision.digest('hex') }),
    },
  };
}
