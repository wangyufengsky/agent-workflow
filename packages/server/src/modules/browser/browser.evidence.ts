import { randomUUID } from 'node:crypto';
import {
  AppError,
  type BrowserPortEvent,
  type capturePersonalEvidenceOp,
  ErrorCode,
  type FrontendElement,
  type PersonalCapture,
  type PersonalEvidence,
  type PersonalRequest,
} from '@aw/shared';
import { z } from 'zod';
import type { Clock } from '../../core/clock.ts';
import { runGit } from '../git/index.ts';
import { maskedScreenshot } from './browser.capture.ts';
import { redact } from './browser.redact.ts';
import type { Tab } from './browser.tab.ts';

type RequestEntry = { requestId: string; start: number; fact: PersonalRequest };
const sent = z.object({
  requestId: z.string(),
  timestamp: z.number(),
  type: z.string().optional(),
  request: z.object({ method: z.string(), url: z.string(), hasPostData: z.boolean().optional() }),
});
const received = z.object({ requestId: z.string(), response: z.object({ status: z.number(), mimeType: z.string() }) });
const finish = z.object({ requestId: z.string(), timestamp: z.number(), errorText: z.string().optional() });
const consoleEvent = z.object({
  type: z.string(),
  args: z.array(z.object({ value: z.unknown().optional(), description: z.string().optional() })),
});
const exception = z.object({
  exceptionDetails: z.object({
    text: z.string(),
    exception: z.object({ description: z.string().optional() }).optional(),
  }),
});
function stale(): never {
  throw new AppError(ErrorCode.BrowserRefStale, 'The page or selected evidence has changed');
}
function snippet(text: string) {
  const cleaned = redact(text);
  return cleaned.length > 4096 ? `${cleaned.slice(0, 4096)}…` : cleaned;
}

/** 每个标签只保留当前文档最近的摘要。正文按选择向 Chromium 获取，不保留请求头或原始正文。 */
export function personalEvidence(tab: Tab, clock: Clock) {
  const requests = new Map<string, RequestEntry>();
  const messages: PersonalEvidence['console'] = [];
  function message(level: string, text: string) {
    if (messages.length >= 250) messages.shift();
    messages.push({ id: randomUUID(), level, text: snippet(text), at: clock.now() });
  }
  function receive(event: Extract<BrowserPortEvent, { type: 'browser.cdpEvent' }>) {
    const { method, params } = event;
    switch (method) {
      case 'Page.frameNavigated': {
        const { frame } = z
          .object({ frame: z.object({ parentId: z.string().optional(), loaderId: z.string() }) })
          .parse(params);
        if (frame.parentId !== undefined) break;
        messages.length = 0;
        for (const id of requests.keys()) if (id !== frame.loaderId) requests.delete(id);
        break;
      }
      case 'Runtime.consoleAPICalled': {
        const { type, args } = consoleEvent.parse(params);
        message(
          type,
          args.map((a) => (typeof a.value === 'string' ? a.value : (a.description ?? String(a.value)))).join(' '),
        );
        break;
      }
      case 'Runtime.exceptionThrown': {
        const { exceptionDetails: d } = exception.parse(params);
        message('exception', d.exception?.description ?? d.text);
        break;
      }
      case 'Network.requestWillBeSent': {
        const { requestId, timestamp, request } = sent.parse(params);
        if (!/^https?:/i.test(request.url)) break;
        const oldest = requests.keys().next();
        if (requests.size >= 250 && !oldest.done) requests.delete(oldest.value);
        requests.set(requestId, {
          requestId,
          start: timestamp,
          fact: {
            id: randomUUID(),
            at: clock.now(),
            method: request.method,
            url: redact(request.url),
            status: null,
            duration: null,
            error: null,
            hasPostData: request.hasPostData === true,
            hasResponse: false,
          },
        });
        break;
      }
      case 'Network.responseReceived': {
        const { requestId, response } = received.parse(params);
        const entry = requests.get(requestId);
        if (!entry) break;
        entry.fact.status = response.status;
        entry.fact.hasResponse = /^(text\/|application\/(?:[\w.-]+\+)?(?:json|xml|javascript))/i.test(
          response.mimeType,
        );
        break;
      }
      case 'Network.loadingFailed':
      case 'Network.loadingFinished': {
        const { requestId, timestamp, errorText } = finish.parse(params);
        const entry = requests.get(requestId);
        if (!entry) break;
        entry.fact.duration = Math.round((timestamp - entry.start) * 1000);
        entry.fact.error = errorText ? redact(errorText) : null;
        if (errorText) entry.fact.hasResponse = false;
      }
    }
  }

  const find = (id: string) => [...requests.values()].find((r) => r.fact.id === id) ?? stale();
  const documentId = () => String(tab.documentVersion());
  const ensure = (expected: string) => {
    if (expected !== documentId()) stale();
  };
  const source = (title: string) => ({
    url: redact(tab.url()),
    title: redact(title),
    documentId: documentId(),
    at: clock.now(),
  });
  async function selectedRequest({
    id,
    request,
    response,
  }: z.infer<typeof capturePersonalEvidenceOp.input>['requests'][number]) {
    const { requestId, fact } = find(id);
    const result: PersonalCapture['requests'][number] = { ...fact };
    if (request && fact.hasPostData) {
      const data = await tab.cdp('Network.getRequestPostData', { requestId });
      result.request = snippet(z.object({ postData: z.string() }).parse(data).postData);
    }
    if (response && fact.hasResponse) {
      const data = await tab.cdp('Network.getResponseBody', { requestId });
      const { body, base64Encoded } = z.object({ body: z.string(), base64Encoded: z.boolean() }).parse(data);
      result.response = snippet(base64Encoded ? Buffer.from(body, 'base64').toString('utf8') : body);
    }
    find(id);
    return result;
  }
  return {
    receive,
    ensure,
    list(title: string, element?: FrontendElement): PersonalEvidence {
      return {
        ...source(title),
        element,
        console: [...messages].reverse(),
        requests: [...requests.values()].reverse().map((e) => e.fact),
      };
    },
    async capture(
      input: z.infer<typeof capturePersonalEvidenceOp.input>,
      title: string,
      element?: FrontendElement,
    ): Promise<PersonalCapture> {
      ensure(input.documentId);
      const selected: PersonalCapture = {
        ...source(title),
        element,
        console: input.consoleIds.map((id) => messages.find((m) => m.id === id) ?? stale()),
        requests: await Promise.all(input.requests.map(selectedRequest)),
      };
      if (input.screenshot) selected.image = await maskedScreenshot(tab);
      ensure(input.documentId);
      return selected;
    },
    async search(directory: string, requestId: string) {
      const path = new URL(find(requestId).fact.url).pathname;
      const last = path.split('/').findLast((s) => s.length > 1 && !/^\d+$/.test(s));
      const terms = last ? [path, `/${last}`] : [path];
      // 参数和片段不参与源码定位。优先查完整路由，其次兼容前后端拆分的路由前缀。
      for (const term of new Set(terms)) {
        if (term === '/') continue;
        const { stdout } = await runGit(['grep', '-n', '-z', '-I', '--untracked', '-F', '-e', term, '--', '.'], {
          cwd: directory,
          okExitCodes: [0, 1],
        });
        const items = [];
        for (const row of stdout.split('\n')) {
          const [file, line, text] = row.split('\0');
          if (!file || !line || !text) continue;
          items.push({ path: file, line: Number(line), text: redact(text.trim()).slice(0, 300) });
          if (items.length === 60) break;
        }
        if (items.length) return { items };
      }
      return { items: [] };
    },
  };
}
