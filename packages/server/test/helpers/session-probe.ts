import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { Clock } from '../../src/core/clock.ts';

export async function sessionProbe(clock: Pick<Clock, 'now'>, initialBuild: 'pending' | 'failed' = 'pending') {
  const id = randomUUID();
  const hits: { path: string; at: number }[] = [];
  let response: number | undefined;
  let service = 0,
    build = 0;
  const server = createServer((req, res) => {
    const path = req.url ?? '';
    hits.push({ path, at: clock.now() });
    res.setHeader('content-type', 'application/json');
    if (req.method === 'GET' && path === '/builds/' + id) {
      res.end(
        JSON.stringify({ id, status: ++build < 3 ? initialBuild : 'success', internal: 'TEST_INTERNAL_DO_NOT_SEND' }),
      );
    } else if (req.method === 'GET' && path === '/ready') {
      res.statusCode = response ?? (++service < 2 ? 503 : 200);
      res.end('{"internal":"TEST_INTERNAL_DO_NOT_SEND"}');
    } else if (path === '/move') {
      res.writeHead(302, { Location: '/ready' });
      res.end();
    } else if (path === '/wrong') {
      res.end(JSON.stringify({ id: randomUUID(), status: 'success' }));
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No probe address');
  const origin = 'http://127.0.0.1:' + address.port;
  return {
    hits,
    respond(status: number) {
      response = status;
    },
    id,
    origin,
    build: { kind: 'build' as const, id, url: origin + '/builds/' + id },
    service: { kind: 'service' as const, id: 'health', url: origin + '/ready' },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
