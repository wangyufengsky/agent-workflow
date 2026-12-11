import { once } from 'node:events';
import { readFile, unlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as createTcpServer, type Socket } from 'node:net';
import { join } from 'node:path';
import {
  AttemptStatus,
  createTaskOp,
  type DeliverRequest,
  deliverTaskOp,
  ErrorCode,
  FUNCTIONAL_TEST_NODE,
  FUNCTIONAL_TEST_WORKFLOW_KEY,
  type FunctionalTestLaunch,
  functionalTestCaseSchema,
  functionalTestExecutionSchema,
  functionalTestReadOp,
  functionalTestRunSchema,
  getPreviewOp,
  getTaskOp,
  MCP_SESSION_ARG,
  McpToolName,
  PERF_OPTIMIZE_WORKFLOW_KEY,
  type PerformanceOptimizationInput,
  requestChangesOp,
  retryTaskOp,
  reverifyPerformanceOp,
  ServerEventType,
  skipNodeOp,
  startPreviewOp,
  startTaskOp,
  stopPreviewOp,
  TaskStatus,
  updateProjectOp,
} from '@aw/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';
import { callTool, connectMcp } from '../../../test/helpers/mcp.ts';
import { addProject, taskReaches, workflowId } from '../../../test/helpers/tasks.ts';
import { runGit } from '../git/index.ts';

const benchmark = `
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
const [, , counter, commitFlag, commit, roundFlag, roundText, outFlag, out] = process.argv;
const round = Number(roundText);
if (commitFlag !== '--commit' || roundFlag !== '--round' || outFlag !== '--out' || ![1, 2].includes(round)) process.exit(2);
const candidate = readFileSync('hot.txt', 'utf8').includes('candidate');
appendFileSync(counter, [commit, round].join(',') + '\\n');
writeFileSync(join(dirname(out), 'raw.log'), \`raw:\${commit}:\${round}\`);
writeFileSync(out, JSON.stringify({
  throughput: candidate ? 120 + round : 80 + round,
  p95: 20, p99: 40, errorRate: 0.01, rawFiles: ['raw.log'],
}));
process.exit(candidate ? 0 : 1);
`;

let app: TestApp;
beforeEach(async () => {
  app = await createTestApp();
});
afterEach(() => app.close());

async function projectFixture(files: Record<string, string> = {}) {
  const { project, repo } = await addProject(app, {
    files: { 'benchmark.mjs': benchmark, 'hot.txt': 'baseline\n', 'cold.txt': 'untouched\n', ...files },
    checkCommand:
      "node -e \"require('node:fs').appendFileSync(process.argv[1], 'checked\\n')\" '" +
      join(app.dataDir, 'checked.txt') +
      "'",
  });
  const counter = join(app.dataDir, 'rounds.txt');
  await app.call(updateProjectOp, { id: project.id, perfCommand: `node benchmark.mjs '${counter}'` });
  return { project, repo, counter };
}

function audit() {
  app.fake.enqueue(script().callTool(McpToolName.SubmitReview, { verdict: 'pass', summary: 'Verified behavior.' }), {
    agent: 'aw-reviewer',
  });
}

async function start(
  projectId: string,
  options: Partial<PerformanceOptimizationInput> = {},
  run = script().edit('hot.txt', 'candidate\n'),
) {
  app.fake.enqueue(run.callTool(McpToolName.SubmitResult, { summary: 'Implemented experiment.' }), {
    title: '实施优化实验',
  });
  const task = await app.call(createTaskOp, {
    projectId,
    workflowId: await workflowId(app, PERF_OPTIMIZE_WORKFLOW_KEY),
    requirement: 'Change one parameter',
    performanceOptimization: { rounds: 2, paths: ['hot.txt'], cases: [], ...options },
  });
  expect(task.status).toBe(201);
  return task.body.id;
}

