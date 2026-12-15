import { randomUUID } from 'node:crypto';

// 1.19.0 在 chat.headers 之后才过滤工具、序列化请求。仅在 AW 私有的 OpenCode 进程
// 给本插件标记的请求增加一次发送闸门。没有标记的请求原样交给原 transport，
// 不接管代理、认证、连接或响应流。升级到可变换最终请求的钩子后移除此适配器。
// https://github.com/anomalyco/opencode/blob/v1.19.0/packages/opencode/src/provider/provider.ts#L96-L126
const ticketHeader = 'x-aw-window';
export type Prepared = { body: string; received: (response: Response) => Promise<void> };
type Gate = (raw: string, signal: AbortSignal | null | undefined) => Promise<Prepared>;
const tickets = new Map<string, Gate>();
function reject(reason: string) {
  return Response.json(
    { error: { message: 'AW input protection: ' + reason, type: 'invalid_request_error', code: 'aw_window' } },
    { status: 400 },
  );
}
export function installTransport() {
  if (adapter) {
    if (globalThis.fetch !== adapter) throw new Error('AW request transport replaced');
    return;
  }
  const original = globalThis.fetch;
  async function send(input: Parameters<typeof fetch>[0], init?: RequestInit) {
    const request = input instanceof Request ? input : undefined;
    if (!init?.headers && !request) return original(input, init);
    const headers = new Headers(init?.headers ?? request?.headers);
    const key = headers.get(ticketHeader) ?? request?.headers.get(ticketHeader);
    if (!key) return original(input, init);
    const gate = tickets.get(key);
    tickets.delete(key);
    headers.delete(ticketHeader);
    if (!gate) return reject('invalid or expired request');
    const signal = init?.signal ?? request?.signal;
    let plan: Prepared;
    try {
      // fetch(request) 与 fetch(url, init) 共用一次性票据。必须从实际将发送的正文取样。
      const raw = init?.body ?? (request ? await request.clone().text() : undefined);
      if (typeof raw !== 'string') return reject('invalid request body');
      plan = await gate(raw, signal);
    } catch (error) {
      return reject(error instanceof WindowError ? error.message : 'cannot verify active request');
    }
    signal?.throwIfAborted();
    headers.delete('content-length');
    const response = await original(input, { ...init, headers, body: plan.body });
    try {
      await plan.received(response);
    } catch {
      void response.body?.cancel().catch(() => undefined);
      return reject('dispatch receipt unconfirmed');
    }
    return response;
  }
  // Bun 在 fetch 函数上还有 preconnect 等属性，代理只替换调用行为。
  adapter = new Proxy(original, { apply: (_target, _thisArg, args: Parameters<typeof fetch>) => send(...args) });
  globalThis.fetch = adapter;
}
let adapter: typeof fetch | undefined;
export class WindowError extends Error {}
export function guardRequest(headers: Record<string, string>, gate: Gate) {
  if (!adapter || globalThis.fetch !== adapter) throw new WindowError('AW request transport unavailable');
  const key = randomUUID();
  const first = tickets.keys().next().value;
  if (first && tickets.size >= 256) tickets.delete(first);
  tickets.set(key, gate);
  headers[ticketHeader] = key;
  return () => tickets.delete(key);
}
