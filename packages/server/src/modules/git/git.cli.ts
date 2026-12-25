import { AppError, type CommitIdentity, ErrorCode, GIT_COMMIT_IDENTITY } from '@aw/shared';
import { execa } from 'execa';
import { host } from '../../core/platform.ts';
import { scopedStartupEnvironment } from '../../core/startup-environment.ts';

let processEnvironment: NodeJS.ProcessEnv | undefined;

/** Installed by the real backend entry point; embedding the app never changes this default. */
export function installGitProcessEnvironment(env: NodeJS.ProcessEnv): void {
  processEnvironment = env;
}

export function gitProcessEnvironment(): NodeJS.ProcessEnv {
  // 嵌入式宿主未安装应用环境时，也不能把调用者所在工作树的定位带入别的检出。
  // 调用方创建的临时索引及网络参数只在这一步之后显式加入。
  return scopedStartupEnvironment(processEnvironment ?? process.env);
}

export type GitOptions = {
  cwd: string;
  /** Exit codes that are answers rather than failures (e.g. 1 from `symbolic-ref --quiet`). Default [0]. */
  okExitCodes?: readonly number[];
  /** Environment for locating git; defaults to the process environment. */
  env?: NodeJS.ProcessEnv;
  /** Keep stdout exactly as written (file contents and diffs end with their own newline). */
  verbatim?: boolean;
  /** 逐字节读取 blob，供调用方识别二进制内容。 */
  encoding?: 'latin1';
  /** Text records for `cat-file --batch-check` or unmodified patch bytes for `apply`. */
  input?: string | Buffer;
};

export type GitResult = { stdout: string; stderr: string; exitCode: number };

/**
 * The only way to run git (06 §2.3): argument array, `LC_ALL=C` so output is parseable (D37), the platform's
 * options (D71),
 * missing binary → GIT_NOT_INSTALLED, unexpected exit → GIT_COMMAND_FAILED with args, exit code and stderr.
 */
export async function runGit(args: readonly string[], options: GitOptions): Promise<GitResult> {
  const env = options.env ?? gitProcessEnvironment();
  // Located here rather than by spawning: on Windows execa runs an unresolvable command through cmd.exe, which
  // exits 1 instead of reporting ENOENT.
  const git = host.findExecutable('git', host.pathDirs(env));
  if (git === undefined) throw new AppError(ErrorCode.GitNotInstalled, 'git executable not found');
  const result = await execa(git, [...host.gitPlatformArgs, ...args], {
    cwd: options.cwd,
    env: { ...env, LC_ALL: 'C' },
    extendEnv: false,
    reject: false,
    stripFinalNewline: options.verbatim !== true,
    encoding: options.encoding ?? 'utf8',
    ...(options.input === undefined ? {} : { input: options.input }),
  });
  // No exit code means git was killed by a signal; report it as a failure like any unexpected exit.
  const exitCode = result.exitCode ?? -1;
  if (!(options.okExitCodes ?? [0]).includes(exitCode)) {
    throw new AppError(ErrorCode.GitCommandFailed, `git ${args[0]} failed`, {
      args: [...args],
      exitCode,
      stderr: result.stderr,
    });
  }
  return { stdout: result.stdout, stderr: result.stderr, exitCode };
}

/** The failure of a command whose exit code was accepted but turned out not to be an answer. */
export function gitFailure(args: readonly string[], result: GitResult): AppError {
  return new AppError(ErrorCode.GitCommandFailed, `git ${args[0]} failed`, {
    args: [...args],
    exitCode: result.exitCode,
    stderr: result.stderr,
  });
}

/** 查询提交对象是否存在；Git 进程失败或非提交对象不能当成缺失。 */
export async function commitsExist(cwd: string, commits: readonly string[]): Promise<boolean> {
  const objects = commits.map((commit) => `${commit}^{commit}`);
  const args = ['cat-file', '--batch-check=%(objecttype)'];
  const result = await runGit(args, { cwd, input: `${objects.join('\n')}\n` });
  const types = result.stdout.split(/\r?\n/);
  if (result.stderr !== '' || types.length !== objects.length) throw gitFailure(args, result);
  if (objects.some((object, index) => types[index] === `${object} missing`)) return false;
  if (types.some((type) => type !== 'commit')) throw gitFailure(args, result);
  return true;
}

/**
 * Commits made by the backend (node commits, merges, rebases) use agent-workflow's identity, or the one set in
 * `git.commitIdentity` (D227), without the user's signing setup (D48); prepend to the git arguments.
 */
export function backendCommitter(identity: CommitIdentity | null = null): readonly string[] {
  const { name, email } = identity ?? GIT_COMMIT_IDENTITY;
  return ['-c', `user.name=${name}`, '-c', `user.email=${email}`, '-c', 'commit.gpgsign=false'];
}
