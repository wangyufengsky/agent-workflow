import { join } from 'node:path';
import { ACCEPTANCE_COMMAND_TIMEOUT_MS, AppError, ErrorCode } from '@aw/shared';
import { execa } from 'execa';
import { host } from '../../core/platform.ts';

export const JFR_TEXT_FILE = 'jfr.txt';

const signature = Buffer.from([0x46, 0x4c, 0x52, 0x00]);
export const isJfr = (bytes: Buffer): boolean => bytes.subarray(0, signature.length).equals(signature);

export async function printJfr(original: string, text: string, env: NodeJS.ProcessEnv): Promise<void> {
  const javaHome = host.envValue(env, 'JAVA_HOME');
  const dirs = javaHome === undefined ? host.pathDirs(env) : [join(javaHome, 'bin'), ...host.pathDirs(env)];
  const jfr = host.findExecutable('jfr', dirs);
  if (jfr === undefined) throw new AppError(ErrorCode.PerformanceDiagnosisFailed, 'JDK jfr tool not found');
  try {
    await execa(jfr, ['print', original], {
      env,
      extendEnv: false,
      stdout: { file: text },
      timeout: ACCEPTANCE_COMMAND_TIMEOUT_MS,
    });
  } catch (error) {
    throw new AppError(ErrorCode.PerformanceDiagnosisFailed, 'JDK could not print the recording', {
      reason: error instanceof Error ? error.message : String(error),
    });
  }
}
