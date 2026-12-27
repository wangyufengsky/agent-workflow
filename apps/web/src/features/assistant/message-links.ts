import { EntityKind, readWebsiteRequestSchema, sourceDesignTargetSchema, sourceReviewTabSchema } from '@aw/shared';
import type { ExtraProps } from 'react-markdown';
import { type FileRoot, portablePath } from './file-scope.ts';

export type FileTarget = { root: FileRoot; path: string; absolute?: string | undefined };
export type FileIndex = { names: Map<string, FileTarget[]>; longestPrefix: number };
const leadingHan = /^\p{Script=Han}+/u;

/** 只索引服务端列出的文件。完整路径和文件名可能分别对应多个来源。 */
export function indexFiles(files: FileTarget[]): FileIndex {
  const names = new Map<string, FileTarget[]>();
  let longestPrefix = 0;
  for (const file of files) {
    const aliases = new Set([file.path, file.path.split('/').at(-1), file.absolute]);
    for (const key of aliases) {
      if (!key) continue;
      const matches = names.get(key);
      longestPrefix = Math.max(longestPrefix, leadingHan.exec(key)?.[0].length ?? 0);
      if (matches) matches.push(file);
      else names.set(key, [file]);
    }
  }
  return { names, longestPrefix };
}

export function resolveFile(index: FileIndex, value: string) {
  if (!index.names.size) return;
  let name = portablePath(value).replace(/^\.\//, '');
  if (name.startsWith('file:///')) name = name.replace(/^file:\/\/(?=\/)/, '').replace(/^\/(?=[a-z]:\/)/i, '');
  let matches = index.names.get(name);
  if (!matches && name.includes('%')) {
    try {
      name = decodeURIComponent(name);
    } catch (error) {
      if (error instanceof URIError) return;
      throw error;
    }
    matches = index.names.get(name);
  }
  if (matches) return { matches };
  const location = /^(.+?)(?::|#L)(\d+)(?::(\d+))?$/.exec(name);
  if (!location?.[1]) return;
  matches = index.names.get(location[1]);
  if (matches) return { matches, position: { line: Number(location[2]), column: Number(location[3] ?? 1) } };
}

export function isWebUrl(url: string) {
  return /^https?:\/\//i.test(url) && readWebsiteRequestSchema.safeParse({ url }).success;
}

type Part = { value: string; kind?: 'web' | 'file' };
// 网址保留参数与片段，排除中文断句；文件名按完整词匹配，避免把其他路径的尾部当成本地文件。
const token =
  /(?:\p{Script=Han}+)?https?:\/\/[^\s<>"'`，。；：！？、（）【】「」“”‘’]+|[^\s<>"'`，。；：！？、（）【】「」“”‘’,;()[\]{}]+/giu;
export function linkParts(value: string, index: FileIndex): Part[] {
  if (resolveFile(index, value)) return [{ value, kind: 'file' }];
  const result: Part[] = [];
  let end = 0;
  for (const m of value.matchAll(token)) {
    let start = m.index;
    let text = m[0].replace(/[.,;!?]+$/, '');
    if (text.endsWith(')')) {
      const excess = text.split(')').length - text.split('(').length;
      if (excess > 0) text = text.slice(0, -Math.min(excess, /\)+$/.exec(text)?.[0].length ?? 0));
    }
    const prefix = leadingHan.exec(text)?.[0] ?? '';
    const url = text.slice(prefix.length);
    let kind: Part['kind'];
    if (isWebUrl(url)) {
      start += prefix.length;
      text = url;
      kind = 'web';
    } else if (resolveFile(index, text)) kind = 'file';
    else if (index.names.size && text.includes('.') && !text.includes('://')) {
      // 中文句子没有空格时，按最长已知名称匹配。只尝试索引里可能出现的前缀长度，保留完整目录。
      const name = text.replace(/(\.[a-zA-Z0-9]+)\p{Script=Han}+$/u, '$1');
      for (let i = Math.max(0, prefix.length - index.longestPrefix); i <= prefix.length; i++) {
        const candidate = name.slice(i);
        if (i && /^[\\/]/.test(candidate)) break;
        if (!resolveFile(index, candidate)) continue;
        start += i;
        text = candidate;
        kind = 'file';
        break;
      }
    }
    if (!kind) continue;
    if (start > end) result.push({ value: value.slice(end, start) });
    result.push({ value: text, kind });
    end = start + text.length;
  }
  if (end < value.length) result.push({ value: value.slice(end) });
  return result;
}

type Element = NonNullable<ExtraProps['node']>;
type Node = Element['children'][number];

// 模型有时把原件地址写成纯文本或行内代码。只识别应用已有的定位格式，链接文字仍可原样复制。
const id = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const workAddresses = [
  `tasks/(?<task>${id})(?:/nodes/(?<node>${id})(?:[?]question=${id})?)?`,
  `knowledge/(?<knowledge>${id})(?:[?]turn=(?<turn>${id})(?:&cite=(?<cite>[1-9][0-9]*))?)?`,
  `ppt/(?<deck>${id})(?:[?]slide=(?<slide>${id}))?`,
  `[?]conversation=(?<conversation>${id})&original=true`,
  `initiatives/(?<initiative>${id})(?:[?]itemId=(?<itemId>${id}))?`,
  `batches/(?<batch>${id})(?:[?]taskId=(?<taskId>${id}))?`,
  `schedules/(?<schedule>${id})(?:[?]runId=(?<runId>${id}))?`,
  `designs/(?<design>${id})(?:[?]targetKind=(?<targetKind>section|transaction)&targetId=(?<targetId>[a-z0-9_-]+))?`,
  `git/reviews/(?<review>${id})(?:[?]reportTab=(?<tab>overview|findings|impacts|regression)(?:&findingId=(?<findingId>finding-[0-9]+))?)?`,
];
const workPath = `/(?:${workAddresses.join('|')})`;
const address = new RegExp(String.raw`(?<![\w/:?=&#.-])${workPath}(?![\w/?=&#-]|\.\w)`, 'gi');
const wholeAddress = new RegExp(`^${workPath}$`, 'i');

/** 裸路径和 Markdown 链接使用同一套定位规则。数字引文优先，带 cite 的原文链接仍直达引用。 */
export function replyTarget(href: string, label?: string) {
  const number = label && /^\[(\d+)\]$/.exec(label)?.[1];
  if (number) return { kind: 'citation', number } as const;
  const match = wholeAddress.exec(href)?.groups;
  if (!match || match.cite) return;
  if (match.task) return { kind: EntityKind.Task, id: match.task, nodeId: match.node } as const;
  if (match.knowledge)
    return { kind: EntityKind.KnowledgeConversation, id: match.knowledge, turnId: match.turn } as const;
  if (match.deck) return { kind: EntityKind.Deck, id: match.deck, slideId: match.slide } as const;
  if (match.conversation) return { kind: 'conversation', id: match.conversation } as const;
  if (match.initiative) return { kind: EntityKind.Initiative, id: match.initiative, itemId: match.itemId } as const;
  if (match.batch) return { kind: EntityKind.Batch, id: match.batch, taskId: match.taskId } as const;
  if (match.schedule) return { kind: EntityKind.Schedule, id: match.schedule, runId: match.runId } as const;
  if (match.design)
    return {
      kind: EntityKind.Design,
      id: match.design,
      targetKind: sourceDesignTargetSchema.optional().parse(match.targetKind?.toLowerCase()),
      targetId: match.targetId,
    } as const;
  if (match.review)
    return {
      kind: EntityKind.GitReview,
      id: match.review,
      tab: sourceReviewTabSchema.optional().parse(match.tab?.toLowerCase()),
      findingId: match.findingId,
    } as const;
}

// 模型有时把会话写成对象路径，也会把任务或文稿页写成主页参数。
// 只转换类型和完整 ID 明确的本地链接，含其他参数的旧链接仍交给原页面。
const childPath = new RegExp(`^/conversation[=/](${id})(?:&original=true)?$`);
const taskParam = new RegExp(`^/[?]task=(${id})$`);
const slideParam = new RegExp(`^/[?]ppt=(${id})&slide=(${id})$`);

function anchor(value: string, file = false): Node {
  return {
    type: 'element',
    tagName: 'a',
    properties: file ? { dataFile: value } : { href: value },
    children: [{ type: 'text', value }],
  };
}

function links({ kind, value }: Part): Node[] {
  if (kind) return [anchor(value, kind === 'file')];
  const parts: Node[] = [];
  let end = 0;
  for (const match of value.matchAll(address)) {
    if (match.index > end) parts.push({ type: 'text', value: value.slice(end, match.index) });
    parts.push(anchor(match[0]));
    end = match.index + match[0].length;
  }
  if (end < value.length) parts.push({ type: 'text', value: value.slice(end) });
  return parts;
}

/** 在 Markdown 已划分代码块、链接和普通文字后再标记，原始消息和复制内容不变。 */
export function messageLinks(index: FileIndex) {
  function transform(node: Node): Node[] {
    if (node.type === 'element') {
      if (node.tagName === 'pre') return [node];
      if (node.tagName === 'a') {
        const href = node.properties.href;
        if (typeof href === 'string') {
          if (resolveFile(index, href)) node.properties.dataFile = href;
          else
            node.properties.href = href
              .replace(childPath, '/?conversation=$1&original=true')
              .replace(taskParam, '/tasks/$1')
              .replace(slideParam, '/ppt/$1?slide=$2');
        }
        // GFM 自动链接把紧跟的中文句号及正文也纳入网址。
        const label = node.children[0];
        if (
          node.children.length === 1 &&
          label?.type === 'text' &&
          /^https?:\/\//i.test(label.value) &&
          (href === label.value || node.position?.start.offset === label.position?.start.offset)
        )
          return transform(label);
        return [node];
      }
      node.children = node.children.flatMap(transform);
    }
    if (node.type !== 'text') return [node];
    return linkParts(node.value, index).flatMap(links);
  }
  return () => (root: Pick<Element, 'children'>) => {
    root.children = root.children.flatMap(transform);
  };
}
