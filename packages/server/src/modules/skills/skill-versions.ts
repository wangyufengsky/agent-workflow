import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { SKILL_FILE } from '@aw/builtin';
import { AppError, ErrorCode, type SkillFile, type SkillRef, type UserSkillDTO } from '@aw/shared';
import type { UnitOfWork } from '../../core/db/unit-of-work.ts';
import { invalidPackage } from './skill-error.ts';
import { parseSkillMarkdown } from './skill-markdown.ts';
import { checkFiles } from './skill-package.ts';
import type { createSkillsRepo } from './skills.repo.ts';

type Version = Pick<SkillRef, 'id' | 'version'>;

export function createSkillVersions(dataDir: string, repo: ReturnType<typeof createSkillsRepo>, unit: UnitOfWork) {
  const directory = ({ id, version }: Version) => join(dataDir, 'skills', id, String(version));

  function manifest({ id, version }: Version) {
    const entry = repo.version(id, version);
    if (!entry) throw new AppError(ErrorCode.SkillNotFound, 'Skill version not found', { id, version });
    return entry;
  }

  function file(ref: Version, path: string) {
    if (!manifest(ref).paths.includes(path)) throw invalidPackage('missing', path);
    return join(directory(ref), path);
  }

  function read(ref: Version) {
    const { paths, origin } = manifest(ref);
    const root = directory(ref);
    const source = readFileSync(join(root, SKILL_FILE), 'utf8');
    const files = paths
      .filter((path) => path !== SKILL_FILE)
      .map((path) => ({ path, data: readFileSync(join(root, path), 'base64') }));
    return {
      source,
      files,
      origin: origin ?? undefined,
      name: parseSkillMarkdown(source).name,
      versions: repo.versions(ref.id),
    };
  }

  function publish(skill: UserSkillDTO, resources: SkillFile[], save: () => void) {
    const files = [{ path: SKILL_FILE, data: Buffer.from(skill.source).toString('base64') }, ...resources];
    checkFiles(files);
    const target = directory(skill);
    mkdirSync(dirname(target), { recursive: true });
    const staging = mkdtempSync(join(dirname(target), '.draft-'));
    let cleanup = staging;
    try {
      for (const { path, data } of files) {
        const dest = join(staging, path);
        try {
          mkdirSync(dirname(dest), { recursive: true });
          writeFileSync(dest, data, { encoding: 'base64', flag: 'wx' });
        } catch (error) {
          throw invalidPackage('write', path, String(error instanceof Error && 'code' in error ? error.code : error));
        }
      }
      unit.transact(() => {
        save();
        repo.insertVersion(
          skill,
          files.map(({ path }) => path),
        );
        renameSync(staging, target);
        cleanup = target;
      });
    } catch (error) {
      rmSync(cleanup, { recursive: true });
      throw error;
    }
    return skill;
  }

  // 升级只物化还没有版本目录的单文件记录，不触碰其版本号和绑定。
  for (const skill of repo.legacy()) publish(skill, [], () => {});
  return {
    directory,
    files: (ref: Version) => manifest(ref).paths,
    file,
    read,
    publish,
    instructions: (ref: Version) => readFileSync(file(ref, SKILL_FILE), 'utf8'),
  };
}
