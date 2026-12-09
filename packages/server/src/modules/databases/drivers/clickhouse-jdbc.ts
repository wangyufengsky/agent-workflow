import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join } from 'node:path';
import { AppError, ErrorCode } from '@aw/shared';
import { SaxesParser } from 'saxes';
import artifacts from '../../../../jdbc/artifacts.json' with { type: 'json' };
import { host } from '../../../core/platform.ts';

type Artifact = typeof artifacts.driver;

function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR');
}

function unavailable(message: string): AppError {
  return new AppError(ErrorCode.DbClickhouseDriverUnavailable, message);
}

async function mavenRepository(env: NodeJS.ProcessEnv): Promise<string> {
  const home = host.homeDir(env) || homedir();
  const m2 = join(home, '.m2');
  const settings = await readFile(join(m2, 'settings.xml'), 'utf8').catch((error: unknown) => {
    if (isMissing(error)) return '';
    throw unavailable('Could not read the user Maven settings');
  });
  if (settings === '') return join(m2, 'repository');

  let value = '';
  const path: string[] = [];
  const parser = new SaxesParser({ xmlns: true });
  parser.on('opentag', ({ local }) => path.push(local));
  parser.on('closetag', () => path.pop());
  const append = (text: string) => {
    if (path.length === 2 && path[0] === 'settings' && path[1] === 'localRepository') value += text;
  };
  parser.on('text', append);
  parser.on('cdata', append);
  try {
    parser.write(settings).close();
  } catch {
    throw unavailable('Invalid user Maven settings');
  }
  const repository = value
    .trim()
    .replace(/\$\{user\.home\}/g, () => home)
    .replace(/\$\{env\.([^}]+)\}/g, (reference: string, name: string) => host.envValue(env, name) ?? reference);
  if (repository === '') return join(m2, 'repository');
  if (!isAbsolute(repository) || repository.includes('${')) throw unavailable('Invalid Maven local repository path');
  return repository;
}

async function verifiedJar(file: string, artifact: Artifact): Promise<boolean> {
  if (!isAbsolute(file) || file.includes(delimiter) || !file.toLowerCase().endsWith('.jar')) return false;
  try {
    const info = await stat(file);
    if (!info.isFile() || info.size !== artifact.size) return false;
    const bytes = await readFile(file);
    return createHash('sha256').update(bytes).digest('hex') === artifact.sha256;
  } catch (error) {
    if (isMissing(error)) return false;
    throw unavailable('Could not read a local ClickHouse JDBC JAR');
  }
}

export async function clickhouseJdbcJars(
  configuredJar: string | null,
  env: NodeJS.ProcessEnv,
): Promise<[driver: string, ...dependencies: string[]]> {
  const { driver, dependencies } = artifacts;
  let repository: Promise<string> | undefined;
  const repo = () => (repository ??= mavenRepository(env));
  const driverPath = configuredJar ?? join(await repo(), driver.path);
  if (!(await verifiedJar(driverPath, driver))) {
    throw unavailable(
      configuredJar === null
        ? 'ClickHouse JDBC was not found in the user Maven repository'
        : 'The configured ClickHouse JDBC JAR is missing or invalid',
    );
  }
  const jars = await Promise.all(
    dependencies.map(async (artifact) => {
      const adjacent = join(dirname(driverPath), basename(artifact.path));
      if (configuredJar !== null && (await verifiedJar(adjacent, artifact))) return adjacent;
      const inRepository = join(await repo(), artifact.path);
      if (await verifiedJar(inRepository, artifact)) return inRepository;
      throw unavailable(`Missing or invalid ClickHouse JDBC dependency: ${basename(artifact.path)}`);
    }),
  );
  return [driverPath, ...jars];
}
