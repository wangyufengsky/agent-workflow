import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import artifacts from '../packages/server/jdbc/artifacts.json' with { type: 'json' };

const source = fileURLToPath(new URL('../packages/server/jdbc/', import.meta.url));
const output = join(source, 'build');
await mkdir(output, { recursive: true });
// SLF4J 随桥接类发布。构建时复用校验通过的文件，应用运行时无需联网。
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
for (const artifact of artifacts.dependencies) {
  const file = join(output, basename(artifact.path));
  const cached = await readFile(file).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (cached && sha256(cached) === artifact.sha256) continue;
  const response = await fetch(`https://repo.maven.apache.org/maven2/${artifact.path}`, {
    signal: AbortSignal.timeout(60_000),
  });
  if (!response.ok) throw new Error(`Could not download ${artifact.path}: HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (sha256(bytes) !== artifact.sha256) throw new Error(`SHA-256 mismatch for ${artifact.path}`);
  await writeFile(file, bytes);
}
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
