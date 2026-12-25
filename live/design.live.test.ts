import { randomUUID } from 'node:crypto';
import { cp, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  AttemptKind,
  createDesignOp,
  createProjectOp,
  DesignDepth,
  DesignDiagramKind,
  type DesignDTO,
  DesignEvidenceClass,
  DesignSectionKind,
  DesignStatus,
  exportDesignOp,
  generateDesignOp,
  getDesignOp,
  getRuntimeOp,
  InboxKind,
  InboxStatus,
  MCP_TOOL_PREFIX,
  McpToolName,
  PermissionDecision,
  resolveInboxOp,
  reviseDesignOutlineOp,
  ServerEventType,
  TRANSACTION_EXPLORER_KEY,
  updateDesignOutlineOp,
  updateSettingsOp,
} from '@aw/shared';
import { expect, it } from 'vitest';
import { createTestApp } from '../packages/server/test/helpers/app.ts';
import { waitForEvent } from '../packages/server/test/helpers/events.ts';
import { createTestRepo } from '../packages/server/test/helpers/git.ts';
import { TEST_MODEL } from '../packages/server/test/helpers/model.ts';

const SENTINEL = 'aw-fixture-only-excluded-refund-value';

async function verifyRefundProfiles(design: DesignDTO) {
  const path = 'src/refunds.js';
  const source = await readFile(new URL(`./fixtures/design-service/${path}`, import.meta.url), 'utf8');
  const lines = source.split('\n');
  const entry = lines.findIndex((line) => line.includes('function dispatchRefund(')) + 1;
  const dispatch = lines.findIndex((line) => line.includes('gateway.refund(')) + 1;
  expect(entry).toBeGreaterThan(0);
  expect(dispatch).toBeGreaterThan(entry);
  let refund = false;
  const diagrams = new Set<string>();
  for (const section of design.sections) {
    for (const profile of section.blocks ?? []) {
      if (profile.type !== 'transaction') continue;
      // 样例只有纯计算和外部网关调用，没有声明或开启资源事务。
      expect(profile.boundaries ?? []).toHaveLength(0);
      expect(profile.evidence.length).toBeGreaterThan(0);
      const graph = design.diagrams.find(({ id }) => id === profile.diagramId);
      expect(graph).toMatchObject({ kind: DesignDiagramKind.BusinessFlow, sectionId: section.id });
      expect(graph?.nodes.length).toBeGreaterThan(0);
      expect(graph?.edges.length).toBeGreaterThan(0);
      const citesHandler = profile.evidence.some(
        (e) =>
          e.evidenceClass === DesignEvidenceClass.Static &&
          e.relPath === path &&
          e.lineStart <= dispatch &&
          e.lineEnd >= entry,
      );
      const tracesHandler = graph?.edges.some(
        (edge) =>
          edge.from !== edge.to &&
          edge.evidenceClass === DesignEvidenceClass.Static &&
          edge.evidencePath === path &&
          edge.lineStart <= dispatch &&
          edge.lineEnd > entry,
      );
      if (
        citesHandler &&
        tracesHandler &&
        /退款|退费|refund/iu.test([profile.title, profile.code, profile.scenario].join(' '))
      )
        refund = true;
      expect(diagrams.has(profile.diagramId)).toBe(false);
      diagrams.add(profile.diagramId);
    }
  }
  expect(diagrams.size).toBeGreaterThan(0);
  expect(refund, 'Expected a refund profile and a flow edge backed by dispatchRefund').toBe(true);
}

