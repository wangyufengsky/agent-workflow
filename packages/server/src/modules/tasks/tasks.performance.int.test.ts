import { once } from 'node:events';
import { readdir, readFile } from 'node:fs/promises';
import { createServer, type Socket } from 'node:net';
import { join } from 'node:path';
import {
  ATTACHMENT_NAME_HEADER,
  attachmentSchema,
  createTaskOp,
  ErrorCode,
  getRequirementsOp,
  getTaskOp,
  McpToolName,
  PERF_DIAGNOSE_WORKFLOW_KEY,
  replaceRequirementsOp,
  requestChangesOp,
  reverifyRequirementsOp,
  TaskStatus,
  updateProjectOp,
} from '@aw/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { addProject, taskReaches, workflowId } from '../../../test/helpers/tasks.ts';
import { runGit } from '../git/index.ts';

const performanceDiagnosis = {
  candidates: [
    { cause: 'Pool saturation', evidence: ['p99 and queue depth rose together'], alternatives: ['A GC pause'] },
  ],
  additionalData: ['Connection pool wait time'],
  experiments: ['Compare one larger pool under an identical workload'],
};

const benchmark = `
import { appendFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
if (process.env.AW_C1_BENCH_FIXTURE !== 'app-tool-env') process.exit(2);
const [, , counter, commitFlag, commit, roundFlag, round, outFlag, out] = process.argv;
if (commitFlag !== '--commit' || !/^[a-f0-9]{40}$/.test(commit) || roundFlag !== '--round' || round !== '1' || outFlag !== '--out') process.exit(2);
appendFileSync(counter, 'run\\n');
writeFileSync(join(dirname(out), 'raw.log'), Buffer.from([0, 255, 42]));
writeFileSync(out, JSON.stringify({ throughput: 100, p95: 80, p99: 150, errorRate: 0.02, backlogAfterDrain: 1, rawFiles: ['raw.log'] }));
process.exit(1);
`;

let app: TestApp;
beforeEach(async () => {
  app = await createTestApp({ env: { ...process.env, AW_C1_BENCH_FIXTURE: 'app-tool-env' } });
});
afterEach(() => app.close());

async function start(projectId: string, attachmentIds?: string[]) {
  const { body, status } = await app.call(createTaskOp, {
    projectId,
    workflowId: await workflowId(app, PERF_DIAGNOSE_WORKFLOW_KEY),
    requirement: 'Find the latency bottleneck',
    ...(attachmentIds === undefined ? {} : { attachmentIds }),
  });
  expect(status).toBe(201);
  return body.id;
}

function submitDiagnosis() {
  app.fake.enqueue(
    script()
      .callTool(McpToolName.GetSubmissionGuide)
      .callTool(McpToolName.SubmitResult, { summary: 'Investigate saturation', performanceDiagnosis }),
    {
      title: '诊断性能瓶颈',
    },
  );
}

async function expectReport(id: string, repoPath: string, diagnosis = performanceDiagnosis) {
  const { body } = await app.call(getTaskOp, { id });
  expect(body.result).toMatchObject({ performanceDiagnosis: diagnosis, filesChanged: 0 });
  const directory = body.git.worktreePath;
  if (directory === null) throw new Error('Missing the diagnosis worktree');
  for (const cwd of [repoPath, directory]) {
    expect((await runGit(['status', '--porcelain'], { cwd })).stdout).toBe('');
    expect((await runGit(['rev-parse', 'HEAD'], { cwd })).stdout.trim()).toBe(body.git.baseCommit);
  }
  return body;
}

