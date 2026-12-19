import { API_PREFIX, AppError, DECK_TEMPLATE_NAME_HEADER, ErrorCode } from '@aw/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { parseInput } from '../../core/http/errors.ts';
import type { DeckTemplatesService } from './deck-templates.service.ts';

const OCTET_STREAM = 'application/octet-stream';

function nameOf(header: unknown): string {
  const encoded = parseInput(z.string(), header);
  try {
    return decodeURIComponent(encoded);
  } catch {
    throw new AppError(ErrorCode.ValidationFailed, 'Malformed PPT template name', {
      header: DECK_TEMPLATE_NAME_HEADER,
    });
  }
}

function declaredBytesOf(header: string | undefined): number | undefined {
  if (header === undefined) return undefined;
  if (!/^\d+$/.test(header)) {
    throw new AppError(ErrorCode.ValidationFailed, 'Invalid Content-Length header');
  }
  const bytes = Number(header);
  if (!Number.isSafeInteger(bytes)) {
    throw new AppError(ErrorCode.ValidationFailed, 'Invalid Content-Length header');
  }
  return bytes;
}

/** 原始 PPTX 上传不是 JSON 操作；请求体由服务流式读取并自身限制大小。 */
export function registerDeckTemplateRoutes(server: FastifyInstance, templates: DeckTemplatesService): void {
  void server.register(async (scope) => {
    scope.addContentTypeParser(OCTET_STREAM, (_req, _payload, done) => done(null));
    scope.post(`${API_PREFIX}/deck-templates`, async (req, reply) => {
      const template = await templates.createFromPptx(
        nameOf(req.headers[DECK_TEMPLATE_NAME_HEADER]),
        req.raw,
        declaredBytesOf(req.headers['content-length']),
      );
      return reply.code(201).send(template);
    });
  });
}
