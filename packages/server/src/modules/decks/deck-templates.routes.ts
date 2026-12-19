import { createReadStream } from 'node:fs';
import {
  API_PREFIX,
  AppError,
  DECK_TEMPLATE_NAME_HEADER,
  type DeckTemplateParseResultDTO,
  deckTemplateRoleSchema,
  ErrorCode,
} from '@aw/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { parseInput } from '../../core/http/errors.ts';
import type { DeckTemplatesService } from './deck-templates.service.ts';

const OCTET_STREAM = 'application/octet-stream';

function templateFileNameOf(header: unknown): string {
  const encoded = parseInput(z.string().min(1), header);
  let name: string;
  try {
    name = decodeURIComponent(encoded);
  } catch {
    throw new AppError(ErrorCode.ValidationFailed, 'Malformed template file name', {
      header: DECK_TEMPLATE_NAME_HEADER,
    });
  }
  return parseInput(z.string().trim().min(1).max(255), name);
}

/**
 * Binary upload/parse and asset delivery routes for imported PPT templates.
 * Mirrors `attachments.routes.ts`: raw `application/octet-stream` body with URL-encoded file name header.
 */
export function registerDeckTemplateRoutes(server: FastifyInstance, templates: DeckTemplatesService): void {
  void server.register(async (scope) => {
    scope.addContentTypeParser(OCTET_STREAM, (_req, _payload, done) => done(null));

    scope.post(`${API_PREFIX}/deck-templates/parse`, async (req, reply): Promise<DeckTemplateParseResultDTO> => {
      const length = req.headers['content-length'];
      const parsed = await templates.parseUpload(
        templateFileNameOf(req.headers[DECK_TEMPLATE_NAME_HEADER]),
        req.raw,
        length === undefined ? undefined : Number(length),
      );
      return reply.code(201).send(parsed);
    });

    scope.get(`${API_PREFIX}/deck-templates/drafts/:draftId/candidates/:candidateId/preview`, async (req, reply) => {
      const { draftId, candidateId } = parseInput(
        z.object({ draftId: z.string().min(1), candidateId: z.string().min(1) }),
        req.params,
      );
      const { bytes, mime } = templates.draftCandidateAsset(draftId, candidateId);
      return reply.type(mime).header('x-content-type-options', 'nosniff').send(bytes);
    });

    scope.get(`${API_PREFIX}/deck-templates/:id/assets/:role`, async (req, reply) => {
      const { id, role } = parseInput(z.object({ id: z.string().min(1), role: deckTemplateRoleSchema }), req.params);
      const { path, mime } = templates.asset(id, role);
      return reply.type(mime).header('x-content-type-options', 'nosniff').send(createReadStream(path));
    });
  });
}
