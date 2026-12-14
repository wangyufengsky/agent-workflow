import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, delimiter, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AppError, ClickhouseProblem, ErrorCode, type Settings } from '@aw/shared';
import { SaxesParser } from 'saxes';
import artifacts from '../../../../jdbc/artifacts.json' with { type: 'json' };
import { host } from '../../../core/platform.ts';

export type ClickhouseSettings = Pick<Settings, 'databases.clickhouseJdbcJar' | 'databases.clickhouseMavenRepository'>;
const sourceDir = fileURLToPath(new URL('../../../../jdbc/build/', import.meta.url));

function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR');
}

function unavailable(reason: ClickhouseProblem, message: string, path?: string): AppError {
  return new AppError(ErrorCode.DbClickhouseDriverUnavailable, message, { reason, path });
}

async function mavenRepository(env: NodeJS.ProcessEnv) {
  const home = host.homeDir(env) || homedir();
  const m2 = join(home, '.m2');
  const file = join(m2, 'settings.xml');
  const settings = await readFile(file, 'utf8').catch((error: unknown) => {
    if (isMissing(error)) return '';
    throw unavailable(ClickhouseProblem.Settings, 'Could not read the user Maven settings', file);
  });
  const defaultRoot = join(m2, 'repository');
  if (settings === '') return { root: defaultRoot, label: defaultRoot };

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
    throw unavailable(ClickhouseProblem.Settings, 'Invalid user Maven settings', file);
  }
  // MCP 和错误日志里只展示变量名，禁止把启动环境中的密钥展开到诊断路径。
  const label = value.trim().replace(/\$\{user\.home\}/g, () => home) || defaultRoot;
  const repository = label.replace(
    /\$\{env\.([^}]+)\}/g,
    (reference: string, name: string) => host.envValue(env, name) ?? reference,
  );
  if (!isAbsolute(repository) || repository.includes('${'))
    throw unavailable(ClickhouseProblem.Settings, 'Invalid Maven local repository path', file);
  return { root: repository, label };
}

async function driverLocation(settings: ClickhouseSettings, env: NodeJS.ProcessEnv) {
  const jar = settings['databases.clickhouseJdbcJar'];
  if (jar !== null) return { file: jar, label: jar };
  const repo = settings['databases.clickhouseMavenRepository'];
  const { root, label } = repo === null ? await mavenRepository(env) : { root: repo, label: repo };
  return { file: join(root, artifacts.driver.path), label: join(label, artifacts.driver.path) };
}

async function verifyJar(file: string, artifact: typeof artifacts.driver, label = file): Promise<void> {
  if (!isAbsolute(file) || file.includes(delimiter) || !file.toLowerCase().endsWith('.jar')) {
    throw unavailable(ClickhouseProblem.Path, 'Invalid ClickHouse JDBC path', label);
  }
  const failure = (error: unknown): never => {
    if (isMissing(error)) throw unavailable(ClickhouseProblem.Missing, 'ClickHouse JDBC file not found', label);
    throw unavailable(ClickhouseProblem.Read, 'Could not read ClickHouse JDBC file', label);
  };
  const info = await stat(file).catch(failure);
  if (
    !info.isFile() ||
    info.size !== artifact.size ||
    createHash('sha256')
      .update(await readFile(file).catch(failure))
      .digest('hex') !== artifact.sha256
  ) {
    throw unavailable(ClickhouseProblem.Mismatch, 'ClickHouse JDBC file does not match the required artifact', label);
  }
}

export async function resolveClickhouseJdbc(settings: ClickhouseSettings, env: NodeJS.ProcessEnv) {
  const { driver, dependencies } = artifacts;
  const location = await driverLocation(settings, env);
  await verifyJar(location.file, driver, location.label);
  const dir = env.AW_CLICKHOUSE_BRIDGE_DIR ?? sourceDir;
  const bridge = join(dir, 'ClickHouseBridge.class');
  const info = await stat(bridge).catch(() => {
    throw unavailable(ClickhouseProblem.Bridge, 'ClickHouse bridge class is missing', bridge);
  });
  if (!info.isFile()) throw unavailable(ClickhouseProblem.Bridge, 'Invalid ClickHouse bridge class', bridge);
  const jars = await Promise.all(
    dependencies.map(async (artifact) => {
      const file = join(dir, basename(artifact.path));
      try {
        await verifyJar(file, artifact);
      } catch (error) {
        if (!(error instanceof AppError)) throw error;
        throw unavailable(ClickhouseProblem.Bridge, error.message, file);
      }
      return file;
    }),
  );
  const javaHome = host.envValue(env, 'JAVA_HOME');
  const java = host.findExecutable('java', [...(javaHome ? [join(javaHome, 'bin')] : []), ...host.pathDirs(env)]);
  if (!java) throw unavailable(ClickhouseProblem.Java, 'Java is required for ClickHouse JDBC');
  return { java, location, classpath: [dir, location.file, ...jars].join(delimiter) };
}
