import { readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import {
  AssistantPage,
  changeWorkspaceMcpOp,
  DevelopmentRole,
  openDevelopmentConversationOp,
  ServerEventType,
  sendAssistantMessageOp,
  trustDevelopmentProjectOp,
  updateSettingsOp,
  workspaceDiagnosticsOp,
  workspaceToolsOp,
} from '@aw/shared';
import { expect, it } from 'vitest';
import { z } from 'zod';
import { createTestApp } from '../../../test/helpers/app.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { diagnosticServer } from '../../../test/helpers/language-server.ts';
import { addProject } from '../../../test/helpers/tasks.ts';

const stdio = String.raw`
import {createInterface} from 'node:readline';
import {appendFileSync} from 'node:fs';
appendFileSync(process.argv[2]+'.launches',String(Boolean(process.env.OPENCODE_CONFIG_CONTENT?.includes('Bearer ')))+'\n');
for await(const line of createInterface({input:process.stdin})){
 const {method,id,params}=JSON.parse(line);
 if(id===undefined)continue;
 let result={};
 if(method==='initialize')result={protocolVersion:params.protocolVersion,serverInfo:{name:'sample',version:'1.0.0'},capabilities:{tools:{}}};
 if(method==='tools/list')result={tools:[{name:'inspect',description:'Return a synthetic marker',inputSchema:{type:'object',properties:{}}}]};
 if(method==='tools/call'){appendFileSync(process.argv[2],params.name+'\n');result={content:[{type:'text',text:'INSPECTED_LOCAL'}]}}
 console.log(JSON.stringify({jsonrpc:'2.0',id,result}));
}
`;
const request = z.object({
  tools: z.array(z.object({ function: z.object({ name: z.string() }) })).optional(),
  messages: z.array(z.object({ role: z.string(), content: z.unknown() })),
});
it('@opencode 同目录的真实 MCP 调用按会话可见，物理连接独立', async () => {
  const app = await createTestApp({ realOpencode: true });
  const { repo, project } = await addProject(app, {
    files: { 'fixture.mjs': stdio, 'language.mjs': diagnosticServer, 'source.ts': 'one\ntwo\n   broken\n' },
  });
  const directory = repo.path;
  const names: string[][] = [];
  const replies: string[] = [];
  const model = createServer(async (req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    for await (const chunk of req) raw += chunk;
    const body = request.parse(JSON.parse(raw));
    const last = body.messages.at(-1);
    const tools = body.tools?.map((t) => t.function.name) ?? [];
    const marker = last?.role === 'user' && JSON.stringify(last.content).includes('TEST_EXTERNAL');
    if (marker && tools.length) names.push(tools);
    if (last?.role === 'tool') replies.push(JSON.stringify(last.content));
    const use = marker && tools.includes('sample_inspect');
    const delta = use
      ? {
          role: 'assistant',
          tool_calls: [
            { index: 0, id: 'sample-call', type: 'function', function: { name: 'sample_inspect', arguments: '{}' } },
          ],
        }
      : { role: 'assistant', content: 'done' };
    const base = { id: 'chatcmpl-mcp', created: 0, model: 'sample', object: 'chat.completion.chunk' };
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const [data, finish] of [
      [delta, null],
      [{}, use ? 'tool_calls' : 'stop'],
    ])
      res.write(
        'data: ' + JSON.stringify({ ...base, choices: [{ index: 0, delta: data, finish_reason: finish }] }) + '\n\n',
      );
    res.end('data: [DONE]\n\n');
  });
  await new Promise<void>((resolve) => model.listen(0, '127.0.0.1', resolve));
  const address = model.address();
  if (!address || typeof address === 'string') throw new Error('Expected scripted model');
  const calls = join(directory, 'calls.txt');
  const providerId = 'aw-collaboration';
  const config = join(directory, 'opencode.json');
  await writeFile(
    config,
    JSON.stringify({
      provider: {
        [providerId]: {
          npm: '@ai-sdk/openai-compatible',
          options: { apiKey: 'unused', baseURL: 'http://127.0.0.1:' + address.port + '/v1' },
          models: { sample: { name: 'Sample', tool_call: true } },
        },
      },
      lsp: {
        fixture: { command: [process.execPath, join(directory, 'language.mjs'), 'offline'], extensions: ['.ts'] },
      },
      mcp: {
        sample: { type: 'local', command: [process.execPath, join(directory, 'fixture.mjs'), calls] },
        broken: { type: 'local', command: [process.execPath, '--invalid-fixture-option'] },
      },
    }),
  );
  const projectId = project.id;
  try {
    await app.call(updateSettingsOp, { 'network.offline': true });
    await app.app.start(app.port);
    const api = app.app.services.opencode;
    const sdk = app.app.services.runtime.sdk();
    const open = async () =>
      (
        await app.call(openDevelopmentConversationOp, {
          projectId,
          kind: 'direct',
          agentId: DevelopmentRole.Build,
          modelPreference: { model: providerId + '/sample', variant: null },
        })
      ).body.id;
    const a = await open();
    const b = await open();
    expect((await app.call(workspaceToolsOp, { id: a })).status).toBe(409);
    await app.call(trustDevelopmentProjectOp, { projectId, trusted: true });
    const tools = await app.call(workspaceToolsOp, { id: a });
    expect(tools.status).toBe(200);
    expect(tools.body.shared.map((c) => c.id)).toContain(b);
    expect(tools.body.servers.find((server) => server.name === 'broken')).toMatchObject({
      status: 'failed',
      error: expect.any(String),
    });
    expect(tools.body.languages).toContainEqual(expect.objectContaining({ id: 'fixture', status: 'configured' }));
    expect(JSON.stringify(tools.body)).not.toContain('Bearer ');
    const diagnostics = async () => (await app.call(workspaceDiagnosticsOp, { id: a, paths: ['source.ts'] })).body;
    expect(await diagnostics()).toMatchObject({
      reports: [{ server: 'fixture', path: 'source.ts', items: [{ line: 3, column: 4, severity: 'error' }] }],
    });
    await writeFile(join(directory, 'source.ts'), 'one\ntwo\n   fixed\n');
    expect(await diagnostics()).toEqual({ reports: [{ server: 'fixture', path: 'source.ts', items: [] }] });
    const ask = async (id: string) => {
      const sent = await app.call(sendAssistantMessageOp, {
        id,
        text: 'TEST_EXTERNAL',
        context: { page: AssistantPage.Home, params: {} },
      });
      expect(sent.status).toBe(200);
      const current = app.app.services.assistant.get(id);
      const finished = current.busy
        ? await waitForEvent(app.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && !c.busy)
        : current;
      expect(finished.usage.latest?.status).toBe('completed');
    };
    const change = async (id: string, action: 'inspect' | 'enable' | 'disable' | 'connect' | 'disconnect') => {
      const response = await app.call(changeWorkspaceMcpOp, { id, name: 'sample', action });
      expect(response.status).toBe(200);
      return response.body.servers.find((server) => server.name === 'sample');
    };
    expect(await change(a, 'inspect')).toMatchObject({ tools: ['inspect'], enabled: false });
    expect(await change(a, 'enable')).toMatchObject({ enabled: true });
    const ids = await sdk.tool.ids({ directory }, { throwOnError: true });
    const catalog = await sdk.tool.list({ directory, provider: providerId, model: 'sample' }, { throwOnError: true });
    expect(ids.data).not.toContain('sample_inspect');
    expect(catalog.data.map((x) => x.id)).not.toContain('sample_inspect');
    expect((await api.mcpStatus(directory)).sample?.status).toBe('connected');
    await ask(a);
    await ask(b);
    expect(await change(a, 'disable')).toMatchObject({ enabled: false });
    expect(await change(b, 'enable')).toMatchObject({ enabled: true });
    await ask(a);
    await ask(b);
    const integrations = await api.workspaceIntegrations(directory);
    expect(integrations.mcp.sample).toMatchObject({ type: 'local' });
    expect(await change(a, 'disconnect')).toMatchObject({ status: 'disabled' });
    expect((await api.mcpStatus(directory)).sample).toEqual({ status: 'disabled' });
    expect(await change(b, 'connect')).toMatchObject({ status: 'connected' });
    expect(await readFile(calls + '.launches', 'utf8')).toBe('false\nfalse\nfalse\n');
    expect(names.map((items) => items.filter((n) => n.includes('sample')))).toEqual([
      ['sample_inspect'],
      [],
      [],
      ['sample_inspect'],
    ]);
    expect(replies).toEqual([JSON.stringify('INSPECTED_LOCAL'), JSON.stringify('INSPECTED_LOCAL')]);
    expect(await readFile(calls, 'utf8')).toBe('inspect\ninspect\n');
  } finally {
    await app.close();
    model.closeAllConnections();
    model.close();
  }
});
