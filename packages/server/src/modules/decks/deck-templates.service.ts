import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import {
  AppError,
  type CreateDeckTemplateRequest,
  DECK_TEMPLATE_BYTES_MAX,
  DECK_TEMPLATE_DRAFT_TTL_MS,
  DECK_TEMPLATE_ROLES,
  DECK_TEMPLATES_DIR,
  type DeckTemplateAssetMime,
  type DeckTemplateDTO,
  type DeckTemplateParseResultDTO,
  DeckTemplateRole,
  type DeckTemplateRoleSpec,
  type DeckTemplateRoles,
  ErrorCode,
  ServerEventType,
  type UpdateDeckTemplateRequest,
} from '@aw/shared';
import type { Clock } from '../../core/clock.ts';
import type { Db } from '../../core/db/database.ts';
import type { UnitOfWork } from '../../core/db/unit-of-work.ts';
import type { SettingsService } from '../settings/index.ts';
import { createDeckTemplatesRepo, type DeckTemplateRecord } from './deck-templates.repo.ts';
import { type ParsedTemplateDraft, parsePptxTemplate } from './template-parser.ts';

export type DeckTemplatesServiceDeps = {
  db: Db;
  unit: UnitOfWork;
  clock: Clock;
  settings: SettingsService;
  dataDir: string;
};

type CachedDraft = {
  expiresAt: number;
  parsed: ParsedTemplateDraft;
};

const EXT_FOR_MIME: Record<DeckTemplateAssetMime, string> = {
  'image/png': 'png',
  'image/svg+xml': 'svg',
};

