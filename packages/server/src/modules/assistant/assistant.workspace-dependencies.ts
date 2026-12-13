import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { lstat, readlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, posix, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { Platform } from '@aw/shared';
import { Parser } from 'tar';
import { z } from 'zod';
import { host } from '../../core/platform.ts';
import { runGit } from '../git/index.ts';
import { matchesLauncher } from './assistant.workspace-package-files.launchers.ts';
import {
  contents,
  digest,
  jsonFile,
  type PackageFiles,
  packageOwner,
  verifyPackage,
} from './assistant.workspace-package-files.ts';
import { pnpmPackages } from './assistant.workspace-pnpm.ts';

const dependency = z.looseObject({
  resolved: z.string().optional(),
  integrity: z.string().optional(),
  bin: z.record(z.string(), z.string()).optional(),
});
const lock = z.looseObject({
  packages: z.record(z.string(), dependency),
  lockfileVersion: z.union([z.literal(2), z.literal(3)]),
});
type Dependency = z.output<typeof dependency>;
type Lock = z.output<typeof lock>;
// 只读取内容寻址的本机 npm 缓存。不执行包管理器、安装脚本或网络请求。
function cachedArchive(integrity: string) {
  const hash = Buffer.from(integrity.slice('sha512-'.length), 'base64').toString('hex');
  if (hash.length !== 128) return;
  const fallback = process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'npm-cache') : join(homedir(), '.npm');
  const cache = process.env.npm_config_cache ?? process.env.NPM_CONFIG_CACHE ?? fallback;
  return join(cache, '_cacache', 'content-v2', 'sha512', hash.slice(0, 2), hash.slice(2, 4), hash.slice(4));
}

async function fingerprintArchive(file: string, integrity: string) {
  const data = await contents(file);
  if (!data || digest(data) !== integrity) return;
  const hashes = new Map<string, string>();
  // 仅读归档中的普通文件。归档路径仅作映射键，不解包到磁盘。
  const parser = new Parser({
    strict: true,
    onReadEntry(entry) {
      if (entry.type === 'File' && entry.path.startsWith('package/')) {
        const hash = createHash('sha512');
        entry.on('data', (chunk) => hash.update(chunk));
        entry.on('end', () => hashes.set(entry.path.slice('package/'.length), `sha512-${hash.digest('base64')}`));
      }
      entry.resume();
    },
  });
  const done = once(parser, 'end');
  parser.end(data);
  try {
    await done;
  } catch (error) {
    // tar 的格式或解压错误不能使其他工作区的列表不可用。损坏的包整体保留。
    if (error instanceof Error && 'code' in error) return;
    throw error;
  }
  return hashes.has('package.json') ? hashes : undefined;
}

async function packageFiles(cwd: string, root: string, pkg: Dependency, tracked: ReadonlySet<string>, files: string[]) {
  const local = pkg.resolved?.startsWith('file:') ? posix.join(root, pkg.resolved.slice(5)) : undefined;
  if (pkg.integrity?.startsWith('sha512-')) {
    const file = local && tracked.has(local) ? join(cwd, local) : cachedArchive(pkg.integrity);
    if (file) return fingerprintArchive(file, pkg.integrity);
  }
  if (!local || pkg.integrity || !tracked.has(posix.join(local, 'package.json'))) return;
  // npm ci --install-links 将 file: 目录复制进安装树。仅以 Git 跟踪的同一相对路径为准。
  const hashes = new Map<string, string>();
  for (const name of files) {
    const source = posix.join(local, name);
    if (!tracked.has(source)) continue;
    const data = await contents(join(cwd, source));
    if (data) hashes.set(name, digest(data));
  }
  return hashes;
}

function isInstallIndex(index: Lock, source: Lock) {
  // 隐藏索引只应包含锁中实际安装的条目。根包、平台不适用的可选依赖不一定写入。
  const { packages, lockfileVersion, ...meta } = index;
  return (
    lockfileVersion === 3 &&
    Object.entries(meta).every(([key, value]) => isDeepStrictEqual(value, source[key])) &&
    Object.entries(packages).every(([key, pkg]) => isDeepStrictEqual(pkg, source.packages[key]))
  );
}