const get = async (id: string) => (await app.call(getTaskOp, { id })).body;
const deliver = (id: string) => app.call(deliverTaskOp, { id, strategy: 'merge' } satisfies DeliverRequest);

it('measures the two commits twice, preserves each raw file and reports both threshold outcomes', async () => {
  const { project, counter } = await projectFixture();
  audit();
  const reviewed = taskReaches(app, TaskStatus.Review);
  const id = await start(project.id, { paths: ['hot.*'] });
  await reviewed;
  const task = await get(id);
  const report = task.result?.performanceOptimization;
  if (report === undefined) throw new Error('Missing performance result');
  expect(report.baseline.commit).toBe(task.git.baseCommit);
  expect(report.candidate.commit).not.toBe(task.git.baseCommit);
  expect(report.baseline.rounds.map(({ exitCode }) => exitCode)).toEqual([1, 1]);
  expect(report.candidate.rounds.map(({ exitCode }) => exitCode)).toEqual([0, 0]);
  expect(report.baseline.rounds.map(({ metrics }) => metrics.throughput)).toEqual([81, 82]);
  expect(report.candidate.rounds.map(({ metrics }) => metrics.throughput)).toEqual([121, 122]);
  for (const run of [report.baseline, report.candidate]) {
    for (const { archive, round } of run.rounds) {
      expect(await readFile(join(app.dataDir, 'runs', id, archive, 'raw.log'), 'utf8')).toBe(
        `raw:${run.commit}:${round}`,
      );
    }
  }
  expect(await readFile(counter, 'utf8')).toBe(
    `${report.baseline.commit},1\n${report.baseline.commit},2\n${report.candidate.commit},1\n${report.candidate.commit},2\n`,
  );
  expect(await readFile(join(app.dataDir, 'checked.txt'), 'utf8')).toBe('checked\nchecked\n');
  expect((await deliver(id)).status).toBe(200);
});

it('blocks an untracked file at the implementation node and rechecks after explicit scope expansion', async () => {
  const { project } = await projectFixture();
  const failed = taskReaches(app, TaskStatus.Failed);
  const id = await start(project.id, {}, script().edit('hot.txt', 'candidate\n').edit('added.txt', 'new\n'));
  await failed;
  expect((await get(id)).failure).toMatchObject({
    code: ErrorCode.DiffScopeExceeded,
    details: { outside: ['added.txt'] },
  });
  expect((await deliver(id)).status).not.toBe(200);
  audit();
  const reviewed = taskReaches(app, TaskStatus.Review);
  expect((await app.call(reverifyPerformanceOp, { id, paths: ['added.txt'] })).status).toBe(200);
  await reviewed;
  expect((await get(id)).performanceOptimization?.paths).toEqual(['hot.txt', 'added.txt']);
  expect((await deliver(id)).status).toBe(200);
});

it('rejects an out-of-scope destination, staged additions, deletions and untracked changes at delivery', async () => {
  const { project } = await projectFixture();
  audit();
  const reviewed = taskReaches(app, TaskStatus.Review);
  const id = await start(project.id);
  await reviewed;
  const directory = (await get(id)).git.worktreePath;
  if (directory === null) throw new Error('Missing worktree');
  await runGit(['mv', 'hot.txt', 'renamed.txt'], { cwd: directory });
  await runGit(['rm', 'cold.txt'], { cwd: directory });
  await writeFile(join(directory, 'added.txt'), 'new');
  await runGit(['add', 'added.txt'], { cwd: directory });
  await writeFile(join(directory, 'untracked.txt'), 'new too');
  const rejected = await deliver(id);
  expect(rejected.status).toBe(422);
  expect(rejected.body).toMatchObject({
    error: {
      code: ErrorCode.DiffScopeExceeded,
      details: { outside: expect.arrayContaining(['renamed.txt', 'cold.txt', 'added.txt', 'untracked.txt']) },
    },
  });
  await runGit(['restore', '--staged', '--worktree', 'hot.txt', 'cold.txt'], { cwd: directory });
  await runGit(['rm', '-f', 'added.txt', 'renamed.txt'], { cwd: directory });
  await runGit(['clean', '-f', '--', 'untracked.txt'], { cwd: directory });
  audit();
  const reviewedAgain = taskReaches(app, TaskStatus.Review);
  expect((await app.call(reverifyPerformanceOp, { id })).status).toBe(200);
  await reviewedAgain;
  expect((await deliver(id)).status).toBe(200);
});

