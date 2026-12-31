import { createWriteStream, mkdirSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  AppError,
  ErrorCode,
  OPENCODE_LOG_FILE_PATTERN,
  OPENCODE_START_TIMEOUT_MS,
  OpencodeIssue,
  opencodeLogFile,
  type RuntimeDTO,
  RuntimeEvent,
  type RuntimeLogsDTO,
  RuntimeStatus,
  runtimeMachine,
  ServerEventType,
  transition,
} from '@aw/shared';
import { createOpencodeClient, type OpencodeClient as Sdk } from '@opencode-ai/sdk/v2';
import { execa } from 'execa';
import { Agent } from 'undici';
import type { Clock } from '../../core/clock.ts';
import type { EventBus } from '../../core/event-bus.ts';
import { dateStamp, type Logger } from '../../core/logger.ts';
import { toolEnvironment } from '../../core/tool-environment.ts';
import { detectOpencode } from './opencode.binary.ts';
import {
  attachLocal,
  connectionIssue,
  detectLocal,
  type ExternalDeps,
  type LocalConnection,
} from './opencode.external.ts';

export type OpencodeRuntimeDeps = {
  env: NodeJS.ProcessEnv;
  local?: ExternalDeps;
  /** Setting `opencode.binaryPath`, read at each detection. */
  binaryPath: () => string | null;
  /**
   * Variables the next launch adds to `env` (12 §2): `OPENCODE_CONFIG_CONTENT`, and the offline switches when
   * `offline` (D168). Built per launch because the configuration holds the MCP endpoint and follows the settings.
   * Rejects when opencode cannot be hosted safely here (no Git Bash on Windows, D72).
   */
  launchEnv: (version: string) => Promise<{ env: Record<string, string>; offline: boolean; headerInput?: string }>;
  /** Certificate and proxy variables for the next launch (D164, D165), on top of `env`. */
  networkEnv: () => Promise<NodeJS.ProcessEnv>;
  log: Logger;
  events: EventBus;
  clock: Clock;
  logDir: string;
};

const SERVE_ARGS = ['serve', '--hostname', '127.0.0.1', '--port', '0', '--print-logs', '--log-level', 'WARN'];

function spawnServe(path: string, env: NodeJS.ProcessEnv, headerInput?: string) {
  return execa(path, SERVE_ARGS, {
    env,
    extendEnv: false,
    ...(headerInput === undefined ? { stdin: 'ignore' as const } : { input: headerInput }),
    buffer: false,
    reject: false,
    // Stopping ends its bash commands and language servers too: on Windows they would outlive it, holding worktree
    // files (D73).
    killDescendants: true,
  });
}

type Exit = { code: number | undefined; signal: string | undefined };
type Process = {
  child: ReturnType<typeof spawnServe>;
  expectedExit: boolean;
  exited: Promise<Exit>;
  /** Ends the global event subscription of this process. */
  events: AbortController;
};

const LISTENING = /listening on (http:\/\/127\.0\.0\.1:\d+)/;

/**
 * Requests to opencode without a transport timeout (D226): `session.prompt` sends its response headers only when the
 * whole turn has ended, so Node's fetch (undici's 5-minute `headersTimeout`) failed every assistant turn longer than
 * that; the SDK's own `timeout = false` only works under Bun. Turns and attempts are bounded by our own timers.
 * Cast: the undici package and @types/node declare `Dispatcher` separately, and TypeScript takes neither for the other.
 */
const UNLIMITED = new Agent({ headersTimeout: 0, bodyTimeout: 0 }) as unknown as NonNullable<RequestInit['dispatcher']>;
const fetchUnlimited: typeof fetch = (input, init) => fetch(input, { ...init, dispatcher: UNLIMITED });

/**
 * Hosts one `opencode serve` (D09) and drives the runtime state machine (09 §9).
 * An unexpected exit is restarted automatically once; afterwards only a manual start (re)arms it.
 */
