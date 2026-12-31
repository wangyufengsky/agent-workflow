import { type ContextToolSizes, MCP_ASSISTANT_TOOL_PREFIX, MCP_TOOL_PREFIX, type PermissionRule } from '@aw/shared';
import { compareToolName, measureDefinition } from '../../core/tool-definition.ts';
import { type OpencodeClient, parseModelRef } from './opencode.client.ts';
import { type ContextOwner, recallToolName } from './opencode.context-owner.ts';
import { lastToolRule } from './opencode.permission-rules.ts';

type Definition = { name: string; description?: string | undefined; inputSchema: Record<string, unknown> };
type ToolMeterInput = {
  owner: ContextOwner;
  directory: string;
  sessionId?: string | undefined;
  model?: string | null | undefined;
  agent?: string | undefined;
  disabled?: readonly string[] | undefined;
};
type Native = Awaited<ReturnType<OpencodeClient['nativeToolSizes']>>;
type NativeLookup = Promise<Native | undefined>;
export type ToolMeter = (
  input: ToolMeterInput,
  prepared?: NativeLookup,
) => Promise<ContextToolSizes & { recallTool?: string; toolDigests?: string[] }>;
type CachedMeter = ToolMeter & { preload(directory: string, model: string): NativeLookup; clear(): void };
type Projection = {
  transmitted?: readonly Definition[];
  tools: readonly Definition[];
  agent: string | undefined;
  externalToolBytes?: number | undefined;
  externalToolDigests?: string[];
};

const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const LIMIT = 64;
function remember<T>(map: Map<string, T>, key: string, value: T) {
  map.set(key, value);
  const first = map.keys().next().value;
  if (first !== undefined && map.size > LIMIT) map.delete(first);
  return value;
}

/** 只用当前注册表的原始输入定义。模型端包装按本地 OpenAI 兼容请求估计，供应商的实际用量单列。 */
function measure(prefix: string, tools: readonly Definition[]) {
  const toolCount = tools.length;
  const toolBytes = toolCount
    ? bytes(tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })))
    : 0;
  const wire = tools.toSorted(compareToolName).map(({ name, description, inputSchema }) => ({
    type: 'function',
    function: {
      name: prefix + name,
      description,
      parameters: { ...inputSchema, properties: inputSchema.properties ?? {}, additionalProperties: false },
    },
  }));
  const measured = measureDefinition(wire);
  return {
    toolCount,
    toolBytes,
    digest: measured.digest,
    wrapperBytes: toolCount ? Math.max(0, measured.bytes - toolBytes) : 0,
  };
}

function enabled(rules: PermissionRule[], name: string) {
  // OpenCode 的 write、apply_patch 等工具共用 edit 权限。
  const permission = ['write', 'multiedit', 'apply_patch'].includes(name) ? 'edit' : name;
  const rule = lastToolRule(rules, permission);
  return rule?.pattern !== '*' || rule.action !== 'deny';
}

/** 计量随注册表创建。原生目录按模型与目录缓存，角色、会话授权及用户排除项每次重新求交集。 */
export function createContextToolMeter(
  opencode: Pick<OpencodeClient, 'nativeToolSizes' | 'agentRules' | 'sessionRules' | 'isConnected'>,
  projection: (owner: ContextOwner, directory: string) => Projection,
): CachedMeter {
  const native = new Map<string, NativeLookup>();
  const definitions = new Map<string, ReturnType<typeof measure>>();
  const versions = new WeakMap<Definition, number>();
  let version = 0;
  // 注册表中的定义不可变。同名 schema 更新后按新对象计量，不把描述和参数复制进缓存键。
  function definitionKey(tool: Definition) {
    if (!versions.has(tool)) versions.set(tool, ++version);
    return [tool.name, versions.get(tool)];
  }
  function cached(prefix: string, tools: readonly Definition[]) {
    const key = JSON.stringify([prefix, tools.map(definitionKey).sort()]);
    return definitions.get(key) ?? remember(definitions, key, measure(prefix, tools));
  }
  function sizes(directory: string, model: string) {
    const key = JSON.stringify([directory, model]);
    const known = native.get(key);
    if (known) return known;
    const request = opencode.nativeToolSizes(directory, parseModelRef(model)).catch(() => {
      if (native.get(key) === request) native.delete(key);
      return undefined;
    });
    return remember(native, key, request);
  }
  const meter: ToolMeter = async ({ owner, directory, sessionId, model, agent: requested, disabled }, prepared) => {
    const selected = projection(owner, directory);
    // 重建时优先用本轮角色。已结束的尝试可回退到历史消息记录的专员。
    const agent = selected.agent ?? requested;
    const exclusions = requested && requested !== agent ? undefined : disabled;
    const connected = !!sessionId && opencode.isConnected();
    const [items, physical, defaults] = await Promise.all([
      connected && model ? (prepared ?? sizes(directory, model)) : undefined,
      connected ? opencode.sessionRules({ directory, sessionId }) : [],
      connected && agent ? opencode.agentRules(directory, agent) : undefined,
    ]);
    // 规则按最后一个匹配项生效，与召回和原生会话一致。工具名来自服务端注册表，不由插件授予。
    const rules = [...(defaults ?? []), ...physical];
    const visible = (name: string) => !exclusions?.includes(name) && enabled(rules, name);
    const prefix = owner.kind === 'attempt' ? MCP_TOOL_PREFIX : MCP_ASSISTANT_TOOL_PREFIX;
    const tools = selected.tools.filter((item) => visible(prefix + item.name));
    const { digest, ...app } = cached(prefix, tools);
    // 部分专员由服务端在调用时拒绝，OpenCode 已在首轮发送这些定义。
    // 计入完整数组与可用数组的差额，绝不授予工具权限或将两份数组重复计算。
    const transmitted = selected.transmitted?.filter((item) => visible(prefix + item.name));
    const extra = transmitted && transmitted.length > tools.length ? cached(prefix, transmitted) : undefined;
    const recall = recallToolName(owner.kind);
    const canRecall =
      tools.some((t) => prefix + t.name === recall) &&
      (!connected || !!defaults || lastToolRule(physical, recall) !== undefined);
    // OpenCode 1.19.0 的 invalid 只接收解析失败的调用。它在 tool.list 中，提供方请求从不含它。
    const shown = items?.filter((item) => item.id !== 'invalid' && visible(item.id));
    const count = shown?.length ?? 0;
    const nativeToolBytes = shown?.reduce((total, item) => total + item.bytes, count ? count + 1 : 0);
    // 只复用本次计量所见的内容，工具名已包含在定义摘要中。额外传输的定义也属于模型前缀。
    const toolDigests = [
      extra?.digest ?? digest,
      ...(shown ? shown.map((item) => item.digest).sort() : []),
      ...(selected.externalToolDigests ?? []),
    ];
    return {
      ...app,
      ...(connected && { toolDigests }),
      ...(extra && {
        restrictedToolCount: extra.toolCount - app.toolCount,
        restrictedToolBytes: extra.toolBytes + extra.wrapperBytes - app.toolBytes - app.wrapperBytes,
      }),
      ...(canRecall && { recallTool: recall }),
      ...(nativeToolBytes !== undefined && { nativeToolBytes }),
      ...(selected.externalToolBytes !== undefined && { externalToolBytes: selected.externalToolBytes }),
    };
  };
  return Object.assign(meter, {
    preload: sizes,
    clear() {
      native.clear();
      definitions.clear();
    },
  });
}