async function readStreamBounded(stream: Readable, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const raw of stream as AsyncIterable<Buffer | string>) {
    const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    total += chunk.length;
    if (total > maxBytes) {
      throw new AppError(ErrorCode.DeckTemplateTooLarge, 'Template file exceeds size limit', { limit: maxBytes });
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** Manages imported PPT templates: parsing `.pptx`/`.potx` drafts, storing role chrome assets, and CRUD. */
export function createDeckTemplatesService(deps: DeckTemplatesServiceDeps) {
  const { unit, clock, settings } = deps;
  const repo = createDeckTemplatesRepo(deps.db);
  const rootDir = join(realpathSync(deps.dataDir), DECK_TEMPLATES_DIR);
  mkdirSync(rootDir, { recursive: true });

  const drafts = new Map<string, CachedDraft>();

  const pruneDrafts = () => {
    const now = clock.now();
    for (const [id, entry] of drafts) {
      if (entry.expiresAt <= now) drafts.delete(id);
    }
  };

  const publish = () => unit.publish({ type: ServerEventType.DeckTemplatesUpdated, data: {} });

  const toDto = (record: DeckTemplateRecord): DeckTemplateDTO => ({
    ...record,
    isDefault: settings.get('ppt.defaultTemplateId') === record.id,
  });

  function mustFind(id: string): DeckTemplateRecord {
    const record = repo.find(id);
    if (record === undefined) throw new AppError(ErrorCode.DeckTemplateNotFound, `No PPT template ${id}`, { id });
    return record;
  }

  function mustFindDraft(draftId: string): ParsedTemplateDraft {
    pruneDrafts();
    const cached = drafts.get(draftId);
    if (cached === undefined) {
      throw new AppError(ErrorCode.DeckTemplateDraftNotFound, `No PPT template draft ${draftId}`, { draftId });
    }
    return cached.parsed;
  }

  function assetPath(templateId: string, role: DeckTemplateRole, mime: DeckTemplateAssetMime): string {
    return join(rootDir, templateId, `${role}.${EXT_FOR_MIME[mime]}`);
  }

  return {
    list(): DeckTemplateDTO[] {
      return repo.list().map(toDto);
    },

    get(id: string): DeckTemplateDTO {
      return toDto(mustFind(id));
    },

    findRecord(id: string): DeckTemplateRecord | undefined {
      return repo.find(id);
    },

    async parseUpload(
      fileName: string,
      stream: Readable,
      declaredLength?: number,
    ): Promise<DeckTemplateParseResultDTO> {
      if (declaredLength !== undefined && Number.isFinite(declaredLength) && declaredLength > DECK_TEMPLATE_BYTES_MAX) {
        throw new AppError(ErrorCode.DeckTemplateTooLarge, 'Template file exceeds size limit', {
          limit: DECK_TEMPLATE_BYTES_MAX,
        });
      }
      const bytes = await readStreamBounded(stream, DECK_TEMPLATE_BYTES_MAX);
      return this.parseBuffer(fileName, bytes);
    },

    async parseBuffer(fileName: string, bytes: Buffer): Promise<DeckTemplateParseResultDTO> {
      pruneDrafts();
      const parsed = await parsePptxTemplate(bytes, fileName);
      const draftId = randomUUID();
      drafts.set(draftId, { expiresAt: clock.now() + DECK_TEMPLATE_DRAFT_TTL_MS, parsed });
      return { draftId, ...parsed.result };
    },

    draftCandidateAsset(draftId: string, candidateId: string): { bytes: Buffer; mime: DeckTemplateAssetMime } {
      const draft = mustFindDraft(draftId);
      const asset = draft.assets.get(candidateId);
      if (asset === undefined) {
        throw new AppError(ErrorCode.DeckTemplateNotFound, `No preview asset for candidate ${candidateId}`, {
          draftId,
          candidateId,
        });
      }
      return asset;
    },

    create(request: CreateDeckTemplateRequest): DeckTemplateDTO {
      const draft = mustFindDraft(request.draftId);
      const byId = new Map(draft.result.candidates.map((c) => [c.id, c]));

      const resolveRole = (role: DeckTemplateRole, candidateId: string): DeckTemplateRoleSpec => {
        const candidate = byId.get(candidateId);
        if (candidate === undefined) {
          throw new AppError(ErrorCode.ValidationFailed, `Unknown template candidate ${candidateId}`, {
            role,
            candidateId,
          });
        }
        const override = request.roleOverrides?.[role];
        const asset = draft.assets.get(candidateId);
        const merged: DeckTemplateRoleSpec = {
          ...candidate.roleSpec,
          ...(override?.frame !== undefined ? { frame: override.frame } : {}),
          ...(override?.titleBox !== undefined ? { titleBox: override.titleBox } : {}),
          ...(override?.subtitleBox !== undefined ? { subtitleBox: override.subtitleBox } : {}),
          ...(override?.bg !== undefined ? { bg: override.bg } : {}),
          ...(override?.ink !== undefined ? { ink: override.ink } : {}),
          ...(override?.sub !== undefined ? { sub: override.sub } : {}),
          ...(override?.accent !== undefined ? { accent: override.accent } : {}),
          ...(override?.titleSize !== undefined ? { titleSize: override.titleSize } : {}),
          ...(override?.subtitleSize !== undefined ? { subtitleSize: override.subtitleSize } : {}),
          ...(override?.align !== undefined ? { align: override.align } : {}),
          ...(override?.staticVisual !== undefined ? { staticVisual: override.staticVisual } : {}),
          ...(override?.sourceLabel !== undefined ? { sourceLabel: override.sourceLabel } : {}),
          hasImage: asset !== undefined,
          ...(asset !== undefined ? { imageMime: asset.mime } : {}),
        };
        return merged;
      };

      const id = randomUUID();
      const roles: DeckTemplateRoles = {
        [DeckTemplateRole.Cover]: resolveRole(DeckTemplateRole.Cover, request.assignments.cover),
        [DeckTemplateRole.Section]: resolveRole(DeckTemplateRole.Section, request.assignments.section),
        [DeckTemplateRole.Content]: resolveRole(DeckTemplateRole.Content, request.assignments.content),
        [DeckTemplateRole.Ending]:
          request.assignments.ending === null ? null : resolveRole(DeckTemplateRole.Ending, request.assignments.ending),
      };

      const tplDir = join(rootDir, id);
      mkdirSync(tplDir, { recursive: true });
      try {
        for (const role of DECK_TEMPLATE_ROLES) {
          const candidateId = request.assignments[role];
          if (candidateId === null) continue;
          const asset = draft.assets.get(candidateId);
          if (asset !== undefined) {
            writeFileSync(assetPath(id, role, asset.mime), asset.bytes);
          }
        }

        const now = clock.now();
        const record: DeckTemplateRecord = {
          id,
          name: request.name,
          sourceFileName: draft.result.sourceFileName,
          palette: request.palette ?? draft.result.palette,
          roles,
          createdAt: now,
          updatedAt: now,
        };

        unit.transact(() => {
          repo.insert(record);
          publish();
        });
      } catch (err) {
        rmSync(tplDir, { recursive: true, force: true });
        throw err;
      }

      if (request.setAsDefault === true) {
        settings.update({ 'ppt.defaultTemplateId': id });
      }
      drafts.delete(request.draftId);
      return toDto(mustFind(id));
    },

    update(request: UpdateDeckTemplateRequest): DeckTemplateDTO {
      const existing = mustFind(request.id);
      const now = clock.now();
      const hasRowPatch = request.name !== undefined || request.palette !== undefined || request.roles !== undefined;
      if (hasRowPatch) {
        unit.transact(() => {
          repo.update(existing.id, {
            ...(request.name === undefined ? {} : { name: request.name }),
            ...(request.palette === undefined ? {} : { palette: request.palette }),
            ...(request.roles === undefined ? {} : { roles: request.roles }),
            updatedAt: now,
          });
          publish();
        });
      }
      if (request.setAsDefault === true) {
        settings.update({ 'ppt.defaultTemplateId': existing.id });
        if (!hasRowPatch) publish();
      } else if (request.setAsDefault === false && settings.get('ppt.defaultTemplateId') === existing.id) {
        settings.update({ 'ppt.defaultTemplateId': null });
        if (!hasRowPatch) publish();
      }
      return toDto(mustFind(existing.id));
    },

    delete(id: string): void {
      mustFind(id);
      unit.transact(() => {
        repo.clearDeckReferences(id);
        repo.delete(id);
        publish();
      });
      if (settings.get('ppt.defaultTemplateId') === id) {
        settings.update({ 'ppt.defaultTemplateId': null });
      }
      rmSync(join(rootDir, id), { recursive: true, force: true });
    },

    asset(id: string, role: DeckTemplateRole): { path: string; mime: DeckTemplateAssetMime } {
      const record = mustFind(id);
      const spec = record.roles[role];
      if (spec === null || !spec.hasImage || spec.imageMime === undefined) {
        throw new AppError(ErrorCode.DeckTemplateNotFound, `Template ${id} has no asset for role ${role}`, {
          id,
          role,
        });
      }
      const path = assetPath(id, role, spec.imageMime);
      if (!existsSync(path)) {
        throw new AppError(ErrorCode.DeckTemplateNotFound, `Template asset file missing on disk`, { id, role });
      }
      return { path, mime: spec.imageMime };
    },
  };
}

export type DeckTemplatesService = ReturnType<typeof createDeckTemplatesService>;