it('requires measurements for the latest user commit and reuses the saved baseline', async () => {
  const { project, counter } = await projectFixture();
  audit();
  const reviewed = taskReaches(app, TaskStatus.Review);
  const id = await start(project.id);
  await reviewed;
  const first = await get(id);
  const directory = first.git.worktreePath;
  if (directory === null) throw new Error('Missing worktree');
  await writeFile(join(directory, 'hot.txt'), 'candidate v2');
  await runGit(['add', 'hot.txt'], { cwd: directory });
  await runGit(
    ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'Refine candidate'],
    { cwd: directory },
  );
  expect((await deliver(id)).status).toBe(409);
  audit();
  const reviewedAgain = taskReaches(app, TaskStatus.Review);
  expect((await app.call(reverifyPerformanceOp, { id })).status).toBe(200);
  await reviewedAgain;
  const second = await get(id);
  expect(second.result?.performanceOptimization?.baseline).toEqual(first.result?.performanceOptimization?.baseline);
  expect(second.result?.performanceOptimization?.candidate.commit).not.toBe(
    first.result?.performanceOptimization?.candidate.commit,
  );
  expect((await readFile(counter, 'utf8')).trim().split('\n')).toHaveLength(6);
  expect((await deliver(id)).status).toBe(200);
});

it('really executes the same saved functional case in each phase and blocks a candidate behavior regression', async () => {
  const requests: string[] = [];
  let businessStatus = 200;
  const endpoint = createServer((request, response) => {
    requests.push(request.url ?? '');
    response.writeHead(request.url === '/business' ? businessStatus : 200).end();
  });
  endpoint.listen(0, '127.0.0.1');
  await once(endpoint, 'listening');
  const address = endpoint.address();
  if (address === null || typeof address === 'string') throw new Error('Missing test address');
  const mcp = await connectMcp(app.mcpUrl, app.app.mcpToken);
  try {
    const { project } = await projectFixture();
    const source = await app.call(createTaskOp, {
      projectId: project.id,
      workflowId: await workflowId(app, FUNCTIONAL_TEST_WORKFLOW_KEY),
      requirement: 'Save the stable HTTP contract',
      functionalTest: { target: `http://127.0.0.1:${address.port}`, writes: [], caseAttachmentIds: [] },
      start: false,
    });
    expect(source.status).toBe(201);
    const sourceId = source.body.id;
    function phase(key: string) {
      app.fake.enqueue(script().hang());
      return waitForEvent(
        app.app.events,
        ServerEventType.AttemptUpdated,
        ({ attempt, nodeId, taskId }) =>
          taskId === sourceId &&
          attempt.status === AttemptStatus.Running &&
          app.app.services.tasks.detail(sourceId).nodes.some((node) => node.id === nodeId && node.key === key),
      );
    }
    async function send(step: ReturnType<typeof phase>, name: McpToolName, input: Record<string, unknown> = {}) {
      const { attempt } = await step;
      const session = app.app.services.attempts.get(attempt.id).opencodeSessionId;
      const { isError, body } = await callTool(mcp, name, { ...input, [MCP_SESSION_ARG]: session });
      expect(isError, JSON.stringify(body)).toBe(false);
      return body;
    }
    const author = phase(FUNCTIONAL_TEST_NODE.Author);
    await app.call(startTaskOp, { id: sourceId });
    const definition = functionalTestCaseSchema.parse(
      await send(author, McpToolName.TestCaseSave, {
        title: 'Business contract',
        requirement: 'Returns HTTP 200',
        steps: [
          {
            kind: 'http',
            title: 'Read contract',
            method: 'GET',
            path: '/business',
            assertions: [{ field: 'status', equals: 200, basis: 'Fixture contract' }],
          },
        ],
      }),
    );
    const untried = functionalTestCaseSchema.parse(
      await send(author, McpToolName.TestCaseSave, {
        title: 'Saved without a run',
        requirement: 'Returns HTTP 200',
        steps: [
          {
            kind: 'http',
            title: 'Read saved contract',
            method: 'GET',
            path: '/saved-only',
            assertions: [{ field: 'status', equals: 200, basis: 'Fixture contract' }],
          },
        ],
      }),
    );
    const environment = phase(FUNCTIONAL_TEST_NODE.Environment);
    await send(author, McpToolName.SubmitResult, { summary: 'Saved case' });
    const run = functionalTestRunSchema.parse(await send(environment, McpToolName.TestEnvironmentPrepare));
    const execute = phase(FUNCTIONAL_TEST_NODE.Execute);
    await send(environment, McpToolName.SubmitResult, { summary: 'Environment ready' });
    const execution = functionalTestExecutionSchema.parse(
      await send(execute, McpToolName.TestCaseRun, {
        runId: run.id,
        caseId: definition.id,
        version: definition.version,
        executionId: 'saved-case',
      }),
    );
    expect(execution.status).toBe('passed');
    const implementation = waitForEvent(app.app.events, ServerEventType.NodeUpdated, ({ node, taskId }) => {
      if (taskId === sourceId || node.key !== 'perf_implement' || node.status !== 'running') return false;
      businessStatus = 503;
      return true;
    });
    const failed = taskReaches(app, TaskStatus.Failed);
    expect(requests).not.toContain('/saved-only');
    const id = await start(project.id, {
      cases: [
        { taskId: sourceId, executionId: execution.id },
        { taskId: sourceId, caseId: untried.id, version: untried.version },
      ],
    });
    await implementation;
    await failed;
    const task = await get(id);
    const evidence = task.nodes.filter(({ key }) => key === 'perf_baseline' || key === 'perf_verify');
    expect(evidence.map(({ status }) => status)).toEqual(['done', 'failed']);
    const reports = evidence.map(({ id }) => app.app.services.tasks.node(task.id, id).result?.performanceRun);
    expect(
      reports.map((run) => run?.cases.map(({ caseId, version, status }) => ({ caseId, version, status }))),
    ).toEqual([
      [
        { caseId: definition.id, version: definition.version, status: 'passed' },
        { caseId: untried.id, version: untried.version, status: 'passed' },
      ],
      [
        { caseId: definition.id, version: definition.version, status: 'failed' },
        { caseId: untried.id, version: untried.version, status: 'passed' },
      ],
    ]);
    expect(requests.filter((path) => path === '/business')).toHaveLength(3);
    expect(requests.filter((path) => path === '/saved-only')).toHaveLength(2);
    expect((await deliver(id)).status).not.toBe(200);
    businessStatus = 200;
    audit();
    const reviewed = taskReaches(app, TaskStatus.Review);
    expect((await app.call(retryTaskOp, { id })).status).toBe(200);
    await reviewed;
    const previous = (await get(id)).result?.performanceOptimization?.candidate;
    if (previous === undefined) throw new Error('Missing successful candidate');
    expect(previous.cases[0]?.status).toBe('passed');

    businessStatus = 503;
    const failedAgain = taskReaches(app, TaskStatus.Failed);
    expect((await app.call(reverifyPerformanceOp, { id })).status).toBe(200);
    await failedAgain;
    const latest = (await get(id)).nodes.findLast(({ key }) => key.startsWith('perf_verify'));
    if (latest === undefined) throw new Error('Missing new verification');
    const second = app.app.services.tasks.node(id, latest.id).result?.performanceRun;
    expect(second?.commit).toBe(previous.commit);
    expect(second?.cases[0]?.status).toBe('failed');
    const skipped = await app.call(skipNodeOp, { id, nodeId: latest.id });
    expect(skipped.body).toMatchObject({ error: { code: ErrorCode.NodeNotEditable } });
    expect((await deliver(id)).status).not.toBe(200);
  } finally {
    await mcp.close();
    endpoint.close();
    await once(endpoint, 'close');
  }
});

