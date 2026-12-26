import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, delimiter, isAbsolute, join } from 'node:path';
import { AppError, type ErrorCode, JdbcDriverProblem } from '@aw/shared';
import { SaxesParser } from 'saxes';
import { host } from '../../../core/platform.ts';

export type JdbcArtifact = { path: string; size: number; sha256: string };
export type JdbcArtifacts = { driver: JdbcArtifact; dependencies: readonly JdbcArtifact[] };

export type JdbcResolveOptions = {
  /** Human-readable database name used in developer error messages (e.g. `ClickHouse`, `Oracle`). */
  name: string;
  errorCode: ErrorCode;
  artifacts: JdbcArtifacts;
  bridgeClass: string;
  bridgeDirEnv: string;
  defaultBridgeDir: string;
  jarPath: string | null;
  mavenRepository: string | null;
  env: NodeJS.ProcessEnv;
};

function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR');
}

function makeUnavailable(errorCode: ErrorCode) {
  return (reason: JdbcDriverProblem, message: string, path?: string): AppError =>
    new AppError(errorCode, message, { reason, path });
}

async function mavenRepository(
  env: NodeJS.ProcessEnv,
  unavailable: (reason: JdbcDriverProblem, message: string, path?: string) => AppError,
) {
  const home = host.homeDir(env) || homedir();
  const m2 = join(home, '.m2');
  const file = join(m2, 'settings.xml');
  const settings = await readFile(file, 'utf8').catch((error: unknown) => {
    if (isMissing(error)) return '';
    throw unavailable(JdbcDriverProblem.Settings, 'Could not read the user Maven settings', file);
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
    throw unavailable(JdbcDriverProblem.Settings, 'Invalid user Maven settings', file);
  }
  // MCP 和错误日志里只展示变量名，禁止把启动环境中的密钥展开到诊断路径。
  const label = value.trim().replace(/\$\{user\.home\}/g, () => home) || defaultRoot;
  const repository = label.replace(
    /\$\{env\.([^}]+)\}/g,
    (reference: string, name: string) => host.envValue(env, name) ?? reference,
  );
  if (!isAbsolute(repository) || repository.includes('${'))
    throw unavailable(JdbcDriverProblem.Settings, 'Invalid Maven local repository path', file);
  return { root: repository, label };
}

async function driverLocation(
  options: JdbcResolveOptions,
  unavailable: (reason: JdbcDriverProblem, message: string, path?: string) => AppError,
) {
  if (options.jarPath !== null) return { file: options.jarPath, label: options.jarPath };
  const { root, label } =
    options.mavenRepository === null
      ? await mavenRepository(options.env, unavailable)
      : { root: options.mavenRepository, label: options.mavenRepository };
  return { file: join(root, options.artifacts.driver.path), label: join(label, options.artifacts.driver.path) };
}

async function verifyJar(
  name: string,
  file: string,
  artifact: JdbcArtifact,
  unavailable: (reason: JdbcDriverProblem, message: string, path?: string) => AppError,
  label = file,
): Promise<void> {
  if (!isAbsolute(file) || file.includes(delimiter) || !file.toLowerCase().endsWith('.jar')) {
    throw unavailable(JdbcDriverProblem.Path, `Invalid ${name} JDBC path`, label);
  }
  const failure = (error: unknown): never => {
    if (isMissing(error)) throw unavailable(JdbcDriverProblem.Missing, `${name} JDBC file not found`, label);
    throw unavailable(JdbcDriverProblem.Read, `Could not read ${name} JDBC file`, label);
  };
  const info = await stat(file).catch(failure);
  if (
    !info.isFile() ||
    info.size !== artifact.size ||
    createHash('sha256')
      .update(await readFile(file).catch(failure))
      .digest('hex') !== artifact.sha256
  ) {
    throw unavailable(JdbcDriverProblem.Mismatch, `${name} JDBC file does not match the required artifact`, label);
  }
}

export async function resolveJdbcDriver(options: JdbcResolveOptions) {
  const unavailable = makeUnavailable(options.errorCode);
  const location = await driverLocation(options, unavailable);
  await verifyJar(options.name, location.file, options.artifacts.driver, unavailable, location.label);
  const dir = options.env[options.bridgeDirEnv] ?? options.defaultBridgeDir;
  const bridge = join(dir, options.bridgeClass);
  const info = await stat(bridge).catch(() => {
    throw unavailable(JdbcDriverProblem.Bridge, `${options.name} bridge class is missing`, bridge);
  });
  if (!info.isFile()) throw unavailable(JdbcDriverProblem.Bridge, `Invalid ${options.name} bridge class`, bridge);
  const jars = await Promise.all(
    options.artifacts.dependencies.map(async (artifact) => {
      const file = join(dir, basename(artifact.path));
      try {
        await verifyJar(options.name, file, artifact, unavailable);
      } catch (error) {
        if (!(error instanceof AppError)) throw error;
        throw unavailable(JdbcDriverProblem.Bridge, error.message, file);
      }
      return file;
    }),
  );
  const javaHome = host.envValue(options.env, 'JAVA_HOME');
  const java = host.findExecutable('java', [
    ...(javaHome ? [join(javaHome, 'bin')] : []),
    ...host.pathDirs(options.env),
  ]);
  if (!java) throw unavailable(JdbcDriverProblem.Java, `Java is required for ${options.name} JDBC`);
  return { java, location, classpath: [dir, location.file, ...jars].join(delimiter) };
}