it.each([
  { templateKey: 'general', kind: DesignSectionKind.Module, title: '退款模块的关键函数、错误处理与调用关系' },
  { templateKey: TRANSACTION_EXPLORER_KEY, kind: DesignSectionKind.Flow, title: '退款交易档案与处理链路' },
])(
  '@live $templateKey generates evidence about the refund fixture and exports a self-contained site',
  async ({ templateKey, kind, title }) => {
    const t = await createTestApp({ realOpencode: true });
    try {
      await t.app.start(t.port);
      const { body: runtime } = await t.call(getRuntimeOp, {});
      expect(runtime.status, runtime.status === 'ready' ? undefined : JSON.stringify(runtime)).toBe('ready');
      await t.call(updateSettingsOp, { 'ai.defaultModel': TEST_MODEL });
      const repo = await createTestRepo();
      await cp(new URL('./fixtures/design-service/', import.meta.url), repo.path, { recursive: true });
      await repo.git('add', '-A');
      await repo.git('commit', '-qm', 'Add refund service');
      await writeFile(join(repo.path, '.env'), `PAYMENT_FIXTURE=${SENTINEL}\n`);
      const { body: project } = await t.call(createProjectOp, { repoPath: repo.path });
      const { body: created } = await t.call(createDesignOp, {
        projectId: project.id,
        depth: DesignDepth.Standard,
        templateKey,
      });
      expect(created.status).toBe(DesignStatus.OutlineReady);
      expect(created.files.map((file) => file.relPath)).toContain('src/退款规则.js');
      expect(JSON.stringify(created)).not.toContain('.env');
      const { body: outlined } = await t.call(updateDesignOutlineOp, {
        id: created.id,
        sections: [
          {
            kind,
            title,
            scopePaths: ['src'],
            selected: true,
          },
        ],
      });
      expect(outlined.totalSections).toBe(1);
      t.app.events.subscribe((event) => {
        if (event.type !== ServerEventType.InboxUpdated) return;
        const { item } = event.data;
        if (item.kind === InboxKind.Permission && item.status === InboxStatus.Open) {
          void t.call(resolveInboxOp, { id: item.id, response: { decision: PermissionDecision.Reject } });
        }
      });
      const ended = waitForEvent(
        t.app.events,
        ServerEventType.AttemptUpdated,
        (event) => event.attempt.kind === AttemptKind.DesignGenerate && event.attempt.endedAt !== null,
        20 * 60_000,
      );
      const [started, terminal] = await Promise.all([t.call(generateDesignOp, { id: created.id }), ended]);
      expect(started.status).toBe(200);
      expect(terminal.attempt.error).toBeNull();
      const { body: design } = await t.call(getDesignOp, { id: created.id });
      expect(design.status).toBe(DesignStatus.Ready);
      if (templateKey === TRANSACTION_EXPLORER_KEY) await verifyRefundProfiles(design);
      expect(design.files.flatMap((file) => file.symbols.map((symbol) => symbol.name))).toEqual(
        expect.arrayContaining(['dispatchRefund', 'refundableCents']),
      );
      expect(JSON.stringify(design)).not.toContain(SENTINEL);
      for (const { attempt } of design.runs) {
        expect(await readFile(join(t.dataDir, 'runs', 'designs', `${attempt.id}.jsonl`), 'utf8')).not.toContain(
          SENTINEL,
        );
      }
      const targetDir = join(t.dataDir, '中文 退款设计');
      const exported = await t.call(exportDesignOp, { id: design.id, targetDir });
      expect(exported.status).toBe(200);
      const html = await readFile(join(targetDir, 'index.html'), 'utf8');
      const links = Array.from(html.matchAll(/(?:src|href)="([^"]*)"/g), ([, path]) => path);
      expect(links).toEqual(expect.arrayContaining(['design-data.js', 'assets/style.css', 'assets/viewer.js']));
      for (const path of links) {
        if (!path?.trim()) throw new Error('The exported site has an empty link');
        expect(path).not.toMatch(/^(?:[a-z]+:|\/|\.\.)/i);
        expect((await stat(join(targetDir, path))).isFile()).toBe(true);
      }
      const entries = await readdir(targetDir, { recursive: true, withFileTypes: true });
      for (const entry of entries.filter((entry) => entry.isFile())) {
        const data = await readFile(join(entry.parentPath, entry.name), 'utf8');
        expect(data).not.toContain(SENTINEL);
        expect(data).not.toContain('PAYMENT_FIXTURE');
      }
      const { sections, diagrams } = design;
      for (const block of sections.flatMap(({ blocks }) => blocks ?? [])) {
        if (block.type === 'diagram_ref') expect(diagrams.some(({ id }) => id === block.diagramId)).toBe(true);
      }
    } finally {
      await t.close();
    }
  },
);

