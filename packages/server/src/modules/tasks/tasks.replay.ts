import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  ACCEPTANCE_COMMAND_TIMEOUT_MS,
  AppError,
  type ComparisonReplay,
  ErrorCode,
  type ReplayEvidence,
  type ReplayScenario,
  replayOutputSchema,
} from '@aw/shared';
import { execa } from 'execa';
import { locateRepoFile } from '../../core/repo-files.ts';
import { locateShell, runGit } from '../git/index.ts';
import type { NodeRunContext } from '../nodes/index.ts';

type Entry = ReplayEvidence[number];
type Json = ReplayScenario['input'];
type Difference = Entry['differences'][number];

export function replayDifferences(old: Json, current: Json, scenario: ReplayScenario): Difference[] {
  const ignored = new Set(scenario.ignore?.map(({ path }) => path));
  const tolerances = new Map(scenario.tolerances?.map(({ path, maxDelta }) => [path, maxDelta]));
  const differences: Difference[] = [];
  const compare = (left: Json | undefined, right: Json | undefined, path: string): void => {
    if (ignored.has(path) || left === right) return;
    const tolerance = tolerances.get(path);
    if (
      tolerance !== undefined &&
      typeof left === 'number' &&
      typeof right === 'number' &&
      Math.abs(left - right) <= tolerance
    )
      return;
    if (Array.isArray(left) && Array.isArray(right)) {
      for (let i = 0; i < Math.max(left.length, right.length); i++) compare(left[i], right[i], `${path}/${i}`);
      return;
    }
    if (
      left !== null &&
      right !== null &&
      typeof left === 'object' &&
      typeof right === 'object' &&
      !Array.isArray(left) &&
      !Array.isArray(right)
    ) {
      for (const key of new Set([...Object.keys(left), ...Object.keys(right)])) {
        compare(
          Object.hasOwn(left, key) ? left[key] : undefined,
          Object.hasOwn(right, key) ? right[key] : undefined,
          `${path}/${key.replaceAll('~', '~0').replaceAll('/', '~1')}`,
        );
      }
      return;
    }
    differences.push({
      path,
      ...(left === undefined ? {} : { old: left }),
      ...(right === undefined ? {} : { new: right }),
    });
  };
  compare(old, current, '');
  return differences;
}

async function assertCleanReplay(directory: string, baseCommit: string): Promise<void> {
  const { stdout: head } = await runGit(['rev-parse', 'HEAD'], { cwd: directory });
  const { stdout: status } = await runGit(['status', '--porcelain', '--untracked-files=all'], { cwd: directory });
  if (head.trim() !== baseCommit || status !== '')
    throw new AppError(ErrorCode.StateTransitionInvalid, 'Replay requires the clean, pinned new-system checkout');
}

export async function runComparisonReplay(
  command: string,
  scenarios: Array<ComparisonReplay['scenarios'][number] & { id: string; row: number }>,
  checkout: Pick<NodeRunContext, 'directory' | 'baseCommit' | 'assertCheckout'>,
  filesDir: string,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
): Promise<ReplayEvidence> {
  const { directory, baseCommit } = checkout;
  checkout.assertCheckout();
  await assertCleanReplay(directory, baseCommit);
  const shell = await locateShell(env);
  await mkdir(filesDir, { recursive: true });
  const evidence: ReplayEvidence = [];
  for (const { id, scenario, caseId, taskId, title, version, row } of scenarios) {
    signal.throwIfAborted();
    const archive = await mkdtemp(join(filesDir, 'replay-'));
    async function run(side: keyof Pick<ReplayScenario, 'old' | 'new'>): Promise<Entry['old']> {
      const input = join(archive, `${side}-scenario.json`);
      const output = `${side}-result.json`;
      const target = scenario[side];
      await writeFile(input, JSON.stringify({ input: scenario.input, parameters: target.parameters }));
      checkout.assertCheckout();
      const result = await execa(
        shell,
        [
          '-c',
          `${command} "$@"`,
          'comparison-replay',
          '--side',
          side,
          '--scenario',
          input,
          '--target',
          target.target,
          '--out',
          join(archive, output),
        ],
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
      checkout.assertCheckout();
      await assertCleanReplay(directory, baseCommit);
      if (result.exitCode !== 0)
        return {
          error: result.timedOut ? '回放超时' : `回放未完成（${result.exitCode ?? result.signal ?? '启动失败'}）`,
        };
      const file = await locateRepoFile(archive, output);
      if (typeof file === 'string') return { error: '回放结果文件缺失或不在执行目录内' };
      const contents = await readFile(file.real, 'utf8');
      let value: unknown;
      try {
        value = JSON.parse(contents);
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        return { error: '回放结果不是有效 JSON' };
      }
      const parsed = replayOutputSchema.safeParse(value);
      return parsed.success ? { output: parsed.data } : { error: '回放结果缺少有效的应答或包含无效字段' };
    }
    const old = await run('old');
    const current = await run('new');
    const differences =
      'output' in old && 'output' in current
        ? replayDifferences(comparable(old.output), comparable(current.output), scenario)
        : [];
    evidence.push({
      id,
      taskId,
      caseId,
      version,
      title,
      row,
      old,
      new: current,
      differences,
      scenario,
    });
  }
  return evidence;
}

function comparable({ response, downstreamCalls, dbSnapshot }: typeof replayOutputSchema._output): Json {
  return {
    response,
    ...(downstreamCalls === undefined ? {} : { downstreamCalls }),
    ...(dbSnapshot === undefined ? {} : { dbSnapshot }),
  };
}
