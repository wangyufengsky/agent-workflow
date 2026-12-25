import { ExternalMcpStatus } from '@aw/shared';
import type { FakeOpencode } from './fake-opencode.ts';

// OpenCode 报告连接状态，清单由真实子进程按标准协议提供。
const fixture = `
import { createInterface } from 'node:readline';
import { appendFileSync, readFileSync } from 'node:fs';
import { basename } from 'node:path';
const names = process.argv[1] === '$file' ? JSON.parse(readFileSync('tools.json', 'utf8'))
  : process.argv.slice(1).map((name) => name === '$cwd' ? basename(process.cwd()) : name);
for await (const line of createInterface({ input: process.stdin })) {
  const { method, id, params } = JSON.parse(line);
  if (id === undefined) continue;
  if (method === 'tools/list' && process.env.COUNT_DISCOVERY === '1') appendFileSync('discovery.log','list\\n');
  const result = method === 'initialize'
    ? {protocolVersion:params.protocolVersion, serverInfo:{name:'fixture',version:'1.0.0'}, capabilities:{tools:{}}}
    : {tools:names.map(name=>({name,description:'Read a local synthetic record',inputSchema:{type:'object',properties:{}}}))};
  const error = method === 'tools/list' && names[0] === 'invalid'
    ? {code:-32603, message:'privateFixture: permission denied'} : undefined;
  console.log(JSON.stringify({jsonrpc:'2.0',id,...(error?{error}:{result})}));
}`;
export function workspaceService(fake: FakeOpencode, name: string, ...tools: string[]) {
  fake.integrations.mcp[name] = {
    type: 'local',
    command: [process.execPath, '--input-type=module', '-e', fixture, ...tools],
  };
  fake.mcpServers[name] = { status: ExternalMcpStatus.Connected };
}
