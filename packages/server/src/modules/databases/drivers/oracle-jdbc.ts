import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AppError, ErrorCode, OracleProblem, type Settings } from '@aw/shared';
import { SaxesParser } from 'saxes';
import artifacts from '../../../../jdbc/oracle-artifacts.json' with { type: 'json' };
import { host } from '../../../core/platform.ts';

export type OracleSettings = Pick<Settings, 'databases.oracleJdbcJar' | 'databases.oracleMavenRepository'>;
const sourceDir = fileURLToPath(new URL('../../../../jdbc/build/', import.meta.url));

function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR');
}

function unavailable(reason: OracleProblem, message: string, path?: string): AppError {
  return new AppError(ErrorCode.DbOracleDriverUnavailable, message, { reason, path });
}

async function mavenRepository(env: NodeJS.ProcessEnv) {
  const home = host.homeDir(env) || homedir();
  const m2 = join(home, '.m2');
  const file = join(m2, 'settings.xml');
  const settings = await readFile(file, 'utf8').catch((error: unknown) => {
    if (isMissing(error)) return '';
    throw unavailable(OracleProblem.Settings, 'Could not read the user Maven settings', file);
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
    throw unavailable(OracleProblem.Settings, 'Invalid user Maven settings', file);
  }
  const label = value.trim().replace(/\$\{user\.home\}/g, () => home) || defaultRoot;
  const repository = label.replace(
    /\$\{env\.([^}]+)\}/g,
    (reference: string, name: string) => host.envValue(env, name) ?? reference,
  );
  if (!isAbsolute(repository) || repository.includes('${'))
    throw unavailable(OracleProblem.Settings, 'Invalid Maven local repository path', file);
  return { root: repository, label };
}

async function driverLocation(settings: OracleSettings, env: NodeJS.ProcessEnv) {
  const jar = settings['databases.oracleJdbcJar'];
  if (jar !== null) return { file: jar, label: jar };
  const repo = settings['databases.oracleMavenRepository'];
  const { root, label } = repo === null ? await mavenRepository(env) : { root: repo, label: repo };
  return { file: join(root, artifacts.driver.path), label: join(label, artifacts.driver.path) };
}

async function verifyJar(file: string, artifact: typeof artifacts.driver, label = file): Promise<void> {
  if (!isAbsolute(file) || file.includes(delimiter) || !file.toLowerCase().endsWith('.jar')) {
    throw unavailable(OracleProblem.Path, 'Invalid Oracle JDBC path', label);
  }
  const failure = (error: unknown): never => {
    if (isMissing(error)) throw unavailable(OracleProblem.Missing, 'Oracle JDBC file not found', label);
    throw unavailable(OracleProblem.Read, 'Could not read Oracle JDBC file', label);
  };
  const info = await stat(file).catch(failure);
  if (
    !info.isFile() ||
    info.size !== artifact.size ||
    createHash('sha256')
      .update(await readFile(file).catch(failure))
      .digest('hex') !== artifact.sha256
  ) {
    throw unavailable(OracleProblem.Mismatch, 'Oracle JDBC file does not match the required artifact', label);
  }
}

export async function resolveOracleJdbc(settings: OracleSettings, env: NodeJS.ProcessEnv) {
  const location = await driverLocation(settings, env);
  await verifyJar(location.file, artifacts.driver, location.label);
  const dir = env.AW_ORACLE_BRIDGE_DIR ?? sourceDir;
  const bridge = join(dir, 'OracleBridge.class');
  const info = await stat(bridge).catch(() => {
    throw unavailable(OracleProblem.Bridge, 'Oracle bridge class is missing', bridge);
  });
  if (!info.isFile()) throw unavailable(OracleProblem.Bridge, 'Invalid Oracle bridge class', bridge);
  const javaHome = host.envValue(env, 'JAVA_HOME');
  const java = host.findExecutable('java', [...(javaHome ? [join(javaHome, 'bin')] : []), ...host.pathDirs(env)]);
  if (!java) throw unavailable(OracleProblem.Java, 'Java is required for Oracle JDBC');
  return { java, location, classpath: [dir, location.file].join(delimiter) };
}
