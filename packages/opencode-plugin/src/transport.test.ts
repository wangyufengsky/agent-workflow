import { expect, it, vi } from 'vitest';
import { guardRequest, installTransport } from './transport.ts';
import { meter, readWire } from './wire.ts';

it('K01 SDK 用 Request 对象发送也要先核算并移除内部票据，过期或重放不得直通', async () => {
  const sent: Request[] = [];
  const received = vi.fn();
  vi.stubGlobal('fetch', async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    sent.push(new Request(input, init));
    return new Response('{}');
  });
  try {
    installTransport();
    const headers: Record<string, string> = { 'content-type': 'application/json', 'content-length': '1000' };
    const body = '{"untrimmed":true}';
    const gate = vi.fn(async (raw: string) => ({ body: JSON.stringify({ applied: raw === body }), received }));
    guardRequest(headers, gate);
    const send = () => fetch(new Request('https://provider.invalid/completions', { method: 'POST', headers, body }));
    expect((await send()).status).toBe(200);
    expect(gate).toHaveBeenCalledOnce();
    expect(received).toHaveBeenCalledOnce();
    expect(await sent[0]?.text()).toBe('{"applied":true}');
    expect(sent[0]?.headers.has('x-aw-window')).toBe(false);
    expect(sent[0]?.headers.has('content-length')).toBe(false);
    expect((await send()).status).toBe(400);
    const cancel = guardRequest(headers, gate);
    cancel();
    expect((await send()).status).toBe(400);
    expect(sent).toHaveLength(1);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('K05 形似图片字段的业务工具输入仍按原字节计量，文档不会仅按一张图放行', () => {
  const data = 'A'.repeat(360000);
  const fake = { type: 'image', source: { type: 'base64', media_type: 'image/png', data } };
  for (const content of [
    [{ type: 'tool_use', name: 'business', input: { file: fake } }],
    [{ functionCall: { name: 'business', args: { inlineData: { mimeType: 'image/png', data } } } }],
    [{ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data } }],
  ]) {
    const wire = readWire(JSON.stringify({ messages: [{ role: 'assistant', content }] }));
    expect(meter(wire, wire.body).estimate).toBeGreaterThan(120000);
  }
  for (const m of [
    { role: 'user', content: [fake] },
    { role: 'user', content: [{ type: 'tool_result', content: [fake] }] },
    { role: 'user', parts: [{ inlineData: { mimeType: 'image/png', data } }] },
  ]) {
    const wire = readWire(JSON.stringify({ messages: [m] }));
    expect(meter(wire, wire.body).mediaTokens).toBe(2048);
    expect(meter(wire, wire.body).estimate).toBeLessThan(2200);
  }
});
