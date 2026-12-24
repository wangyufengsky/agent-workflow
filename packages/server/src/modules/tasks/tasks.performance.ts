import { mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { basename, join } from 'node:path';
import {
  ACCEPTANCE_COMMAND_TIMEOUT_MS,
  AppError,
  ErrorCode,
  PERF_BASELINE_NODE_KEY,
  type PerformanceOptimization,
  type PerformanceRound,
  type PerformanceRun,
  performanceMetricsSchema,
} from '@aw/shared';
import { execa } from 'execa';
import { locateRepoFile } from '../../core/repo-files.ts';
import type { AcceptanceService } from '../acceptance/index.ts';
import { locateShell, runGit } from '../git/index.ts';
import type { NodeRunContext } from '../nodes/index.ts';

const ARCHIVE_PREFIX = 'perf-diagnose-';
type Checkout = Pick<NodeRunContext, 'directory' | 'assertCheckout'>;

export async function assertCleanDiagnosis(directory: string, commit: string): Promise<void> {
  const { stdout: head } = await runGit(['rev-parse', 'HEAD'], { cwd: directory });
  const { stdout: status } = await runGit(['status', '--porcelain', '--untracked-files=all'], { cwd: directory });
  if (head.trim() !== commit || status !== '') {
    throw new AppError(ErrorCode.PerformanceDiagnosisFailed, 'The diagnosis changed the task checkout');
  }
}

export async function collectPerformanceMetrics(
  runsPath: string,
  checkout: Checkout,
  commit: string,
  command: string,
  signal: AbortSignal,
  env: NodeJS.ProcessEnv,
  recovering = false,
): Promise<string> {
  await mkdir(runsPath, { recursive: true });
  if (recovering && (await readdir(runsPath)).some((name) => name.startsWith(ARCHIVE_PREFIX))) {
    throw new AppError(
      ErrorCode.PerformanceDiagnosisFailed,
      'The last performance run was interrupted; retry explicitly',
    );
  }
  const output = await collectPerformanceRound(runsPath, checkout, commit, command, 1, signal, env, ARCHIVE_PREFIX);
  return JSON.stringify(
    { commit, round: output.round, reachedThreshold: output.exitCode === 0, metrics: output.metrics },
    null,
    2,
  );
}

export async function collectPerformanceRound(
  runsPath: string,
  checkout: Checkout,
  commit: string,
  command: string,
  round: number,
  signal: AbortSignal,
  env: NodeJS.ProcessEnv,
  archivePrefix: string,
): Promise<PerformanceRound> {
  const { directory, assertCheckout } = checkout;
  assertCheckout();
  await assertCleanDiagnosis(directory, commit);
  await mkdir(runsPath, { recursive: true });
  const shell = await locateShell(env);
  signal.throwIfAborted();
  const archive = await mkdtemp(join(runsPath, archivePrefix));
  const file = join(archive, 'metrics.json');
  try {
    signal.throwIfAborted();
    assertCheckout();
    // 参数由 shell 的位置参数传入，路径和提交 ID 不参与解释。
    const result = await execa(
      shell,
      ['-c', `${command} "$@"`, 'performance', '--commit', commit, '--round', String(round), '--out', file],
      {
        cwd: directory,
        env,
        extendEnv: false,
        timeout: ACCEPTANCE_COMMAND_TIMEOUT_MS,
        cancelSignal: signal,
        killDescendants: true,
        reject: false,
      },
    );
    signal.throwIfAborted();
    assertCheckout();
    await assertCleanDiagnosis(directory, commit);
    const exitCode = result.exitCode;
    if (exitCode !== 0 && exitCode !== 1) {
      throw new AppError(ErrorCode.PerformanceDiagnosisFailed, 'The performance command did not complete', {
        exitCode,
      });
    }
    const metricsFile = await locateRepoFile(archive, 'metrics.json');
    if (typeof metricsFile === 'string')
      throw new AppError(ErrorCode.PerformanceDiagnosisFailed, 'Metrics file is missing or outside the run directory');
    const output: unknown = JSON.parse(await readFile(metricsFile.real, 'utf8'));
    const metrics = performanceMetricsSchema.parse(output);
    for (const path of metrics.rawFiles ?? []) {
      if (typeof (await locateRepoFile(archive, path)) === 'string') {
        throw new AppError(
          ErrorCode.PerformanceDiagnosisFailed,
          'Raw data file is missing or outside the run directory',
          { path },
        );
      }
    }
    return { round, archive: basename(archive), exitCode, metrics };
  } catch (error) {
    await rm(archive, { recursive: true, force: true });
    if (error instanceof AppError) throw error;
    throw new AppError(ErrorCode.PerformanceDiagnosisFailed, 'Unable to collect performance metrics', {
      reason: error instanceof Error ? error.message : String(error),
    });
  }
}

export async function runPerformanceOptimization(
  ctx: NodeRunContext,
  key: string,
  args: {
    dataDir: string;
    env: NodeJS.ProcessEnv;
    signal: AbortSignal;
    check: AcceptanceService['runCommand'];
    cases: (commit: string, behavior: PerformanceOptimization['behavior']) => Promise<PerformanceRun['cases']>;
  },
): Promise<PerformanceRun> {
  const scope = ctx.performanceOptimization;
  if (scope === undefined) throw new Error('Performance phase has no task configuration');
  const commit = (await runGit(['rev-parse', 'HEAD'], { cwd: ctx.directory })).stdout.trim();
  if (key === PERF_BASELINE_NODE_KEY && commit !== ctx.baseCommit)
    throw new AppError(ErrorCode.PerformanceDiagnosisFailed, 'The baseline checkout changed');
  const rounds: PerformanceRound[] = [];
  for (let round = 1; round <= scope.rounds; round++) {
    rounds.push(
      await collectPerformanceRound(
        join(args.dataDir, 'runs', ctx.taskId),
        ctx,
        commit,
        scope.perfCommand,
        round,
        args.signal,
        args.env,
        `${key}-round-${round}-`,
      ),
    );
  }
  const command =
    scope.checkCommand === null
      ? null
      : await args.check(ctx.directory, scope.checkCommand, args.signal, ctx.assertCheckout);
  await assertCleanDiagnosis(ctx.directory, commit);
  ctx.assertCheckout();
  const cases = await args.cases(commit, scope.behavior);
  ctx.assertCheckout();
  await assertCleanDiagnosis(ctx.directory, commit);
  return { commit, rounds, command, cases };
}
