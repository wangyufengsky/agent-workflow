import { execFileSync } from 'node:child_process';
import { expect, it } from 'vitest';
import { DB_IMAGE, startContainer } from './db-containers.ts';

function docker(...args: string[]) {
  return execFileSync('docker', args, { encoding: 'utf8' }).trim().split(/\r?\n/);
}

it.each(['正常停止', '初始化失败'])('%s 时清除本次容器及其匿名卷', async (scenario) => {
  let containerId = '';
  let volume = '';
  const starting = startContainer({
    image: DB_IMAGE.mysql,
    env: {},
    port: 3306,
    // 使用镜像自带的数据卷，无需等待整个数据库启动。
    command: ['sh', '-c', 'echo ready && exec tail -f /dev/null'],
    ready: { log: /ready/ },
    async initialize({ id }) {
      containerId = id;
      volume = docker('inspect', '--format', '{{(index .Mounts 0).Name}}', id).join('');
      if (scenario === '初始化失败') throw new Error('initialization failed');
    },
  });
  if (scenario === '初始化失败') await expect(starting).rejects.toThrow('initialization failed');
  else await (await starting).stop();

  expect(volume).toMatch(/^[a-f0-9]{64}$/);
  expect(docker('ps', '-aq', '--no-trunc')).not.toContain(containerId);
  expect(docker('volume', 'ls', '-q')).not.toContain(volume);
});
