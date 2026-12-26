import { createHash } from 'node:crypto';

/** 模型工具定义按名称的码元顺序排列，不受运行机器语言设置影响。 */
export function compareToolName(a: { name: string }, b: { name: string }) {
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

/** 只持有序列化长度和内容摘要。即使描述或参数改成等长字符串也能识别。 */
export function measureDefinition(value: unknown) {
  const encoded = JSON.stringify(value);
  return { bytes: Buffer.byteLength(encoded), digest: createHash('sha256').update(encoded).digest('hex') };
}
