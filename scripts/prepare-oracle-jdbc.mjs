import { execFileSync } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const source = fileURLToPath(new URL('../packages/server/jdbc/', import.meta.url));
const output = join(source, 'build');
await mkdir(output, { recursive: true });
const javac = process.env.JAVA_HOME
  ? join(process.env.JAVA_HOME, 'bin', process.platform === 'win32' ? 'javac.exe' : 'javac')
  : 'javac';
// JDK 9+ supports --release 8 to enforce Java 8 library APIs, not just bytecode version.
const versionOutput = execFileSync(javac, ['-version'], {
  encoding: 'utf8',
  stdio: ['ignore', 'pipe', 'pipe'],
  windowsHide: true,
});
const major = Number(/(?:javac\s+)(?:1\.)?(\d+)/.exec(versionOutput)?.[1] ?? 0);
const targetFlags = major >= 9 ? ['--release', '8'] : ['-source', '8', '-target', '8'];
// The bridge's comments are UTF-8; -encoding keeps javac from falling back to the platform default
// (GBK on Chinese Windows), which fails on non-ASCII characters.
execFileSync(javac, [...targetFlags, '-encoding', 'UTF-8', '-d', output, join(source, 'OracleBridge.java')], {
  stdio: 'inherit',
  windowsHide: true,
});