it('stops and settles a live measurement during application shutdown', async () => {
  const endpoint = createTcpServer();
  const started = new Promise<Socket>((resolve) => endpoint.once('connection', resolve));
  endpoint.listen(0, '127.0.0.1');
  await once(endpoint, 'listening');
  const address = endpoint.address();
  if (address === null || typeof address === 'string') throw new Error('Missing cancellation fixture');
  let socket: Socket | undefined;
  try {
    const { project } = await addProject(app, {
      files: {
        'hang.mjs': `
import { connect, createServer } from 'node:net';
// Keep the benchmark alive after the PID handshake has closed normally.
createServer().listen(0, '127.0.0.1', () => {
  const socket = connect(Number(process.argv[2]), '127.0.0.1');
  socket.once('connect', () => socket.end(String(process.pid)));
});
`,
      },
    });
    await app.call(updateProjectOp, { id: project.id, perfCommand: `node hang.mjs ${address.port}` });
    const id = await start(project.id);
    const connection = await started;
    socket = connection;
    let reportedPid = '';
    connection.setEncoding('utf8');
    connection.on('data', (chunk: string) => {
      reportedPid += chunk;
    });
    await once(connection, 'close');
    const pid = Number(reportedPid);
    expect(Number.isSafeInteger(pid) && pid > 0).toBe(true);
    expect(process.kill(pid, 0)).toBe(true);
    const failedNode = waitForEvent(
      app.app.events,
      ServerEventType.NodeUpdated,
      ({ taskId, node }) => taskId === id && node.key === 'perf_baseline' && node.status === 'failed',
    );
    await Promise.all([app.app.close(), failedNode]);
    expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
    const replacement = await createTestApp({ dataDir: app.dataDir });
    app = replacement;
    const task = await get(id);
    expect(task.nodes.find(({ key }) => key === 'perf_baseline')?.status).toBe('failed');
  } finally {
    socket?.destroy();
    endpoint.close();
    await once(endpoint, 'close');
  }
});

