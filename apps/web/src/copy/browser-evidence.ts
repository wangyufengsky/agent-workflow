import type { PersonalCapture, PersonalRequest } from '@aw/shared';
import { formatDateTime } from './common.ts';

function requestLine(r: PersonalRequest) {
  return [r.method, r.url, r.status ?? '—', r.duration !== null ? `${r.duration} ms` : '', r.error]
    .filter(Boolean)
    .join(' · ');
}
export const EVIDENCE_COPY = {
  armed: '请在网页上点选元素，按 Esc 取消。',
  open: '网页证据',
  pick: '选择网页元素',
  picking: '取消选择元素',
  review: '预览证据',
  back: '返回选择',
  insert: '加入对话草稿',
  scope: '选择要附上的材料。助手只能收到你预览并发送的附件。',
  refresh: '更新列表',
  title: '网页证据',
  image: '当前视口截图',
  element: '所选元素',
  empty: '该页面还没有选中元素',
  console: 'Console',
  network: 'Network',
  noLogs: '暂无记录',
  request: '请求片段',
  response: '响应片段',
  failed: '仅看失败请求',
  search: '查找相关源码',
  attachSource: '附上源码位置并在加入草稿后打开',
  withSource: (body: string, source: { path: string; line: number }) =>
    `${body}\n\n相关源码 · ${source.path}:${source.line}`,
  noSources: '当前工作区未匹配到该请求路径',
  chooseDevelopment: '选择开发对话可在其工作区查找相关源码',
  target: '目标对话',
  create: '新建对话',
  read: '允许读取',
  control: '允许操作',
  take: '我来接管',
  giveBack: '交回助手',
  stop: '撤销授权',
  readHint: '仅允许所选对话持续读取这个标签在当前站点的页面文字。切换对话、关闭标签、跨站或进入登录页会自动停止。',
  controlHint:
    '仅允许所选对话在本站操作该标签。请先确认「设置 → 网站」中该站点的首条匹配规则为「可操作」，开发对话使用 Build 角色。开始时会刷新页面，提交等操作遵循原有确认规则。你可以随时接管。',
  modes: { read: '助手可读', control: '助手正在控制', manual: '你已接管' },
  caption: (name: string, url: string, at: number) => [name, url, formatDateTime(at)].join(' · '),
  label: (name: string, origin: string) => `${name} · ${origin}`,
  selected: '选中文字',
  page: '页面正文',
  noText: '不附文字',
  text: '网页文字',
  snapshot: '确认以下内容和截图，已遮盖表单与识别出的敏感字段。请检查图片中是否仍有私人信息。',
  requestLine,
  file: (at: number, extension: string) => `网页证据-${at}.${extension}`,
  body: (data: PersonalCapture) =>
    [
      `网页证据 · ${data.title}`,
      data.url,
      formatDateTime(data.at),
      data.text && `网页文字\n${data.text}`,
      data.truncated && '正文过长，已截取前段',
      data.image && '另附当前视口截图',
      data.element &&
        [
          `页面元素 · ${data.element.label}`,
          `${data.element.tag} · ${data.element.locator} · ${data.element.path}`,
          `视口 ${data.element.layout.width}×${data.element.layout.height} · 位置 ${Math.round(data.element.box.x)}, ${Math.round(data.element.box.y)} · 大小 ${Math.round(data.element.box.width)}×${Math.round(data.element.box.height)}`,
          `元素 ID ${data.element.id}`,
        ].join('\n'),
      ...data.console.map((c) => [formatDateTime(c.at), 'Console', c.level, c.text].join(' · ')),
      ...data.requests.map((r) =>
        [
          `${formatDateTime(r.at)} · ${requestLine(r)}`,
          r.request && `请求片段\n${r.request}`,
          r.response && `响应片段\n${r.response}`,
        ]
          .filter(Boolean)
          .join('\n'),
      ),
    ]
      .filter(Boolean)
      .join('\n\n'),
};
