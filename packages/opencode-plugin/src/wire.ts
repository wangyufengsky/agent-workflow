import { createHash } from 'node:crypto';
import { bytes, DEFAULT_BYTES_PER_TOKEN, SUMMARY_LABEL, windowMargin } from '@aw/shared/context';
import { WindowError } from './transport.ts';

export type JsonObject = Record<string, unknown>;
export function object(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
export const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function records(v: unknown): JsonObject[] {
  if (!Array.isArray(v) || !v.every(object)) throw new WindowError('unsupported request shape');
  return v;
}
export function readWire(raw: string) {
  const body: unknown = JSON.parse(raw);
  if (!object(body)) throw new WindowError('missing request');
  const key = ['messages', 'input', 'contents'].find((k) => Array.isArray(body[k]));
  if (!key) throw new WindowError('unsupported message format');
  const messages = records(body[key]);
  const original = body.tools === undefined ? [] : records(body.tools);
  // contents 可同时带多组函数与独立的提供商工具。每个定义都要参与授权过滤和工作集计算。
  const groups = new Map<JsonObject, JsonObject[]>();
  for (const t of original) {
    if (t.functionDeclarations !== undefined) groups.set(t, records(t.functionDeclarations));
  }
  const tools = groups.size ? original.flatMap((t) => groups.get(t) ?? [t]) : original;
  const compose = (rows: JsonObject[], selected: JsonObject[]) => {
    const next: JsonObject = { ...body, [key]: rows };
    if (groups.size) {
      const keep = new Set(selected);
      next.tools = original.flatMap((t) => {
        const group = groups.get(t);
        if (!group) return keep.has(t) ? [t] : [];
        const functionDeclarations = group.filter((definition) => keep.has(definition));
        return functionDeclarations.length ? [{ ...t, functionDeclarations }] : [];
      });
    } else if (body.tools !== undefined) next.tools = selected;
    return next;
  };
  return { key, body, messages, tools, compose };
}
export type Wire = ReturnType<typeof readWire>;
export function nameOf(tool: JsonObject) {
  const name = object(tool.function) ? tool.function.name : tool.name;
  return typeof name === 'string' ? name : '';
}
const roles = (k: string) => k === 'system' || k === 'developer';
export function isSystem(m: JsonObject) {
  return typeof m.role === 'string' && roles(m.role);
}
export function toolResult(m: JsonObject) {
  return (
    m.role === 'tool' ||
    m.type === 'function_call_output' ||
    [m.parts, m.content].some(
      (parts) =>
        Array.isArray(parts) &&
        parts.some((p) => object(p) && (p.type === 'tool_result' || p.functionResponse !== undefined)),
    )
  );
}
const tokens = (size: number) => Math.ceil(size / DEFAULT_BYTES_PER_TOKEN);
// 图片按张估计，base64 只计入 HTTP 字节。仅在已确认的媒体部件中排除数据串。
function media(message: JsonObject) {
  let count = 0,
    encoded = 0;
  function parts(items: unknown) {
    if (!Array.isArray(items)) return;
    for (const part of items) {
      if (!object(part)) continue;
      // 仅识别协议声明的直接媒体和工具结果附件。工具参数里的同形对象仍是业务输入。
      if (part.type === 'tool_result') {
        parts(part.content);
        continue;
      }
      if (part.type === 'image_url' || part.type === 'input_image') {
        const url = object(part.image_url) ? part.image_url.url : part.image_url;
        count++;
        if (typeof url === 'string' && /^data:image\/[\w.+-]+;base64,/iu.test(url))
          encoded += url.length - url.indexOf(',') - 1;
        continue;
      }
      const source = part.type === 'image' ? part.source : (part.inlineData ?? part.inline_data);
      if (!object(source)) continue;
      const mime = source.media_type ?? source.mimeType ?? source.mime_type;
      if (typeof mime !== 'string' || !mime.startsWith('image/')) continue;
      count++;
      if (typeof source.data === 'string') encoded += source.data.length;
    }
  }
  parts(message.content);
  parts(message.parts);
  if (message.type === 'function_call_output') parts(message.output);
  return { count, encoded };
}
export function meter(wire: Wire, body: JsonObject, observedError = 0) {
  const size = bytes(body);
  let system = [body.system, body.instructions, body.systemInstruction].reduce<number>(
      (n, s) => n + (s ? bytes(s) : 0),
      0,
    ),
    outputs = 0,
    summary = 0,
    dialogue = 0,
    encoded = 0,
    mediaTokens = 0;
  const messages = records(body[wire.key]);
  for (const m of messages) {
    const image = media(m);
    mediaTokens += image.count * 2048;
    encoded += image.encoded;
    if (isSystem(m)) system += bytes(m) - image.encoded;
    else if (toolResult(m)) outputs += bytes(m) - image.encoded;
    else if (
      (typeof m.content === 'string' && m.content.startsWith(SUMMARY_LABEL)) ||
      (Array.isArray(m.parts) &&
        object(m.parts[0]) &&
        typeof m.parts[0].text === 'string' &&
        m.parts[0].text.startsWith(SUMMARY_LABEL))
    )
      summary += bytes(m) - image.encoded;
    else dialogue += bytes(m) - image.encoded;
  }
  const toolTokens = body.tools ? tokens(bytes(body.tools)) : 0;
  // 分项按累计字节换算，保留独立的工具定义计量，舍入余数归入请求外壳。
  const estimate = tokens(size - encoded) + mediaTokens;
  let rest = estimate - mediaTokens - toolTokens;
  function allocate(n: number) {
    const count = Math.min(rest, tokens(n));
    rest -= count;
    return count;
  }
  const systemTokens = allocate(system),
    toolOutputTokens = allocate(outputs),
    summaryTokens = allocate(summary),
    dialogueTokens = allocate(dialogue);
  const margin = windowMargin(estimate, observedError);
  return {
    size,
    estimate,
    margin,
    total: estimate + margin,
    toolTokens,
    systemTokens,
    toolOutputTokens,
    summaryTokens,
    mediaTokens,
    dialogueTokens,
    otherTokens: rest,
  };
}
// 按最终 SDK 的单个定义计 UTF-8 字节，不留参数、说明或外部名称。未知扩展不冒充内置。
const native =
  /^(?:invalid|read|write|edit|multiedit|glob|grep|apply_patch|patch|list|bash|skill|webfetch|websearch|codesearch|lsp|task|question|todowrite|todoread|plan_exit|plan_enter|StructuredOutput)$/;
export function toolSizes(tools: JsonObject[]) {
  const empty = () => ({ count: 0, bytes: 0, largest: 0 });
  const groups = { native: empty(), aw: empty(), other: empty() };
  for (const t of tools) {
    const name = nameOf(t);
    const group = native.test(name) ? groups.native : /^agent-workflow(?:-app)?_/.test(name) ? groups.aw : groups.other;
    const size = bytes(t);
    group.count++;
    group.bytes += size;
    group.largest = Math.max(group.largest, size);
  }
  return groups;
}
const common =
  /^(?:read|glob|grep|edit|write|apply_patch|bash|skill|todowrite|task|question|StructuredOutput|invalid|agent-workflow(?:-app)?_(?:recall|get_current_time|delegate_work|contact_session|inspect_session_request|check_session_task|reply_session|list_session_targets|wait_for_sessions|manage_session_schedule|report_schedule_result|cancel_session_work|read_attachment|show_chart|show_flowchart|submit_.+))$/;
function relevance(name: string, goal: string) {
  if (/时间|几点|日期/u.test(goal) && name.endsWith('_get_current_time')) return true;
  if (/委派|协作|询问|助理|助手|联系|项目|定时|检查|等待|计划/u.test(goal) && /session|schedule|delegate/.test(name))
    return true;
  if (/图表|图形|柱状|流程图/u.test(goal) && /chart|flowchart|team_summary/.test(name)) return true;
  if (
    /文件|目录|开发|测试|代码|写入/u.test(goal) &&
    /^(read|write|edit|glob|grep|bash|apply_patch|.+_files)$/.test(name)
  )
    return true;
  if (/项目|任务|流程/u.test(goal) && /projects|tasks|workflows/.test(name)) return true;
  return false;
}
/** 只从 SDK 已按角色、会话和开关筛选过的清单选取。绝不合成缺失的定义。 */
export function workingSet(
  wire: Wire,
  goal: string,
  limit: number,
  recent: string[],
  minimal: boolean,
  {
    requested = [],
    attempt = false,
    waitingForReplies = false,
    listedTargets = false,
    skillInstructions = [],
  }: {
    requested?: string[] | undefined;
    attempt?: boolean;
    waitingForReplies?: boolean;
    listedTargets?: boolean;
    skillInstructions?: string[];
  } = {},
) {
  const tools = wire.tools;
  const budget =
    Math.min(minimal ? 6000 : 15000, Math.floor(limit * (minimal ? 0.11 : 0.22))) * DEFAULT_BYTES_PER_TOKEN;
  if (!minimal && bytes(tools) <= budget && new Set(tools.map(nameOf)).size === tools.length) return tools;
  // 目标只分词一次。比较器不得反复扫描超长正文或反复序列化 schema。
  const words = new Set(goal.match(/[A-Za-z0-9_-]+/g));
  // 例如通用会话明确要求先提议开发。常规工作集要在可选目录前提供已获准的前置工具。
  // 只匹配系统区或本轮技能说明中的完整 AW 名称。不会把被禁用的定义装回来，最小模式仍聚焦当前动作。
  const namesIn = (parts: unknown[]) =>
    new Set(minimal ? [] : JSON.stringify(parts).match(/(?<![\w-])agent-workflow(?:-app)?_[\w-]+/g));
  const skill = namesIn(skillInstructions);
  const instructed = namesIn([
    wire.body.system,
    wire.body.instructions,
    wire.body.systemInstruction,
    ...wire.messages.filter(isSystem),
  ]);
  const hints = [
    ...new Set(
      goal.match(
        /时间|几点|日期|委派|协作|询问|助理|助手|联系|项目|定时|检查|等待|计划|图表|图形|柱状|流程图|文件|目录|开发|测试|代码|写入|任务|流程/gu,
      ),
    ),
  ].join(' ');
  const contact =
    /等待|等两|汇总|联系|答复|会话|调查|询问|补充|只读对话|既有助手/u.test(goal) ||
    recent.some((n) => n === 'agent-workflow-app_list_session_targets' || n.endsWith('_contact_session'));
  // 用户可直接说“等 15 秒再看”。只给已有的临时等待能力排序，不引入未授权的检查或定时规则。
  const delayed =
    /(?:等\s*[一二三四五六七八九十两\d]{1,8}\s*(?:秒|分钟|小时)|(?<!\d)[一二三四五六七八九十两\d]{1,8}\s*(?:秒钟?|分钟|小时|天)(?:之|以)?后|\b(?:in|wait(?: for)?|after)\s+\d{1,8}\s+(?:seconds?|minutes?|hours?)\b)/iu.test(
      goal,
    );
  const follow =
    /构建|检查|等候|回执|等待|check_session_task|CI/u.test(goal) ||
    recent.some((n) => n.endsWith('_check_session_task'));
  // 会话自己的检查使用规则工具。固定流程的定时任务仍按原有目录选择。
  const schedule =
    words.has('agent-workflow-app_manage_session_schedule') ||
    words.has('manage_session_schedule') ||
    (/(?:定时|定期|每隔|每(?:[一二三四五六七八九十两\d]+)?(?:分钟|小时|天|日|周|月)|周期|到点|延时|\bevery\b|\b(?:schedule|hourly|daily|weekly)\b)/iu.test(
      goal,
    ) &&
      /(?:检查|核对|跟踪|提醒|观察|监测|\b(?:check|monitor|remind)\b)/iu.test(goal));
  const inspect =
    /通知|收件箱|调查|来信|inspect_session_request/u.test(goal) ||
    recent.some((n) => n.endsWith('_inspect_session_request'));
  const preview =
    /预览|\bpreview\b/iu.test(goal) || words.has('browser_read') || words.has('agent-workflow-app_browser_read');
  const attached = goal.includes('<attachment attachment_id=');
  const documentProcessor =
    /文档处理员|\bdocument processor\b/iu.test(goal) ||
    words.has('process_document') ||
    words.has('agent-workflow-app_process_document') ||
    words.has('agent-workflow_process_document');
  const project = /项目|project|仓库/iu.test(goal);
  const chart = /图表|图形|柱状|折线|饼图|数据对比|统计|chart/iu.test(goal);
  const flow = /流程|工作流|workflow|flowchart/iu.test(goal);
  // 同一次请求可以安排多种协作。优先选择已授权的创建入口，避免被同前缀的配置操作挤掉。
  const collaboration = new Set<string>();
  if (/委派|子智能体|子代理|subagent/iu.test(goal)) collaboration.add('agent-workflow-app_delegate_work');
  if (/知识库|知识问答|knowledge base/iu.test(goal)) collaboration.add('agent-workflow-app_knowledge_ask');
  if (/PPT|幻灯片|演示文稿|slide deck/iu.test(goal)) collaboration.add('agent-workflow-app_decks_create');
  if (/(?:创建|新建|发起|提交|建立|安排)(?:一个|一项)?任务|create (?:a )?task/iu.test(goal))
    collaboration.add('agent-workflow-app_tasks_create');
  function rank(t: JsonObject) {
    const name = nameOf(t);
    if (!minimal && collaboration.has(name)) return 0;
    if ((contact || delayed) && name === 'agent-workflow-app_wait_for_sessions') return 0;
    // 目录刚读完时，最小请求应给具体提问留空间。显式重新装载和未成功的目录查询除外。
    if (minimal && listedTargets && name === 'agent-workflow-app_list_session_targets' && !requested.includes(name))
      return 3;
    if (contact && /^agent-workflow-app_(?:list_session_targets|contact_session)$/.test(name))
      return minimal && waitingForReplies && !requested.includes(name) ? 3 : 0;
    if (follow && /^agent-workflow-app_(?:check_session_task|wait_for_sessions)$/.test(name)) return 0;
    if (schedule && name === 'agent-workflow-app_manage_session_schedule') return 0;
    if (inspect && name === 'agent-workflow-app_inspect_session_request') return 0;
    // 只提升当前绑定的只读入口。是否已选中页面仍由服务端在每次调用时检查。
    if (preview && name === 'agent-workflow-app_browser_read') return 0;
    if (attached && name === 'agent-workflow-app_read_attachment') return 0;
    // 用户点名处理员时，直接读附件不能代替这份委派。仍只在本轮授权集合里选择。
    if (documentProcessor && /^agent-workflow(?:-app)?_process_document$/.test(name)) return 0;
    if (
      !name ||
      name === 'StructuredOutput' ||
      /^agent-workflow(?:-app)?_recall$/.test(name) ||
      (attempt && (name === 'read' || name === 'grep')) ||
      /^agent-workflow_submit_/.test(name) ||
      requested.includes(name)
    )
      return 0;
    if (
      !minimal &&
      /^(?:read|bash|glob|grep|skill|write|edit|agent-workflow(?:-app)?_user_skill|agent-workflow_(?:submit_result|submit_answer|delegate_readonly|get_task_context))$/.test(
        name,
      )
    )
      return 0;
    // 同一次操作所需的对象查找、证据与展示工具要能共存，不能被大量同前缀的配置操作挤掉。
    if (project && name === 'agent-workflow-app_projects_list') return 1;
    if (chart && /^agent-workflow-app_(?:team_summary|show_chart)$/.test(name)) return 1;
    if (flow && /^agent-workflow-app_(?:workflows_list|workflows_get|show_flowchart)$/.test(name)) return 1;
    if (
      skill.has(name) ||
      instructed.has(name) ||
      words.has(name) ||
      words.has(name.replace(/^agent-workflow(?:-app)?_/, ''))
    )
      return 1;
    if (!minimal && !large && !name.startsWith('agent-workflow') && name.includes('_') && bytes(t) <= 4096) return 2;
    if (relevance(name, hints)) return 2;
    if (
      recent.includes(name) ||
      /^(?:read|bash|glob|grep|skill|agent-workflow_(?:get_task_context|delegate_readonly|submit_.+))$/.test(name)
    )
      return 2;
    if (common.test(name) || name.startsWith('agent-workflow_')) return 3;
    return 4;
  }
  const large = tools.filter((k) => !nameOf(k).startsWith('agent-workflow') && nameOf(k).includes('_')).length > 24;
  const selected: JsonObject[] = [];
  const seen = new Set<string>();
  let size = 2;
  // 同级优先保留当前工作的工具。精简时沿用最近调用，常规请求优先提供技能明确的前置项。
  const active = minimal ? new Set(recent) : skill;
  const scored = tools.map((t) => ({ t, name: nameOf(t), rank: rank(t) }));
  scored.sort(
    (a, b) =>
      a.rank - b.rank || Number(active.has(b.name)) - Number(active.has(a.name)) || a.name.localeCompare(b.name),
  );
  for (const { t, name, rank: priority } of scored) {
    if (name && seen.has(name)) throw new WindowError('ambiguous tool name');
    seen.add(name);
    const cost = bytes(t) + 1;
    // 外部大型目录不因恰好排在前面就永久加载。小型集成保留常用工具。
    if (priority === 4 && !name.startsWith('agent-workflow-app_') && large) continue;
    if (
      priority !== 0 &&
      ((minimal && limit < 18000 && selected.length >= 4) ||
        size + cost > budget ||
        (minimal && priority > (waitingForReplies || listedTargets ? 1 : 2)))
    )
      continue;
    selected.push(t);
    size += cost;
  }
  return selected;
}