it('checks the previous path of a genuine Git rename when only the destination is allowed', async () => {
  const { project } = await projectFixture();
  audit();
  const reviewed = taskReaches(app, TaskStatus.Review);
  const id = await start(project.id, { paths: ['hot.txt', 'moved.txt'] });
  await reviewed;
  const task = await get(id);
  const directory = task.git.worktreePath;
  const base = task.git.baseCommit;
  if (directory === null || base === null) throw new Error('Missing checkout');
  await runGit(['mv', 'cold.txt', 'moved.txt'], { cwd: directory });
  expect((await runGit(['diff', '--name-status', '-M', base], { cwd: directory })).stdout).toContain(
    'R100\tcold.txt\tmoved.txt',
  );
  const rejected = await deliver(id);
  expect(rejected.status).toBe(422);
  expect(rejected.body).toMatchObject({ error: { details: { outside: ['cold.txt'] } } });
  await runGit(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'Move fixture'], {
    cwd: directory,
  });
  audit();
  const reviewedAgain = taskReaches(app, TaskStatus.Review);
  expect((await app.call(reverifyPerformanceOp, { id, paths: ['cold.txt'] })).status).toBe(200);
  await reviewedAgain;
  expect((await deliver(id)).status).toBe(200);
});

it('does not expose the task-level diff scope as an editable custom workflow check', async () => {
  const response = await app.request({
    method: 'POST',
    url: '/workflows',
    payload: {
      key: 'custom_scope',
      name: 'Custom scope',
      planning: 'fixed',
      deliverable: 'code_changes',
      definition: {
        allowedRoles: ['developer'],
        checkpoints: { confirm_plan: false, accept_each_node: false },
        defaultAcceptance: { checks: [{ kind: 'diff_scope', paths: ['hot.*'] }], manual: false },
        template: {
          nodes: [{ key: 'work', title: 'Work', roleKey: 'developer', instructions: 'Work', dependsOn: [] }],
        },
      },
    },
  });
  expect(response.statusCode).toBe(400);
  expect(response.json()).toMatchObject({
    error: {
      code: ErrorCode.ValidationFailed,
      details: {
        issues: expect.arrayContaining([
          expect.objectContaining({ path: ['definition', 'defaultAcceptance', 'checks', 0, 'kind'] }),
        ]),
      },
    },
  });
});

