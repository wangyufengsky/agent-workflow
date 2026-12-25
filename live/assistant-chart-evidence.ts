import type { ShowFlowchartInput } from '@aw/shared';

export function followsBugfix({ nodes, edges }: Pick<ShowFlowchartInput, 'nodes' | 'edges'>) {
  // 内置模板只有定位根因和修复两步。允许拆出复现、测试或验收，不能用额外节点代替定位。
  const fix = /修复|修正/;
  const reached = new Set(nodes.filter((n) => /根因|定位/.test(n.label) && !fix.test(n.label)).map((n) => n.id));
  for (const id of reached) for (const edge of edges) if (edge.from === id) reached.add(edge.to);
  return nodes.some((n) => reached.has(n.id) && fix.test(n.label));
}
