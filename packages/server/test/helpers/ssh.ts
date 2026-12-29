import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { SshAuthKind, type SshConfig } from '@aw/shared';
import { startContainer } from './db-containers.ts';

const run = promisify(execFile);
export const SSH_IMAGE = 'aw-test-sshd:3.23';

/** 每次启动一台临时 Linux，只在回环地址暴露动态端口，所有文件留在容器内。 */
export async function startSsh(options: { sftp?: boolean | 'direct'; publicKey?: string } = {}) {
  const password = randomUUID();
  const { id, port, stop } = await startContainer({
    image: SSH_IMAGE,
    port: 22,
    ready: { log: /Server listening/ },
    env: {
      TEST_PASSWORD: password,
      TEST_PUBLIC_KEY: options.publicKey ?? '',
      TEST_SFTP: options.sftp === false ? 'no' : options.sftp === 'direct' ? 'direct' : 'yes',
    },
  });
  const exec = async (...args: string[]) => (await run('docker', ['exec', id, ...args])).stdout;
  const fingerprint = async () => (await exec('ssh-keygen', '-lf', '/tmp/hostkey.pub')).trim().split(' ')[1];
  const config: SshConfig = {
    name: '发布验证',
    environment: 'SIT',
    host: '127.0.0.1',
    username: 'aw',
    port,
    authKind: SshAuthKind.Password,
    keyPath: '',
    initialDirectory: "/home/aw/发布 ' 服务",
    projectIds: [],
    notes: '本地临时 Linux',
  };
  return { config, password, id, exec, stop, fingerprint };
}