it('excludes upstream files from scope during normal conflict resolution against the chosen target', async () => {
  const { project, repo } = await projectFixture();
  audit();
  const reviewed = taskReaches(app, TaskStatus.Review);
  const id = await start(project.id);
  await reviewed;
  const initial = await get(id);
  const cwd = initial.git.worktreePath;
  if (cwd === null) throw new Error('Missing checkout');

  const targetBranch = 'release-preview';
  await runGit(['switch', '-c', targetBranch], { cwd: repo.path });
  await writeFile(join(repo.path, 'hot.txt'), 'target change');
  await writeFile(join(repo.path, 'target-only.txt'), 'already on target');
  await runGit(['add', '-A'], { cwd: repo.path });
  await runGit(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'Advance target'], {
    cwd: repo.path,
  });
  const deliverToTarget = () => app.call(deliverTaskOp, { id, targetBranch, strategy: 'merge' });
  const conflict = await deliverToTarget();
  expect(conflict.status).toBe(200);
  expect(conflict.body.lastDelivery).toMatchObject({ status: 'conflict', targetBranch });

  app.fake.enqueue(
    script()
      .edit('hot.txt', 'candidate resolved')
      .edit('out-of-scope.txt', 'unexpected')
      .callTool(McpToolName.SubmitResult, { summary: 'Resolve the merge conflict.' }),
    { title: '解决合并冲突' },
  );
  const failed = taskReaches(app, TaskStatus.Failed);
  expect((await app.call(requestChangesOp, { id, reason: 'conflict' })).status).toBe(200);
  await failed;
  expect((await get(id)).failure).toMatchObject({
    code: ErrorCode.DiffScopeExceeded,
    details: { outside: ['out-of-scope.txt'] },
  });
  await unlink(join(cwd, 'out-of-scope.txt'));
  const resolved = taskReaches(app, TaskStatus.Review);
  expect((await app.call(reverifyPerformanceOp, { id })).status).toBe(200);
  await resolved;
  expect((await deliverToTarget()).status).toBe(409);

  audit();
  const reviewedAgain = taskReaches(app, TaskStatus.Review);
  expect((await app.call(reverifyPerformanceOp, { id })).status).toBe(200);
  await reviewedAgain;
  const result = (await get(id)).result;
  expect(result?.files.map(({ path }) => path)).toEqual(['hot.txt']);
  expect(result?.performanceOptimization?.baseline).toEqual(initial.result?.performanceOptimization?.baseline);
  expect(result?.performanceOptimization?.candidate.commit).not.toBe(
    initial.result?.performanceOptimization?.candidate.commit,
  );
  expect((await deliverToTarget()).status).toBe(200);
  expect(await readFile(join(repo.path, 'target-only.txt'), 'utf8')).toBe('already on target');
  expect(await readFile(join(repo.path, 'hot.txt'), 'utf8')).toBe('candidate resolved');
});

