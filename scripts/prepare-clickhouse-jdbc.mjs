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
// The bridge's comments are UTF-8; -encoding keeps javac from falling back to the platform default
// (GBK on Chinese Windows), which fails on non-ASCII characters.
execFileSync(
  javac,
  ['-source', '8', '-target', '8', '-encoding', 'UTF-8', '-d', output, join(source, 'ClickHouseBridge.java')],
  {
    stdio: 'inherit',
    windowsHide: true,
  },
);
