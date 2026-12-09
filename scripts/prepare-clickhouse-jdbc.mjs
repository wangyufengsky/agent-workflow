import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const source = fileURLToPath(new URL('../packages/server/jdbc/', import.meta.url));
const output = join(source, 'build');
const artifacts = [
  [
    'com/clickhouse/clickhouse-jdbc/0.9.8/clickhouse-jdbc-0.9.8-all.jar',
    'clickhouse-jdbc-all-0.9.8.jar',
    '9dbe9fd70388b67429be7942f53b7984a4b71fd0f2f727f17339f20e27ecf564',
  ],
  [
    'org/slf4j/slf4j-api/2.0.17/slf4j-api-2.0.17.jar',
    'slf4j-api-2.0.17.jar',
    '7b751d952061954d5abfed7181c1f645d336091b679891591d63329c622eb832',
  ],
  [
    'org/slf4j/slf4j-nop/2.0.17/slf4j-nop-2.0.17.jar',
    'slf4j-nop-2.0.17.jar',
    '3716f83649ec66161a2edefd4f49df34d1dd1c51cdcf941996c6987260f0a829',
  ],
];
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
await mkdir(output, { recursive: true });
for (const [artifact, name, expected] of artifacts) {
  const file = join(output, name);
  const cached = await readFile(file).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (cached && sha256(cached) === expected) continue;
  const response = await fetch(`https://repo.maven.apache.org/maven2/${artifact}`, {
    signal: AbortSignal.timeout(60_000),
  });
  if (!response.ok) throw new Error(`Could not download ${name}: HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (sha256(bytes) !== expected) throw new Error(`SHA-256 mismatch for ${name}`);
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