async function localPerformanceCase(projectId: string, launch?: FunctionalTestLaunch) {
  const source = await app.call(createTaskOp, {
    projectId,
    workflowId: await workflowId(app, FUNCTIONAL_TEST_WORKFLOW_KEY),
    requirement: 'Save a local service check',
    functionalTest: { target: '/', writes: [], caseAttachmentIds: [] },
    start: false,
  });
  expect(source.status).toBe(201);
  const sourceId = source.body.id;
  app.fake.enqueue(
    script()
      .callTool(McpToolName.TestCaseSave, {
        title: 'Local business endpoint',
        requirement: 'Returns HTTP 200',
        steps: [
          {
            kind: 'http',
            title: 'Read',
            method: 'GET',
            path: '/business',
            assertions: [{ field: 'status', equals: 200, basis: 'Fixture contract' }],
          },
        ],
      })
      .callTool(McpToolName.SubmitResult, { summary: 'Saved local case' }),
    { title: '编写案例' },
  );
  const environment = waitForEvent(
    app.app.events,
    ServerEventType.AttemptUpdated,
    ({ attempt, nodeId, taskId }) =>
      taskId === sourceId &&
      attempt.status === AttemptStatus.Running &&
      app.app.services.tasks
        .detail(sourceId)
        .nodes.some((node) => node.id === nodeId && node.key === FUNCTIONAL_TEST_NODE.Environment),
  );
  app.fake.enqueue(script().hang(), { title: '准备环境' });
  await app.call(startTaskOp, { id: sourceId });
  const { attempt } = await environment;
  if (launch !== undefined) {
    const mcp = await connectMcp(app.mcpUrl, app.app.mcpToken);
    try {
      const session = app.app.services.attempts.get(attempt.id).opencodeSessionId;
      const prepared = await callTool(mcp, McpToolName.TestEnvironmentPrepare, {
        [MCP_SESSION_ARG]: session,
        launch,
      });
      expect(prepared.isError, JSON.stringify(prepared.body)).toBe(false);
      const { environment } = functionalTestRunSchema.parse(prepared.body);
      expect(environment.ready, JSON.stringify(environment)).toBe(true);
    } finally {
      await mcp.close();
    }
  }
  const saved = (await app.call(functionalTestReadOp, { taskId: sourceId })).body.cases[0];
  if (saved === undefined) throw new Error('Missing saved local case');
  return { taskId: sourceId, caseId: saved.id, version: saved.version };
}

it('starts the same local service configuration for the baseline and the changed candidate', async () => {
  const requests = join(app.dataDir, 'local-business.txt');
  const { project } = await projectFixture({
    'package.json': JSON.stringify({ name: 'fixture', scripts: { dev: 'node server.mjs' } }),
    'server.mjs': `
      import { createServer } from 'node:http';
      import { appendFileSync, readFileSync } from 'node:fs';
      createServer((request, response) => {
        if (request.url === '/business') appendFileSync(${JSON.stringify(requests)}, readFileSync('hot.txt'));
        response.writeHead(200).end('ok');
      }).listen(Number(process.env.PORT), '127.0.0.1');
    `,
  });
  const selection = await localPerformanceCase(project.id, {
    directory: '.',
    source: 'package.json',
    script: 'dev',
    readyPath: '/',
  });
  audit();
  const outcome = waitForEvent(
    app.app.events,
    ServerEventType.TaskUpdated,
    ({ id, status }) => id !== selection.taskId && (status === TaskStatus.Review || status === TaskStatus.Failed),
  );
  const id = await start(project.id, { cases: [selection] });
  await outcome;
  const task = await get(id);
  expect(task.status, JSON.stringify(task.failure)).toBe(TaskStatus.Review);
  const result = task.result?.performanceOptimization;
  if (result === undefined) throw new Error('Missing performance result');
  expect(result.baseline.commit).toBe(task.git.baseCommit);
  expect(result.candidate.commit).not.toBe(task.git.baseCommit);
  expect(result.baseline.cases[0]?.status).toBe('passed');
  expect(result.candidate.cases[0]?.status).toBe('passed');
  expect(await readFile(requests, 'utf8')).toBe('baseline\ncandidate\n');
});

