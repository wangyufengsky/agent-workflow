import { existsSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ACCEPTANCE_COMMAND_TIMEOUT_MS } from '@aw/shared';
import { pino } from 'pino';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeClock, type FakeClock } from '../../../test/helpers/clock.ts';
import { type AcceptanceServiceDeps, createAcceptanceService } from './acceptance.service.ts';

let clock: FakeClock;
let dir: string;

/** Only `runCommand` is exercised: the review collaborators are never called. */
function service() {
  const unused = {} as never;
  const deps: AcceptanceServiceDeps = {
    attempts: { onSignal: () => () => undefined } as never,
    browser: unused,
    roles: unused,
    settings: unused,
    prompts: unused,
    log: pino({ level: 'silent' }),
    clock,
    env: process.env,
  };
  return createAcceptanceService(deps);
}

// 文件落盘即表示子进程已启动，macOS 的目录变更通知可能迟到或缺失。
async function waitForStart() {
  await expect.poll(() => existsSync(join(dir, 'started')), { timeout: 10_000 }).toBe(true);
}

/** A shell whose command keeps running in a child process; the child holds the output pipe until it ends. */
const LONG_RUNNING = `node -e "require('fs').writeFileSync('started', ''); setInterval(() => {}, 1000)" & wait`;

beforeEach(async () => {
  clock = createFakeClock();
  dir = await mkdtemp(join(tmpdir(), 'aw-check-'));
});

describe('检查命令', () => {
  it('在 POSIX shell 中运行（Windows 上为 Git Bash），按退出码判定并保留输出', async () => {
    const result = await service().runCommand(
      dir,
      'if [ 1 -eq 1 ]; then echo checked; fi; exit 3',
      new AbortController().signal,
    );
    expect(result).toMatchObject({ passed: false, exitCode: 3, timedOut: false });
    expect(result.output.trim()).toBe('checked');
  });

  it('真实 shell 找不到检查命令点名的程序时，结果标明无法运行（D116）', async () => {
    const result = await service().runCommand(dir, 'aw-no-such-tool -q test', new AbortController().signal);
    expect(result).toMatchObject({
      passed: false,
      exitCode: 127,
      unrunnable: { program: 'aw-no-such-tool', reason: 'not_found' },
    });
  });

  it('超时后结束命令及其子进程，结果为超时未通过', async () => {
    const running = service().runCommand(dir, LONG_RUNNING, new AbortController().signal);
    await waitForStart();
    clock.advance(ACCEPTANCE_COMMAND_TIMEOUT_MS);
    expect(await running).toMatchObject({ passed: false, exitCode: null, timedOut: true });
  });

  it('定位解释器后复核目录，失败时不启动命令', async () => {
    const command = `node -e "require('node:fs').writeFileSync('started', '')"`;
    const changed = new Error('changed checkout');
    const running = service().runCommand(dir, command, new AbortController().signal, () => {
      throw changed;
    });
    await expect(running).rejects.toBe(changed);
    expect(existsSync(join(dir, 'started'))).toBe(false);
  });

  it('定位 shell 时中止，不会启动检查命令', async () => {
    const schedule = vi.spyOn(clock, 'schedule');
    const controller = new AbortController();
    const running = service().runCommand(dir, LONG_RUNNING, controller.signal);
    controller.abort();
    expect(await running).toMatchObject({ passed: false, exitCode: null, timedOut: false, output: '' });
    expect(schedule).not.toHaveBeenCalled();
    expect(existsSync(join(dir, 'started'))).toBe(false);
  });

  it('中止时结束命令及其子进程', async () => {
    const controller = new AbortController();
    const running = service().runCommand(dir, LONG_RUNNING, controller.signal);
    await waitForStart();
    controller.abort();
    expect(await running).toMatchObject({ passed: false, exitCode: null, timedOut: false });
  });
});