// 无锁工作区不能依靠 Windows 不提供的 POSIX 执行位。只补认由包声明、
// 与 .bin 里的同名副本内容完全一致，且系统认为可执行的命令。
async function copiedCommands(
  cwd: string,
  prefix: string,
  files: string[],
  paths: ReadonlySet<string>,
  copies: Set<string>,
) {
  for (const file of files) {
    const owner = packageOwner(file);
    if (!owner || !file.startsWith(`${owner}bin/`)) continue;
    const name = posix.basename(file);
    const copy = `${prefix}node_modules/.bin/${name}`;
    if (!paths.has(copy) || !paths.has(`${owner}package.json`)) continue;
    const pkg = await jsonFile(join(cwd, owner, 'package.json'), dependency);
    if (pkg?.bin?.[name] !== file.slice(owner.length)) continue;
    const source = join(cwd, file);
    const target = join(cwd, copy);
    const data = await contents(source);
    const installed = await contents(target);
    if (data && installed && data.equals(installed) && host.isExecutableFile(source) && host.isExecutableFile(target)) {
      copies.add(file);
      copies.add(copy);
    }
  }
}

/** 不以 node_modules 自己的清单作信任依据。已锁定的安装树全部逐项核对，不能再按后缀回退。 */
export async function dependencyFiles(cwd: string, paths: ReadonlySet<string>) {
  const hashes = new Map<string, string>();
  const blocked = new Map<string, string>();
  const copies = new Set<string>();
  const proof: PackageFiles = { cwd, hashes, blocked };
  const installedFiles = [...paths].filter((path) => /(?:^|\/)node_modules\//u.test(path));
  if (!installedFiles.length) return { hashes, blocked, copies };
  const tracked = new Set((await runGit(['ls-files', '-z'], { cwd })).stdout.split('\0'));
  // pnpm 工作区的各子项目共用同一把锁，入口可以出现在虚拟库之外。
  const roots = [...tracked]
    .filter((path) => /(?:^|\/)pnpm-lock\.yaml$/u.test(path))
    .map((path) => path.slice(0, -'pnpm-lock.yaml'.length))
    .filter((root) => !tracked.has(`${root}package-lock.json`) || paths.has(`${root}node_modules/.modules.yaml`))
    .sort((a, b) => b.length - a.length);
  const groups = Map.groupBy(installedFiles, (path) => {
    const prefix = path.slice(0, `/${path}`.indexOf('/node_modules/'));
    if (tracked.has(`${prefix}package-lock.json`)) return prefix;
    return roots.find((root) => prefix.startsWith(root)) ?? prefix;
  });
  for (const [prefix, files] of groups) {
    if (roots.includes(prefix)) {
      await pnpmPackages(proof, prefix, files);
      continue;
    }
    const root = tracked.has(`${prefix}package-lock.json`) ? prefix : '';
    const lockPath = `${root}package-lock.json`;
    const marker = `${prefix}node_modules/.package-lock.json`;
    if (!tracked.has(lockPath) && !paths.has(marker)) {
      if (host.os === Platform.Win32) await copiedCommands(cwd, prefix, files, paths, copies);
      continue;
    }
    const source = tracked.has(lockPath) ? await jsonFile(join(cwd, lockPath), lock) : undefined;
    if (!source) {
      for (const path of files) blocked.set(path, `${prefix}node_modules/`);
      continue;
    }
    if (paths.has(marker)) {
      const index = await jsonFile(join(cwd, marker), lock);
      if (index && isInstallIndex(index, source)) hashes.set(marker, digest(Buffer.from(JSON.stringify(index))));
    }
    const packages = Map.groupBy(files, packageOwner);
    for (const [owner, installed] of packages) {
      if (!owner) continue;
      const pkg = source.packages[owner.slice(root.length, -1)];
      const expected =
        pkg &&
        (await packageFiles(
          cwd,
          root,
          pkg,
          tracked,
          installed.map((path) => path.slice(owner.length)),
        ));
      await verifyPackage(proof, owner, installed, expected);
      if (!expected) continue;
      for (const [name, target] of Object.entries(pkg.bin ?? {})) {
        const link = `${owner.slice(0, owner.lastIndexOf('node_modules/') + 'node_modules/'.length)}.bin/${name}`;
        const hash = hashes.get(owner + target);
        if (!hash || !paths.has(link)) continue;
        const file = join(cwd, link);
        if (
          (await lstat(file)).isSymbolicLink() &&
          resolve(dirname(file), await readlink(file)) === join(cwd, owner, target)
        ) {
          hashes.set(link, hash);
          continue;
        }
        const entry = posix.relative(posix.dirname(link), owner + target);
        for (const suffix of ['', '.cmd', '.CMD', '.ps1']) {
          const shim = link + suffix;
          if (!paths.has(shim)) continue;
          const data = await contents(join(cwd, shim));
          if (data && matchesLauncher(data.toString(), entry, suffix.toLowerCase())) hashes.set(shim, digest(data));
        }
      }
    }
    for (const path of files) if (!hashes.has(path) && !blocked.has(path)) blocked.set(path, path);
  }
  return { hashes, blocked, copies };
}