it('does not test a changed candidate through a manually started default preview', async () => {
  const requests = join(app.dataDir, 'default-preview-business.txt');
  const { project } = await projectFixture({
    'server.mjs': `
      import { createServer } from 'node:http';
      import { appendFileSync, readFileSync } from 'node:fs';
      const variant = readFileSync('hot.txt', 'utf8');
      createServer((request, response) => {
        if (request.url === '/business') appendFileSync(${JSON.stringify(requests)}, variant);
        response.writeHead(request.url === '/business' && variant.startsWith('candidate') ? 503 : 200).end(variant);
      }).listen(Number(process.env.PORT), '127.0.0.1');
    `,
  });
  const configured = await app.call(updateProjectOp, {
    id: project.id,
    preview: { command: 'node server.mjs', setupCommand: null, readyPath: '/', pages: ['/'], extraOrigins: [] },
  });
  expect(configured.status).toBe(200);
  const selection = await localPerformanceCase(project.id);
  const implementation = waitForEvent(
    app.app.events,
    ServerEventType.AttemptUpdated,
    ({ attempt, nodeId, taskId }) =>
      taskId !== null &&
      attempt.status === AttemptStatus.Running &&
      app.app.services.tasks.detail(taskId).nodes.some((node) => node.id === nodeId && node.key === 'perf_implement'),
  );
  const id = await start(project.id, { cases: [selection] }, script().hang());
  const { attempt } = await implementation;
  const preview = await app.call(startPreviewOp, { taskId: id });
  expect(preview.status).toBe(200);
  if (preview.body.url === null) throw new Error('Manual preview did not start');
  expect(await (await fetch(preview.body.url)).text()).toBe('baseline\n');
  const directory = (await get(id)).git.worktreePath;
  if (directory === null) throw new Error('Missing worktree');
  await writeFile(join(directory, 'hot.txt'), 'candidate\n');
  audit();
  const outcome = waitForEvent(
    app.app.events,
    ServerEventType.TaskUpdated,
    (task) => task.id === id && (task.status === TaskStatus.Review || task.status === TaskStatus.Failed),
  );
  const mcp = await connectMcp(app.mcpUrl, app.app.mcpToken);
  try {
    const { opencodeSessionId } = app.app.services.attempts.get(attempt.id);
    const submitted = await callTool(mcp, McpToolName.SubmitResult, {
      [MCP_SESSION_ARG]: opencodeSessionId,
      summary: 'Changed service behavior',
    });
    expect(submitted.isError, JSON.stringify(submitted.body)).toBe(false);
  } finally {
    await mcp.close();
  }
  await outcome;
  const observations = await readFile(requests, 'utf8');
  const blocked = await get(id);
  expect(blocked.status, observations).toBe(TaskStatus.Failed);
  const verify = blocked.nodes.find(({ key }) => key === 'perf_verify');
  if (verify === undefined) throw new Error('Missing verify step');
  const blockedAttempt = app.app.services.tasks.node(id, verify.id).attempts.at(-1);
  expect(blockedAttempt?.error?.code).toBe(ErrorCode.PerformancePreviewActive);
  expect(observations).toBe('baseline\n');
  expect((await app.call(getPreviewOp, { taskId: id })).body.url).toBe(preview.body.url);

  expect((await app.call(stopPreviewOp, { taskId: id })).status).toBe(200);
  const failed = taskReaches(app, TaskStatus.Failed);
  expect((await app.call(retryTaskOp, { id })).status).toBe(200);
  await failed;
  expect(await readFile(requests, 'utf8')).toBe('baseline\ncandidate\n');
  const checked = app.app.services.tasks.node(id, verify.id).result?.performanceRun;
  expect(checked?.cases[0]?.status).toBe('failed');
});
