import { isUtf8 } from 'node:buffer';
import { cp, lstat, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppError, ErrorCode, EXCEL_SCRIPT } from '@aw/shared';
import { execa } from 'execa';
import { checkExcelBatch, type ExcelBatch } from '../office/index.ts';
import type { ExcelCommand } from './skill-excel-manifest.ts';

type BatchJob = {
  command: ExcelCommand;
  interpreter: string;
  source: string;
  env: NodeJS.ProcessEnv;
  batches: ExcelBatch[];
  stopOnError: boolean;
  signal: AbortSignal;
  progress: (processed: number) => void;
};

const invalid = (message: string) => new AppError(ErrorCode.SkillInvalid, message);
async function fileResult(file: string) {
  const info = await lstat(file);
  if (!info.isFile() || info.nlink !== 1 || info.size > EXCEL_SCRIPT.inputBytes)
    throw invalid('Skill output must be a regular file within the size limit');
  return readFile(file);
}

/** 不经 shell 传数据，不把 stdout、stderr、包副本或转换中间文件附到对话里。 */
async function invoke(job: BatchJob, root: string, input: string, signal: AbortSignal) {
  const { command, interpreter } = job;
  const dir = await mkdtemp(join(root, 'io-'));
  try {
    const inputFile = join(dir, command.input);
    const outputFile = join(dir, command.output);
    const args = command.args.map((arg) =>
      arg.replaceAll('{input}', () => inputFile).replaceAll('{output}', () => outputFile),
    );
    if (command.io === 'files') await writeFile(inputFile, input, { flag: 'wx' });
    const result = await execa(interpreter, [join(root, 'package', command.entry), ...args], {
      cwd: join(root, 'package'),
      extendEnv: false,
      env: { ...job.env, AW_WORK_DIR: dir, AW_OUTPUT_DIR: dir, AW_INPUT_FILE: inputFile, AW_RESULT_FILE: outputFile },
      ...(command.io === 'stdio' ? { input } : { stdin: 'ignore' as const }),
      stdout: command.io === 'stdio' ? 'pipe' : 'ignore',
      stderr: 'ignore',
      cancelSignal: signal,
      killDescendants: true,
      reject: false,
      encoding: 'buffer',
      maxBuffer: EXCEL_SCRIPT.inputBytes,
    });
    if (result.failed) throw invalid('Skill process failed. Check the interpreter, dependencies and CLI exit status.');
    const output = command.io === 'files' ? await fileResult(outputFile) : result.stdout;
    if (!(output instanceof Uint8Array) || !isUtf8(output)) throw invalid('Expected UTF-8 NDJSON from Skill');
    const text = Buffer.from(output.buffer, output.byteOffset, output.byteLength).toString('utf8').trimEnd();
    if (!text) throw invalid('Empty Skill response');
    return `${text}\n`;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** 只有一次审批。单条模式兼容一次只能处理一条的旧工具，整次动作使用共同的时间与输出预算。 */
export async function runExcelBatches(job: BatchJob) {
  const root = await mkdtemp(join(tmpdir(), 'aw-excel-skill-'));
  const timeout = AbortSignal.timeout(EXCEL_SCRIPT.actionTimeoutMs);
  const signal = AbortSignal.any([timeout, job.signal]);
  try {
    await cp(job.source, join(root, 'package'), { recursive: true });
    let bytes = 0,
      processed = 0;
    for (const batch of job.batches) {
      const body = await readFile(batch.input, 'utf8');
      const single = job.command.mode === 'single';
      const parts = single
        ? body
            .trimEnd()
            .split('\n')
            .map((line) => `${line}\n`)
        : [body];
      const lines: string[] = [];
      for (const input of parts) {
        signal.throwIfAborted();
        const output = await invoke(job, root, input, signal);
        bytes += Buffer.byteLength(output);
        if (bytes > EXCEL_SCRIPT.inputBytes) throw invalid('Skill output exceeds the total byte limit');
        checkExcelBatch(input, output, job.stopOnError);
        lines.push(output);
        processed += single ? 1 : batch.count;
        if (!single || processed % EXCEL_SCRIPT.sampleSize === 0 || processed === 1) job.progress(processed);
      }
      if (single && processed !== 1 && processed % EXCEL_SCRIPT.sampleSize !== 0) job.progress(processed);
      await writeFile(batch.output, lines.join(''), { flag: 'wx' });
    }
  } catch (error) {
    if (timeout.aborted) throw invalid('Skill batch timed out');
    if (job.signal.aborted) throw invalid('Skill batch cancelled');
    if (error instanceof AppError) throw error;
    throw invalid('Skill could not read or write the expected NDJSON files. Check its entry and data contract.');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