it('@live AI plans the refund project and generates its chosen chapters without manual confirmation', async () => {
  const t = await createTestApp({ realOpencode: true });
  try {
    await t.app.start(t.port);
    const { body: runtime } = await t.call(getRuntimeOp, {});
    expect(runtime.status, runtime.status === 'ready' ? undefined : JSON.stringify(runtime)).toBe('ready');
    const repo = await createTestRepo();
    await cp(new URL('./fixtures/design-service/', import.meta.url), repo.path, { recursive: true });
    const { body: project } = await t.call(createProjectOp, { repoPath: repo.path });
    const { body: draft } = await t.call(createDesignOp, {
      projectId: project.id,
      templateKey: TRANSACTION_EXPLORER_KEY,
      depth: DesignDepth.Quick,
      aiReviewEnabled: false,
    });
    t.app.events.subscribe((event) => {
      if (
        event.type === ServerEventType.InboxUpdated &&
        event.data.item.kind === InboxKind.Permission &&
        event.data.item.status === InboxStatus.Open
      )
        void t.call(resolveInboxOp, { id: event.data.item.id, response: { decision: PermissionDecision.Reject } });
    });
    const finished = waitForEvent(
      t.app.events,
      ServerEventType.DesignUpdated,
      ({ designId }) => {
        if (designId !== draft.id) return false;
        const design = t.app.services.designs.get(designId);
        return design.status === DesignStatus.Ready || design.runs.at(-1)?.attempt.error != null;
      },
      20 * 60_000,
    );
    const [started] = await Promise.all([
      t.call(reviseDesignOutlineOp, { id: draft.id, generateAfterPlanning: true, model: TEST_MODEL }),
      finished,
    ]);
    expect(started.status).toBe(200);
    const { body: result } = await t.call(getDesignOp, { id: draft.id });
    expect(result.status, JSON.stringify(result.runs.map(({ attempt }) => attempt.error))).toBe(DesignStatus.Ready);
    expect(result.doneSections).toBeGreaterThan(0);
    expect(result.runs.map(({ kind }) => kind)).toEqual(['outline', ...result.sections.map(() => 'generate')]);
    await verifyRefundProfiles(result);
  } finally {
    await t.close();
  }
});

it('@live 万文件项目总览按需查询样本外的退款入口并提交真实证据', async () => {
  const t = await createTestApp({ realOpencode: true });
  try {
    await t.app.start(t.port);
    const stamp = randomUUID();
    const target = 'src/payments/ZRefundPolicy.ts';
    const repo = await createTestRepo({ files: { [target]: `export const policyRevision = '${stamp}';\n` } });
    const directory = join(repo.path, 'src', 'payments');
    // README 和目标文件占两项，其余路径按字典序排在目标之前。
    for (let start = 0; start < 9998; start += 64) {
      await Promise.all(
        Array.from({ length: Math.min(64, 9998 - start) }, (_, i) =>
          writeFile(join(directory, `AHandler${start + i}.ts`), 'export {};\n'),
        ),
      );
    }
    const { body: project } = await t.call(createProjectOp, { repoPath: repo.path });
    const { body: draft } = await t.call(createDesignOp, {
      projectId: project.id,
      depth: DesignDepth.Quick,
      aiReviewEnabled: false,
    });
    expect(draft.sourceSnapshot.analyzableCount).toBe(10000);
    await t.call(updateDesignOutlineOp, {
      id: draft.id,
      sections: [
        {
          kind: DesignSectionKind.Overview,
          selected: true,
          scopePaths: [],
          title: '项目总览：查找 RefundPolicy 入口，引用其源码并写出 policyRevision 的精确值',
        },
      ],
    });
    t.app.events.subscribe((event) => {
      if (
        event.type === ServerEventType.InboxUpdated &&
        event.data.item.kind === InboxKind.Permission &&
        event.data.item.status === InboxStatus.Open
      )
        void t.call(resolveInboxOp, { id: event.data.item.id, response: { decision: PermissionDecision.Reject } });
    });
    const ended = waitForEvent(
      t.app.events,
      ServerEventType.AttemptUpdated,
      ({ attempt }) => attempt.kind === AttemptKind.DesignGenerate && attempt.endedAt !== null,
      10 * 60_000,
    );
    const [start, terminal] = await Promise.all([t.call(generateDesignOp, { id: draft.id, model: TEST_MODEL }), ended]);
    expect(start.status).toBe(200);
    expect(terminal.attempt.error).toBeNull();
    const { body: result } = await t.call(getDesignOp, { id: draft.id });
    expect(result.status).toBe(DesignStatus.Ready);
    expect(JSON.stringify(result.sections)).toContain(stamp);
    const transcript = await readFile(join(t.dataDir, 'runs', 'designs', `${terminal.attempt.id}.jsonl`), 'utf8');
    expect(
      transcript
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line)),
    ).toContainEqual(
      expect.objectContaining({
        kind: 'tool_result',
        data: expect.objectContaining({
          tool: MCP_TOOL_PREFIX + McpToolName.ListDesignFiles,
          output: expect.stringContaining(target),
        }),
      }),
    );
  } finally {
    await t.close();
  }
});