export function createOpencodeRuntime(deps: OpencodeRuntimeDeps) {
  const { log, clock } = deps;
  let state: RuntimeDTO | undefined;
  let proc: Process | undefined;
  let local: LocalConnection | undefined;
  let usedDefaultPassword = false;
  let disconnecting: Promise<void> | undefined;
  let sdk: Sdk | undefined;
  let detecting: Promise<RuntimeDTO> | undefined;
  let booting: Promise<RuntimeDTO> | undefined;
  let shutdown: Promise<void> | undefined;
  let autoRestartArmed = true;
  const lostListeners = new Set<() => void>();
  const eventListeners = new Set<(raw: unknown) => void>();

  function setState(next: RuntimeDTO): void {
    state = next;
    deps.events.publish({ type: ServerEventType.RuntimeUpdated, data: next });
  }

  // 引导页查询与后台启动可以并发到达，共用一次插件安装、凭据读取与健康检查。
  function detect() {
    detecting ??= inspect().finally(() => {
      detecting = undefined;
    });
    return detecting;
  }

  async function inspect(): Promise<RuntimeDTO> {
    if (deps.local) {
      await deps.local.plugin.install(deps.local.preferences.get());
      const target = await detectLocal(deps.local, fetchUnlimited);
      usedDefaultPassword = target?.usedDefaultPassword === true;
      if (target) {
        const { usedDefaultPassword: _, ...runtime } = target;
        return runtime;
      }
    }
    return detectOpencode(toolEnvironment(deps.env), deps.binaryPath());
  }

  async function snapshot(): Promise<RuntimeDTO> {
    if (state === undefined) {
      const detected = await detect();
      state ??= detected;
    }
    return state;
  }

  /** The executable of a hostable (detected, right version) runtime. */
  function located(s: RuntimeDTO): { path: string; version: string } {
    if (s.status === RuntimeStatus.NotInstalled) throw new Error('opencode is not installed');
    return { path: s.path, version: s.version };
  }

  function openLog() {
    mkdirSync(deps.logDir, { recursive: true });
    return createWriteStream(join(deps.logDir, opencodeLogFile(dateStamp(clock.now()))), { flags: 'a' });
  }

  /** Spawns `opencode serve` and resolves with its address; rejects if it exits or stays silent too long. */
  function launch(
    path: string,
    launchEnv: Record<string, string>,
    networkEnv: NodeJS.ProcessEnv,
    headerInput?: string,
  ): { launched: Process; address: Promise<string> } {
    const logFile = openLog();
    const child = spawnServe(path, { ...toolEnvironment(deps.env), ...networkEnv, ...launchEnv }, headerInput);
    const launched: Process = {
      child,
      expectedExit: false,
      exited: child.then((result) => ({ code: result.exitCode, signal: result.signal })),
      events: new AbortController(),
    };
    const address = new Promise<string>((resolve, reject) => {
      let seen = '';
      let found = false;
      const cancelTimeout = clock.schedule(OPENCODE_START_TIMEOUT_MS, () =>
        reject(new Error('opencode did not report its address in time')),
      );
      const onOutput = (chunk: Buffer) => {
        logFile.write(chunk);
        if (found) return;
        seen += chunk.toString();
        const match = LISTENING.exec(seen);
        if (match?.[1] === undefined) return;
        found = true;
        cancelTimeout();
        resolve(match[1]);
      };
      child.stdout.on('data', onOutput);
      child.stderr.on('data', onOutput);
      void launched.exited.then(({ code, signal }) => {
        cancelTimeout();
        logFile.end();
        reject(new Error(`opencode exited during start (code ${code}, signal ${signal})`));
      });
    });
    return { launched, address };
  }

  /** Forwards opencode's global event stream (D34) until the process goes away. */
  async function pumpEvents(client: Sdk, owner: Process | LocalConnection): Promise<void> {
    const { signal } = owner.events;
    try {
      const { stream } = await client.global.event({ signal, ...('accepts' in owner && { sseMaxRetryAttempts: 1 }) });
      for await (const raw of stream) {
        if ('accepts' in owner && !owner.accepts(raw)) continue;
        for (const listener of eventListeners) listener(raw);
      }
    } catch (err) {
      // Aborting is how the subscription ends when the process stops; anything else loses events and is logged.
      if (!signal.aborted) log.error({ err }, 'opencode event stream failed');
    }
    if ('accepts' in owner && !signal.aborted && local === owner && state?.status === RuntimeStatus.Ready) {
      const current = state;
      local = undefined;
      sdk = undefined;
      transition(runtimeMachine, current.status, RuntimeEvent.Exited);
      setState({
        ...located(current),
        external: true,
        status: RuntimeStatus.Crashed,
        issue: OpencodeIssue.Disconnected,
      });
      for (const listener of lostListeners) listener();
      // 重连和退出必须等旧管道释放，不能让旧连接覆盖新实例的活动记录。
      disconnecting = owner.close(true).finally(() => {
        disconnecting = undefined;
      });
      await disconnecting;
    }
  }

  function onExit(exited: Process, { code, signal }: Exit): void {
    exited.events.abort();
    if (exited !== proc || exited.expectedExit || shutdown !== undefined) return;
    proc = undefined;
    sdk = undefined;
    const current = state;
    if (current === undefined) throw new Error('runtime exited before it was detected');
    const wasReady = current.status === RuntimeStatus.Ready;
    transition(runtimeMachine, current.status, RuntimeEvent.Exited);
    setState({ status: RuntimeStatus.Crashed, ...located(current) });
    if (wasReady) for (const listener of lostListeners) listener();
    if (!autoRestartArmed) {
      log.error({ code, signal }, 'opencode exited; waiting for a manual restart');
      return;
    }
    autoRestartArmed = false;
    log.warn({ code, signal }, 'opencode exited; restarting once');
    // 启动阶段崩溃时，先等这次握手退出，再建立下一次启动的唯一所有权。
    void Promise.resolve(booting).then(() => {
      if (state?.status === RuntimeStatus.Crashed) return boot(RuntimeEvent.Start);
    });
  }

  /** `start` / `restart` → starting → ready, or crashed through `onExit` when the process does not come up. */
  function boot(event: typeof RuntimeEvent.Start | typeof RuntimeEvent.Restart | 'configure'): Promise<RuntimeDTO> {
    if (shutdown !== undefined) return snapshot();
    booting ??= launchRuntime(event).finally(() => {
      booting = undefined;
    });
    return booting;
  }

  async function connect(current: Exclude<RuntimeDTO, { status: 'not_installed' }>, deps: ExternalDeps) {
    const { path, version } = current;
    const base = { path, version, external: true } as const;
    setState({ ...base, status: RuntimeStatus.Starting });
    let issue = current.issue;
    if (!issue) {
      try {
        const connection = await attachLocal(deps, path, version, usedDefaultPassword, fetchUnlimited, log);
        if (shutdown !== undefined) {
          await connection.close();
          return snapshot();
        }
        local = connection;
        sdk = connection.client;
        transition(runtimeMachine, RuntimeStatus.Starting, RuntimeEvent.Listening);
        setState({
          ...base,
          status: RuntimeStatus.Ready,
          url: path,
          startedAt: clock.now(),
          offline: connection.offline,
        });
        void pumpEvents(sdk, connection);
        log.info({ url: path, version }, 'attached to local OpenCode service');
        return snapshot();
      } catch (error) {
        issue = connectionIssue(error);
      }
    }
    log.warn({ issue }, 'local OpenCode is unavailable');
    transition(runtimeMachine, RuntimeStatus.Starting, RuntimeEvent.Exited);
    setState({ ...base, status: RuntimeStatus.Crashed, issue });
    return snapshot();
  }

  async function redetect(current: RuntimeDTO) {
    if (sdk) for (const listener of lostListeners) listener();
    await stopProcess();
    const detected = await detect();
    transition(runtimeMachine, current.status, RuntimeEvent.Recheck, detected.status);
    setState(detected);
    return detected;
  }

  async function launchRuntime(
    event: typeof RuntimeEvent.Start | typeof RuntimeEvent.Restart | 'configure',
  ): Promise<RuntimeDTO> {
    let current = await snapshot();
    if (
      event === 'configure' ||
      (deps.local && (event === RuntimeEvent.Restart || current.status === RuntimeStatus.Crashed))
    ) {
      current = await redetect(current);
      if (current.status !== RuntimeStatus.Stopped) return current;
      event = RuntimeEvent.Start;
    }
    if (shutdown !== undefined) return current;
    transition(runtimeMachine, current.status, event);
    if (current.status !== RuntimeStatus.NotInstalled && current.external && deps.local)
      return connect(current, deps.local);
    const { path, version } = located(current);
    if (proc !== undefined) {
      // Restart: sessions on the old process are gone, so their attempts are interrupted first (09 §9).
      for (const listener of lostListeners) listener();
      await stopProcess();
      if (shutdown !== undefined) return snapshot();
    }
    setState({ status: RuntimeStatus.Starting, path, version });
    let launchEnv: Awaited<ReturnType<OpencodeRuntimeDeps['launchEnv']>>;
    let networkEnv: NodeJS.ProcessEnv;
    try {
      launchEnv = await deps.launchEnv(version);
      networkEnv = await deps.networkEnv();
    } catch (err) {
      // Recovery with a defined meaning: opencode cannot be hosted here (or its CA bundle cannot be written), so it
      // does not start and stays retryable; the log says why.
      log.error({ err }, 'opencode configuration failed');
      transition(runtimeMachine, RuntimeStatus.Starting, RuntimeEvent.Exited);
      setState({ status: RuntimeStatus.Crashed, path, version });
      return snapshot();
    }
    if (shutdown !== undefined) return snapshot();
    const { launched, address } = launch(path, launchEnv.env, networkEnv, launchEnv.headerInput);
    proc = launched;
    void launched.exited.then((exit) => onExit(launched, exit));
    try {
      const url = await address;
      const client = createOpencodeClient({ baseUrl: url, throwOnError: true, fetch: fetchUnlimited });
      await client.config.get(undefined, { signal: launched.events.signal });
      if (shutdown !== undefined || proc !== launched) return snapshot();
      transition(runtimeMachine, RuntimeStatus.Starting, RuntimeEvent.Listening);
      sdk = client;
      void pumpEvents(client, launched);
      setState({
        status: RuntimeStatus.Ready,
        path,
        version,
        url,
        startedAt: clock.now(),
        offline: launchEnv.offline,
      });
      log.info({ url, pid: launched.child.pid }, 'opencode ready');
    } catch (err) {
      // Recovery with a defined meaning: a launch that does not come up is killed and recorded as crashed by onExit.
      if (!launched.expectedExit) {
        log.warn({ err }, 'opencode failed to start');
        launched.child.kill();
      }
      await launched.exited;
    }
    return snapshot();
  }

  async function stopProcess(): Promise<void> {
    if (disconnecting) await disconnecting;
    if (local) {
      const connection = local;
      local = undefined;
      sdk = undefined;
      await connection.close();
      return;
    }
    const current = proc;
    if (current === undefined) return;
    current.expectedExit = true;
    proc = undefined;
    sdk = undefined;
    current.events.abort();
    current.child.kill();
    await current.exited;
  }

  return {
    snapshot,
    get external() {
      return local;
    },
    pluginIssue: () => deps.local?.plugin.issue(),
    async configure(reconnect: boolean): Promise<void> {
      if (!deps.local || shutdown) return;
      await booting;
      if (reconnect) {
        autoRestartArmed = true;
        await boot('configure');
      } else await deps.local.plugin.install(deps.local.preferences.get());
    },
    /** Re-detects opencode while it is not hostable (`recheck`); a hostable runtime is left as it is. */
    async recheck(): Promise<RuntimeDTO> {
      const current = await snapshot();
      if (current.status !== RuntimeStatus.NotInstalled && current.status !== RuntimeStatus.VersionMismatch) {
        return current;
      }
      const detected = await detect();
      transition(runtimeMachine, current.status, RuntimeEvent.Recheck, detected.status);
      setState(detected);
      return detected;
    },
    /**
     * Starts a runtime that is down: `stopped` at backend startup, or `crashed` when the user rechecks the environment
     * after fixing what made it fail (Git Bash installed on Windows, D72), with the automatic restart armed again as
     * for a manual start. A no-op when opencode is not hostable or already running.
     */
    async startIfDown(): Promise<void> {
      if (shutdown !== undefined) return;
      if (booting !== undefined) {
        await booting;
        return;
      }
      const { status } = await snapshot();
      if (status === RuntimeStatus.Crashed) autoRestartArmed = true;
      if (status === RuntimeStatus.Stopped || status === RuntimeStatus.Crashed) await boot(RuntimeEvent.Start);
    },
    /** User action on the runtime page: restart a ready runtime or start a crashed / stopped one. */
    async restart(): Promise<RuntimeDTO> {
      autoRestartArmed = true;
      const { status } = await snapshot();
      return boot(status === RuntimeStatus.Ready ? RuntimeEvent.Restart : RuntimeEvent.Start);
    },
    /** The last lines of the newest opencode log (11 §2 `/system/runtime/logs`). */
    async logTail(lines: number): Promise<RuntimeLogsDTO> {
      let names: string[];
      try {
        names = await readdir(deps.logDir);
      } catch (err) {
        // Recovery with a defined meaning: opencode never ran with this data directory, so there is no log yet.
        if (err instanceof Error && 'code' in err && err.code === 'ENOENT') return { file: null, lines: [] };
        throw err;
      }
      const file = names
        .filter((n) => OPENCODE_LOG_FILE_PATTERN.test(n))
        .sort()
        .at(-1);
      if (file === undefined) return { file: null, lines: [] };
      const text = await readFile(join(deps.logDir, file), 'utf8');
      return { file, lines: text.replace(/\n$/, '').split('\n').slice(-lines) };
    },
    /**
     * Backend shutdown (app quit): sessions of a ready runtime are lost first, as when it crashes or restarts, so
     * requests failing while the process tree ends do not fail their attempts; no state transition.
     */
    shutdown(): Promise<void> {
      shutdown ??= Promise.resolve().then(async () => {
        if (sdk !== undefined) for (const listener of lostListeners) listener();
        await Promise.all([stopProcess(), booting, detecting]);
        await deps.local?.plugin.shutdown();
      });
      return shutdown;
    },
    /** SDK client of the ready runtime. */
    sdk(): Sdk {
      if (sdk === undefined) throw new AppError(ErrorCode.OpencodeNotReady, 'opencode is not ready');
      return sdk;
    },
    isReady: () => sdk !== undefined,
    processId: (): number | undefined => proc?.child.pid,
    /** Raw events of opencode's global stream; parsed by the client. */
    onEvent(listener: (raw: unknown) => void): () => void {
      eventListeners.add(listener);
      return () => eventListeners.delete(listener);
    },
    /** Called when a ready runtime goes away (crash or restart): its sessions no longer exist. */
    onLost(listener: () => void): () => void {
      lostListeners.add(listener);
      return () => lostListeners.delete(listener);
    },
  };
}
export type OpencodeRuntime = ReturnType<typeof createOpencodeRuntime>;