describe('性能诊断', () => {
  it('压测切换到同一提交的另一分支时，不登记指标或启动诊断', async () => {
    const { project, repo } = await addProject(app, { files: { 'benchmark.mjs': benchmark } });
    const counter = join(app.dataDir, 'benchmark-count.txt');
    await app.call(updateProjectOp, {
      id: project.id,
      perfCommand: `git switch -c unrelated && node benchmark.mjs '${counter}'`,
    });
    const failed = taskReaches(app, TaskStatus.Failed);
    const id = await start(project.id);
    await failed;
    const { body } = await app.call(getTaskOp, { id });
    expect(body).toMatchObject({
      failedPhase: 'preparing',
      failure: { code: ErrorCode.AssistantWorkspaceUnavailable },
      attachments: [],
    });
    expect(await repo.git('rev-parse', 'unrelated')).toBe(await repo.git('rev-parse', 'HEAD'));
    expect(await readFile(counter, 'utf8')).toBe('run\n');
    expect(app.fake.prompts).toHaveLength(0);
  });

  it('分析 GC 日志附件并保存报告，有附件时不执行压测', async () => {
    const { project, repo } = await addProject(app);
    await app.call(updateProjectOp, { id: project.id, perfCommand: 'this-command-must-not-run' });
    const upload = await app.request({
      method: 'POST',
      url: '/attachments',
      headers: { 'content-type': 'application/octet-stream', [ATTACHMENT_NAME_HEADER]: 'gc.log' },
      payload: '[2.740s][info][gc] GC(7) Pause Young 40.250ms',
    });
    expect(upload.statusCode).toBe(201);
    submitDiagnosis();
    const reviewed = taskReaches(app, TaskStatus.Review);
    const id = await start(project.id, [attachmentSchema.parse(upload.json()).id]);
    await reviewed;
    await expectReport(id, repo.path);
    expect(app.fake.prompts.some(({ text }) => text.includes('GC(7) Pause Young 40.250ms'))).toBe(true);
  });

  it('单轮压测归档原始文件，查看和只读修订报告沿用本轮指标', async () => {
    const { project, repo } = await addProject(app, { files: { 'benchmark.mjs': benchmark } });
    const counter = join(app.dataDir, 'benchmark-count.txt');
    await app.call(updateProjectOp, { id: project.id, perfCommand: `node benchmark.mjs '${counter}'` });
    submitDiagnosis();
    const reviewed = taskReaches(app, TaskStatus.Review);
    const id = await start(project.id);
    await reviewed;
    const report = await expectReport(id, repo.path);
    expect(report.attachments.map(({ name }) => name)).toEqual(['metrics.json']);
    expect(
      app.fake.prompts.some(({ text }) => text.includes('"reachedThreshold": false') && text.includes('"p99": 150')),
    ).toBe(true);
    const root = join(app.dataDir, 'runs', id);
    const archives = (await readdir(root)).filter((name) => name.startsWith('perf-diagnose-'));
    expect(archives).toHaveLength(1);
    const [archive] = archives;
    if (archive === undefined) throw new Error('Missing the performance archive');
    expect(await readFile(join(root, archive, 'raw.log'))).toEqual(Buffer.from([0, 255, 42]));
    const checklist = await app.call(replaceRequirementsOp, {
      id,
      items: [
        {
          title: '核对本机基线',
          expected: 'Node 可运行',
          verification: { kind: 'command', command: 'node --version' },
        },
      ],
    });
    expect(checklist.status).toBe(200);
    app.fake.enqueue(
      script()
        .callTool(McpToolName.GetSubmissionGuide)
        .callTool(McpToolName.SubmitResult, { summary: 'Node checked.' }),
      {
        title: '核验验收清单',
      },
    );

    const revisedDiagnosis = { ...performanceDiagnosis, additionalData: ['Recent GC and CPU measurements'] };
    app.fake.enqueue(
      script()
        .callTool(McpToolName.GetTaskContext)
        .callTool(McpToolName.SubmitResult, { summary: 'Missing diagnosis' })
        .callTool(McpToolName.GetSubmissionGuide)
        .callTool(McpToolName.SubmitResult, {
          summary: 'Add a GC hypothesis',
          performanceDiagnosis: revisedDiagnosis,
        }),
      { title: '按反馈修改' },
    );
    const revised = taskReaches(app, TaskStatus.Review);
    expect(
      (await app.call(requestChangesOp, { id, reason: 'user', feedback: 'Consider GC as an alternative.' })).status,
    ).toBe(200);
    await revised;
    expect(app.fake.sessions.find(({ title }) => title.includes('按反馈修改'))?.agent).toBe('aw-reviewer');
    expect((await expectReport(id, repo.path, revisedDiagnosis)).result?.summary).toBe('Add a GC hypothesis');
    const calls = app.fake.toolCalls;
    expect(calls.find((call) => call.name === McpToolName.GetTaskContext)?.result).toMatchObject({
      submission: { tool: McpToolName.SubmitResult, allowed: expect.arrayContaining(['performanceDiagnosis']) },
    });
    const required = ['summary', 'performanceDiagnosis'];
    expect(calls.find((call) => call.name === McpToolName.SubmitResult && call.isError)?.result).toMatchObject({
      code: ErrorCode.ValidationFailed,
      guide: { required },
    });
    expect(
      calls.filter((call) => call.name === McpToolName.GetSubmissionGuide).map((call) => call.result),
    ).toMatchObject([
      { required },
      { required, lastRejection: { code: ErrorCode.ValidationFailed } },
      { required: ['summary'], omit: expect.arrayContaining(['performanceDiagnosis']) },
    ]);
    const requirements = (await app.call(getRequirementsOp, { id })).body;
    expect(requirements.items[0]?.status).toBe('passed');

    app.fake.enqueue(script().callTool(McpToolName.SubmitResult, { summary: 'Run user check.' }), {
      title: '核验验收清单',
    });
    const dirty = taskReaches(app, TaskStatus.Failed);
    expect(
      (
        await app.call(reverifyRequirementsOp, {
          id,
          revisionId: requirements.revision?.id,
          expectedCommitSha: requirements.commitSha ?? undefined,
          items: [
            {
              title: '带写入的命令',
              expected: '禁止发布带改动的报告',
              verification: { kind: 'command', command: `node -e "require('node:fs').writeFileSync('dirty.txt','x')"` },
            },
          ],
        })
      ).status,
    ).toBe(200);
    await dirty;
    const { body: rejected } = await app.call(getTaskOp, { id });
    expect(rejected.failure?.code).toBe(ErrorCode.PerformanceDiagnosisFailed);
    const directory = rejected.git.worktreePath;
    if (directory === null) throw new Error('Missing the diagnosis worktree');
    expect((await runGit(['status', '--porcelain'], { cwd: directory })).stdout).toBe('?? dirty.txt');
    expect((await runGit(['rev-parse', 'HEAD'], { cwd: directory })).stdout.trim()).toBe(rejected.git.baseCommit);
    expect(await readFile(counter, 'utf8')).toBe('run\n');
  });

  it('退出应用等待挂起的真实压测退出，重开后显示失败并等待手动重试', async () => {
    const server = createServer();
    const started = new Promise<Socket>((resolve) => server.once('connection', resolve));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('Missing benchmark fixture address');
    const counter = join(app.dataDir, 'hung-benchmark-count.txt');
    let socket: Socket | undefined;
    try {
      const { project } = await addProject(app, {
        files: {
          'hang.mjs': `
import { appendFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
appendFileSync(process.argv[2], 'run\\n');
// Keep the benchmark alive without leaving the PID handshake socket open.
createServer().listen(0, '127.0.0.1', () => {
  const socket = connect(Number(process.argv[3]), '127.0.0.1');
  socket.once('connect', () => socket.end(String(process.pid)));
});
`,
        },
      });
      await app.call(updateProjectOp, { id: project.id, perfCommand: `node hang.mjs '${counter}' ${address.port}` });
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
      const dataDir = app.dataDir;
      await app.close();
      expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));

      app = await createTestApp({ dataDir });
      const { body: reopened } = await app.call(getTaskOp, { id });
      expect(reopened).toMatchObject({
        status: TaskStatus.Failed,
        failedPhase: 'preparing',
        failure: {
          code: ErrorCode.PerformanceDiagnosisFailed,
          message: 'Performance diagnosis interrupted by app shutdown',
        },
      });
      expect(await readFile(counter, 'utf8')).toBe('run\n');
    } finally {
      socket?.destroy();
      server.close();
      await once(server, 'close');
    }
  });

  it('不接受声明在本轮目录之外的原始文件', async () => {
    const { project } = await addProject(app, {
      files: { 'benchmark.mjs': benchmark.replace("rawFiles: ['raw.log']", "rawFiles: ['../raw.log']") },
    });
    await app.call(updateProjectOp, {
      id: project.id,
      perfCommand: `node benchmark.mjs '${join(app.dataDir, 'benchmark-count.txt')}'`,
    });
    const failed = taskReaches(app, TaskStatus.Failed);
    const id = await start(project.id);
    await failed;
    expect((await app.call(getTaskOp, { id })).body).toMatchObject({
      result: null,
      failure: { code: ErrorCode.PerformanceDiagnosisFailed, details: { path: '../raw.log' } },
    });
  });
});
