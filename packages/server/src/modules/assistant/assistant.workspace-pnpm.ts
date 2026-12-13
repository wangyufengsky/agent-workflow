import { lstatSync, readlinkSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { parse, YAMLError } from 'yaml';
import { z } from 'zod';
import { matchesLauncher } from './assistant.workspace-package-files.launchers.ts';
import {
  contents,
  digest,
  jsonFile,
  type PackageFiles,
  packageLink,
  packageOwner,
  verifyPackage,
} from './assistant.workspace-package-files.ts';

const modules = z.object({
  packageManager: z.string().startsWith('pnpm@10.'),
  virtualStoreDir: z.string(),
  storeDir: z.string(),
});
const lock = z.object({
  packages: z.record(
    z.string(),
    z.object({
      version: z.string().optional(),
      hasBin: z.boolean().optional(),
      resolution: z.object({ integrity: z.string().optional() }),
    }),
  ),
});
const state = z.object({
  lastValidatedTimestamp: z.number(),
  projects: z.object({}),
  settings: z.object({ nodeLinker: z.literal('isolated') }),
});
const index = z.object({
  name: z.string(),
  version: z.string(),
  files: z.record(z.string(), z.object({ integrity: z.string() })),
});

async function yamlFile<T>(file: string, schema: z.ZodType<T>) {
  const data = await contents(file);
  if (!data) return;
  try {
    const parsed = schema.safeParse(parse(data.toString(), { logLevel: 'silent' }));
    if (parsed.success) return { value: parsed.data, hash: digest(data) };
  } catch (error) {
    if (error instanceof YAMLError || error instanceof RangeError) return;
    throw error;
  }
}

// pnpm v10 索引用归档完整性摘要的前 32 字节定位，作用域名中的斜线会转换成加号。
// 不能信任工作区内自行放置的索引，也不根据包内的 package.json 推测安装来源。
async function indexes({ cwd, hashes }: PackageFiles, prefix: string) {
  const root = `${prefix}node_modules/`;
  const layoutFile = await yamlFile(join(cwd, root, '.modules.yaml'), modules);
  if (!layoutFile) return;
  const layout = layoutFile.value;
  if (
    // pnpm 在 Windows 上写绝对路径，在其余系统写相对路径。
    resolve(cwd, root, layout.virtualStoreDir) !== join(cwd, root, '.pnpm') ||
    !isAbsolute(layout.storeDir) ||
    /^[/\\]{2}/u.test(layout.storeDir) ||
    basename(layout.storeDir) !== 'v10'
  )
    return;
  const store = physicalPath(layout.storeDir);
  if (!store) return;
  const outside = relative(cwd, store);
  if (!isAbsolute(outside) && !outside.startsWith(`..${sep}`)) return;
  const pinned = (await yamlFile(join(cwd, prefix, 'pnpm-lock.yaml'), lock))?.value;
  if (!pinned) return;
  hashes.set(`${root}.modules.yaml`, layoutFile.hash);
  const hidden = await yamlFile(join(cwd, root, '.pnpm/lock.yaml'), lock);
  if (
    hidden &&
    Object.entries(hidden.value.packages).every(
      ([key, pkg]) =>
        Object.hasOwn(pinned.packages, key) && pinned.packages[key]?.resolution.integrity === pkg.resolution.integrity,
    )
  )
    hashes.set(`${root}.pnpm/lock.yaml`, hidden.hash);
  const workspace = await yamlFile(join(cwd, root, '.pnpm-workspace-state-v1.json'), state);
  if (workspace) hashes.set(`${root}.pnpm-workspace-state-v1.json`, workspace.hash);
  const entries = new Map<string, { name: string; version: string; path: string; hasBin: boolean }>();
  for (const [key, pkg] of Object.entries(pinned.packages)) {
    const integrity = pkg.resolution.integrity;
    if (!integrity?.startsWith('sha512-')) continue;
    const sha = Buffer.from(integrity.slice('sha512-'.length), 'base64');
    if (sha.length !== 64) continue;
    const token = sha.subarray(0, 32).toString('hex');
    const at = key.lastIndexOf('@');
    const name = key.slice(0, at);
    const ref = key.slice(at + 1);
    const id = key.replaceAll(/[/:]/gu, '+');
    if (/[\\\0]/u.test(id)) continue;
    const suffix = ref.startsWith('file:') ? ref.replaceAll(/[/:]/gu, '+') : id;
    entries.set(id, {
      name,
      version: pkg.version ?? ref,
      hasBin: !!pkg.hasBin,
      path: join(store, 'index', token.slice(0, 2), `${token.slice(2)}-${suffix}.json`),
    });
  }
  return entries;
}

function physicalPath(file: string) {
  try {
    return realpathSync.native(file);
  } catch (error) {
    if (
      error instanceof Error &&
      'code' in error &&
      ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ELOOP'].includes(String(error.code))
    )
      return;
    throw error;
  }
}

const manifest = z.object({ bin: z.union([z.string(), z.record(z.string(), z.string())]) });

// pnpm 还会在工作区和包内生成启动器。校对实际相对入口及其所属包声明，不执行脚本或读链接目标。
async function verifyLaunchers(proof: PackageFiles, launchers: string[], commands: Set<string>) {
  for (const path of launchers) {
    if (proof.hashes.has(path)) continue;
    const file = join(proof.cwd, path);
    const data = await contents(file);
    const script = data?.toString();
    const target = script?.match(/(?:\$basedir\/|%~dp0\\)(\.\.[^"\r\n]+)/u)?.[1]?.replaceAll('\\', '/');
    if (data && target && script) {
      const candidate = resolve(dirname(file), target);
      const entry = candidate.startsWith(proof.cwd + sep) && physicalPath(candidate);
      const name = basename(path);
      const command = name.replace(/\.(?:cmd|ps1)$/iu, '');
      if (
        entry &&
        commands.has(`${command}:${entry}`) &&
        relative(dirname(file), candidate).split(sep).join('/') === target &&
        matchesLauncher(script, target, name.slice(command.length).toLowerCase(), entry)
      ) {
        proof.hashes.set(path, digest(data));
        proof.blocked.delete(path);
        continue;
      }
    }
    proof.blocked.set(path, path);
  }
}

export async function pnpmPackages(proof: PackageFiles, prefix: string, files: string[]) {
  const commands = new Set<string>();
  const store = `${prefix}node_modules/.pnpm/`;
  const pinned = await indexes(proof, prefix);
  const packages = new Map<string, string[]>();
  for (const file of files) {
    if (!file.startsWith(store)) continue;
    const owner = /^[^/]+\/node_modules\/(?:@[^/]+\/)?[^@./][^/]*\//u.exec(file.slice(store.length))?.[0];
    if (!owner) continue;
    let installed = packages.get(owner);
    if (!installed) {
      installed = [];
      packages.set(owner, installed);
    }
    installed.push(file);
  }
  for (const [owner, installed] of packages) {
    // peer 组合只改变虚拟目录名，不改变锁定包和文件内容。
    const virtual = owner.slice(0, owner.indexOf('/'));
    const name = owner.slice(virtual.length + '/node_modules/'.length, -1);
    const peers = virtual.indexOf('_', name.length + 1);
    const pkg = pinned?.get(virtual) ?? (peers > 0 ? pinned?.get(virtual.slice(0, peers)) : undefined);
    const source = pkg && pkg.name === name ? await jsonFile(pkg.path, index) : undefined;
    const hashes =
      source && source.name === pkg?.name && source.version === pkg.version
        ? new Map(Object.entries(source.files).map(([path, meta]) => [path, meta.integrity]))
        : undefined;
    const dir = store + owner;
    await verifyPackage(proof, dir, installed, hashes);
    if (!pkg?.hasBin || !proof.hashes.has(`${dir}package.json`)) continue;
    const bin = (await jsonFile(join(proof.cwd, dir, 'package.json'), manifest))?.bin;
    if (!bin) continue;
    for (const [key, target] of Object.entries(typeof bin === 'string' ? { [basename(name)]: bin } : bin)) {
      const path = dir + target.replace(/^\.\//u, '');
      if (proof.hashes.has(path)) commands.add(`${key}:${join(proof.cwd, path)}`);
    }
  }
  const launchers = files.filter((path) => /(?:^|\/)node_modules\/\.bin\/[^/]+$/u.test(path));
  await verifyLaunchers(proof, launchers, commands);
  // 虚拟库外允许包目录链接，不能把同名的普通目录当成包管理器生成的链接。
  for (const path of files) {
    if (proof.hashes.has(path) || proof.blocked.has(path)) continue;
    if (packageLink.test(path)) {
      const link = join(proof.cwd, path);
      if (lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink()) {
        proof.hashes.set(path, digest(readlinkSync(link, { encoding: 'buffer' })));
        continue;
      }
    }
    // 未登记的包和工具缓存都按目录提示，避免几千个文件淹没其他需要保留的内容。
    const folder = path.match(/^(?:[^/]+\/)*?node_modules\/\.(?!pnpm\/|bin\/)[^/]+\//u)?.[0];
    proof.blocked.set(path, packageOwner(path) ?? folder ?? path);
  }
}
