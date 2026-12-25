import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { showFlowchartInputSchema } from '@aw/shared';
import { BUILTIN_WORKFLOWS, BuiltinWorkflowKey } from '../packages/builtin/src/workflows.ts';
import { followsBugfix } from './assistant-chart-evidence.ts';

test('按内置修 Bug 模板原样绘制或拆分步骤都需要从定位到修复的有向路径', () => {
  const template = BUILTIN_WORKFLOWS.find((w) => w.key === BuiltinWorkflowKey.Bugfix)?.definition.template;
  assert.ok(template);
  const { nodes, edges } = showFlowchartInputSchema.parse({
    title: '修 Bug',
    nodes: template.nodes.map(({ key, title }) => ({ id: key, label: title })),
    edges: template.nodes.flatMap(({ key, dependsOn }) => dependsOn.map((from) => ({ from, to: key }))),
  });
  const [edge] = edges;
  assert.ok(edge);
  const { from, to } = edge;
  assert.ok(followsBugfix({ nodes, edges }));
  assert.ok(!followsBugfix({ nodes, edges: [] }));
  assert.ok(!followsBugfix({ nodes, edges: [{ from: to, to: from }] }));
  const split = [...nodes, { id: 'proof', label: '整理复现证据' }];
  const path = [
    { from, to: 'proof' },
    { from: 'proof', to },
  ];
  assert.ok(followsBugfix({ nodes: split, edges: path }));
  assert.ok(
    !followsBugfix({
      nodes: split,
      edges: [
        { from, to: 'proof' },
        { from: to, to: 'proof' },
      ],
    }),
  );
  for (const missing of [from, to]) {
    const unrelated = split.map((n) => (n.id === missing ? { ...n, label: '更新文档' } : n));
    assert.ok(!followsBugfix({ nodes: unrelated, edges: path }));
  }
});
