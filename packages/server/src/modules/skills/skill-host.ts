import { accessSync, constants, lstatSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { SKILL_FILE, SkillName } from '@aw/builtin';
import { AppError, ErrorCode, type HostSkillDTO, hostSkillId, type SkillPackage, type SkillSnapshot } from '@aw/shared';
import { stringify } from 'yaml';
import { insideDir } from '../../core/output-path.ts';
import type { OpencodeClient } from '../opencode/index.ts';
import { invalidPackage } from './skill-error.ts';
import { checkPath, checkSize, skillPackages } from './skill-package.ts';
import { packagePaths, readDirectory } from './skill-sources.ts';

type Definition = Awaited<ReturnType<OpencodeClient['nativeSkills']>>[number];
// 路径只保存在本次发送的内存里。历史引用不能把目录传回给服务器。
export type HostSnapshot = SkillSnapshot & { hostRoot?: string };
const builtin = new Set<string>(Object.values(SkillName));

function packageRoot(location: string) {
  if (!isAbsolute(location) || basename(location) !== SKILL_FILE) return;
  try {
    if (!lstatSync(location).isFile()) return;
    const root = realpathSync(dirname(location));
    accessSync(root, constants.R_OK);
    return root;
  } catch {
    // 服务可能只保有正文，或来源目录已卸载。仍可直接选用正文。
    return;
  }
}

export function hostCatalog(items: Definition[], env: NodeJS.ProcessEnv, project?: string) {
  const home = env.HOME ?? env.USERPROFILE ?? homedir();
  const userRoots = [
    join(env.XDG_CONFIG_HOME ?? join(home, '.config'), 'opencode'),
    ...['.opencode', '.agents', '.claude'].map((source) => join(home, source)),
  ];
  const effective = new Map(items.filter((s) => s.name && !builtin.has(s.name)).map((s) => [s.name, s]));
  function find(name: string) {
    const item = effective.get(name);
    if (!item) throw new AppError(ErrorCode.SkillNotFound, 'Choose the OpenCode skill again', { name });
    return item;
  }
  return {
    list(): HostSkillDTO[] {
      return Array.from(effective.values(), ({ name, description, location }) => ({
        name,
        description: description ?? '',
        source:
          isAbsolute(location) && project && insideDir(project, location)
            ? 'project'
            : isAbsolute(location) && userRoots.some((root) => insideDir(root, location))
              ? 'user'
              : 'opencode',
        resources: !!packageRoot(location),
      }));
    },
    select(names: string[]): HostSnapshot[] {
      return names.map((name) => {
        const { location, content, description } = find(name);
        const hostRoot = packageRoot(location);
        return {
          id: hostSkillId(name),
          name,
          version: 0,
          body: content,
          description: description ?? '',
          ...(hostRoot && { hostRoot }),
        };
      });
    },
    preview(name: string): SkillPackage {
      const { location, content, description } = find(name);
      const root = packageRoot(location);
      const origin = 'OpenCode · ' + name;
      if (!root) {
        const source = '---\n' + stringify({ name, description: description || name }) + '---\n\n' + content;
        return { name, source, files: [], origin };
      }
      const pkg = skillPackages(
        readHost(root, () => readDirectory(root)),
        origin,
      ).find((s) => s.origin === origin);
      if (!pkg) throw invalidPackage('missing', SKILL_FILE);
      return pkg;
    },
  };
}

// 选用时已固定来源目录的真实路径。目录被移走或换成另一处的链接时，只报告读取失败。
function readHost<T>(root: string, read: () => T): T {
  try {
    if (realpathSync(root) !== root) throw invalidPackage('link', SKILL_FILE);
    return read();
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw invalidPackage('read', SKILL_FILE);
  }
}

export function hostPaths(root: string) {
  return readHost(root, () => packagePaths(root));
}

// 读取单个文件只核对它所在的路径，不遍历其余目录。
export function hostFile(root: string, path: string) {
  checkPath(path);
  return readHost(root, () => {
    let file = root;
    const target = join(root, path);
    for (const part of path.split('/')) {
      file = join(file, part);
      const stat = lstatSync(file, { throwIfNoEntry: false });
      if (!stat) throw invalidPackage('missing', path);
      if (stat.isSymbolicLink()) throw invalidPackage('link', path);
      if (file === target) {
        if (!stat.isFile()) throw invalidPackage('path', path);
        checkSize(stat.size, 1, path);
      }
    }
    return file;
  });
}
