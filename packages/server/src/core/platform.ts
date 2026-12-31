import { randomUUID } from 'node:crypto';
import { accessSync, constants, statSync } from 'node:fs';
import { mkdtemp, readlink, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Platform, platformSchema } from '@aw/shared';
import { execa } from 'execa';

/**
 * Everything that differs between the operating systems the backend runs on (17 §2, D71). Built per platform so
 * the Windows rules can be unit-tested anywhere; the rest of the backend uses `host`. Starting `.cmd` launchers and
 * ending a process with its descendants are left to execa (Windows command resolution, `killDescendants`).
 */
export function platformRules(os: Platform) {
  const isWindows = os === Platform.Win32;
  const paths = isWindows ? path.win32 : path.posix;

  /** Windows environment variable names are case-insensitive (`Path`), a copied env object is not. */
  function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
    if (!isWindows) return env[name];
    const key = Object.keys(env).find((k) => k.toUpperCase() === name.toUpperCase());
    return key === undefined ? undefined : env[key];
  }

  function isExecutableFile(file: string): boolean {
    try {
      if (!isWindows) accessSync(file, constants.X_OK);
      return statSync(file).isFile();
    } catch {
      // Missing or not executable: not a candidate.
      return false;
    }
  }

  return {
    os,
    envValue,
    /** 私有 Unix 目录或仅在本轮有效的 Windows 管道。路径由 AW 产生，不接受工作区输入。 */
    async bridgePipe() {
      if (isWindows) return { path: '\\\\.\\pipe\\aw-opencode-' + randomUUID(), dispose: async () => {} };
      // Unix 域套接字路径在 macOS 最多 103 字节，用户的临时目录可能很长。
      const prefix = paths.join(tmpdir(), 'aw-');
      const root = await mkdtemp(Buffer.byteLength(prefix) + 9 <= 103 ? prefix : '/tmp/aw-');
      return { path: paths.join(root, 'oc'), dispose: () => rmdir(root) };
    },
    sshAgentSocket: (env: NodeJS.ProcessEnv) =>
      envValue(env, 'SSH_AUTH_SOCK') || (isWindows ? '\\\\.\\pipe\\openssh-ssh-agent' : undefined),
    /** `PATH` split into directories. */
    pathDirs: (env: NodeJS.ProcessEnv): string[] =>
      (envValue(env, 'PATH') ?? '').split(paths.delimiter).filter((dir) => dir !== ''),
    /**
     * `PATH` with `dir` after the user's directories, under the name the environment already uses (`Path` on
     * Windows): what the user installed is found first.
     */
    pathAppending(env: NodeJS.ProcessEnv, dir: string): Record<string, string> {
      const name = (isWindows && Object.keys(env).find((k) => k.toUpperCase() === 'PATH')) || 'PATH';
      const current = envValue(env, 'PATH');
      return { [name]: current === undefined || current === '' ? dir : `${current}${paths.delimiter}${dir}` };
    },
    /** POSIX 终端任务可自建进程组并忽略挂断。关闭前按 shell 的父子关系找出后代，不读取命令行。 */
    async stopTerminalChildren(shellPid: number) {
      if (isWindows) return;
      const result = await execa('/bin/ps', ['-axo', 'pid=,ppid=']);
      const children = new Map<number, number[]>();
      for (const row of result.stdout.split('\n')) {
        const fields = row.trim().split(/\s+/u);
        const pid = Number(fields[0]),
          parent = Number(fields[1]);
        if (!(pid > 0 && parent > 0)) continue;
        const group = children.get(parent);
        if (group) group.push(pid);
        else children.set(parent, [pid]);
      }
      const descendants = [shellPid];
      for (const pid of descendants) descendants.push(...(children.get(pid) ?? []));
      for (const pid of descendants.slice(1).reverse()) {
        try {
          process.kill(pid, 'SIGTERM');
        } catch (error) {
          // 子进程可能在取得快照后自行结束。
          if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error;
        }
      }
    },
    /** 从系统读取 PTY 的 shell 目录，不向终端输入任何额外命令。 */
    async processDirectory(pid: number): Promise<string | undefined> {
      if (os === Platform.Linux) {
        try {
          return await readlink(`/proc/${pid}/cwd`);
        } catch (error) {
          // 查询期间终端可能退出，也可能没有访问 procfs 的权限。
          if (error instanceof Error && 'code' in error && ['ENOENT', 'EACCES', 'EPERM'].includes(String(error.code)))
            return undefined;
          throw error;
        }
      }
      if (os !== Platform.Darwin) return undefined;
      const result = await execa('/usr/sbin/lsof', ['-nP', '-a', '-p', String(pid), '-d', 'cwd', '-Fn0'], {
        reject: false,
      });
      if (result.failed) return undefined;
      // 用 NUL 结束字段，保留路径内的空格和换行。
      return result.stdout
        .split('\0')
        .find((field) => field.startsWith('n/'))
        ?.slice(1);
    },
    /** Resolve an installed macOS JDK even when its bin directory is not on PATH. */
    async macRegisteredJavaHome(major: number, env: NodeJS.ProcessEnv): Promise<string | undefined> {
      const tool = '/usr/libexec/java_home';
      if (os !== Platform.Darwin || !isExecutableFile(tool)) return undefined;
      const result = await execa(tool, ['-F', '-v', major === 8 ? '1.8' : String(major)], {
        env,
        extendEnv: false,
        reject: false,
        timeout: 5000,
      });
      return result.exitCode === 0 && path.posix.isAbsolute(result.stdout.trim()) ? result.stdout.trim() : undefined;
    },
    homeDir: (env: NodeJS.ProcessEnv): string | undefined => envValue(env, isWindows ? 'USERPROFILE' : 'HOME'),
    /** A file that can be run (on Windows any existing file: the extension decides, `X_OK` means nothing). */
    isExecutableFile,
    /** The first `name` (with the platform's executable extensions) in `dirs`. */
    findExecutable(name: string, dirs: readonly string[]): string | undefined {
      const names = isWindows ? [`${name}.exe`, `${name}.cmd`] : [name];
      return dirs.flatMap((dir) => names.map((n) => paths.join(dir, n))).find(isExecutableFile);
    },

    /** Git prints `C:/Users/...` on Windows; compared with native paths after this. */
    fromGitPath: (gitPath: string): string => (isWindows ? paths.normalize(gitPath) : gitPath),
    /** Prepended to every git command: worktrees under the data directory easily exceed 260 characters. */
    gitPlatformArgs: isWindows ? (['-c', 'core.longpaths=true'] as const) : ([] as const),
    // Schannel 对 CA 文件有 1 MiB 上限；应用的完整信任包需用 Git for Windows 自带的 OpenSSL 读取。
    gitCustomCaConfig: isWindows ? ([['http.sslBackend', 'openssl']] as const) : ([] as const),

    /**
     * Whether commands run in Git for Windows' bash, which is then also opencode's shell (D72, D73); elsewhere
     * check commands use /bin/sh and opencode the user's own shell.
     */
    shellFromGit: isWindows,
    posixShell: '/bin/sh',
    /** `<root>/mingw64/libexec/git-core` (`git --exec-path`) → `<root>/bin/bash.exe`. */
    gitBashOf: (execPath: string): string => paths.join(paths.normalize(execPath), '..', '..', '..', 'bin', 'bash.exe'),
  };
}

/** The platform this backend runs on; anything else is not supported (17 §1). */
export const host = platformRules(platformSchema.parse(process.platform));
