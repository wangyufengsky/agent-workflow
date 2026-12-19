import { randomUUID } from 'node:crypto';
import {
  AppError,
  DECK_TEMPLATE_BYTES_MAX,
  DECK_TEMPLATE_COUNT_MAX,
  type DeckTemplateDTO,
  type DeckTemplateSnapshotDTO,
  deckTemplateSchema,
  ErrorCode,
} from '@aw/shared';
import type { Clock } from '../../core/clock.ts';
import type { Db } from '../../core/db/database.ts';
import { createDeckTemplatesRepo } from './deck-templates.repo.ts';
import { parsePptxTemplate, templateNameFromFilename } from './ppt-template.parser.ts';

export type DeckTemplatesServiceDeps = {
  db: Db;
  clock: Clock;
};

const tooLarge = () =>
  new AppError(ErrorCode.DeckTemplateTooLarge, 'The PPTX exceeds the upload size limit', {
    limit: DECK_TEMPLATE_BYTES_MAX,
  });

async function collectUpload(body: AsyncIterable<Uint8Array>, declaredBytes: number | undefined): Promise<Buffer> {
  if (declaredBytes !== undefined) {
    if (!Number.isSafeInteger(declaredBytes) || declaredBytes < 0) {
      throw new AppError(ErrorCode.ValidationFailed, 'Invalid Content-Length header');
    }
    if (declaredBytes > DECK_TEMPLATE_BYTES_MAX) throw tooLarge();
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of body) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > DECK_TEMPLATE_BYTES_MAX) throw tooLarge();
    chunks.push(bytes);
  }
  const [only] = chunks;
  if (chunks.length === 1 && only !== undefined) return only;
  return Buffer.concat(chunks, size);
}

/** 自定义 PPT 模板目录；原始 PPTX 只在内存中解析，目录项与文稿快照互不依赖。 */
export function createDeckTemplatesService({ db, clock }: DeckTemplatesServiceDeps) {
  const repo = createDeckTemplatesRepo(db);

  function assertCapacity(): void {
    if (repo.count() >= DECK_TEMPLATE_COUNT_MAX) {
      throw new AppError(
        ErrorCode.DeckTemplateLimitReached,
        `At most ${DECK_TEMPLATE_COUNT_MAX} custom PPT templates can be saved`,
        { limit: DECK_TEMPLATE_COUNT_MAX },
      );
    }
  }

  return {
    /** 最近创建的模板在前。 */
    list(): DeckTemplateDTO[] {
      return repo.list();
    },

    /** 校验并解析上传，成功后保存模板外观；解析失败不会留下目录记录或文件。 */
    async createFromPptx(
      filename: string,
      body: AsyncIterable<Uint8Array>,
      declaredBytes?: number,
    ): Promise<DeckTemplateDTO> {
      assertCapacity();
      if (declaredBytes !== undefined && declaredBytes > DECK_TEMPLATE_BYTES_MAX) throw tooLarge();
      templateNameFromFilename(filename);
      const bytes = await collectUpload(body, declaredBytes);
      const parsed = await parsePptxTemplate(filename, bytes);
      assertCapacity();
      const template = deckTemplateSchema.parse({
        id: randomUUID(),
        name: parsed.name,
        palette: parsed.palette,
        fontFamily: parsed.fontFamily,
        decorations: parsed.decorations,
        createdAt: clock.now(),
      });
      repo.insert(template);
      return template;
    },

    /** 复制目录模板为文稿使用的不可变快照（不含目录创建时间）。 */
    snapshot(id: string): DeckTemplateSnapshotDTO {
      const template = repo.find(id);
      if (template === undefined) {
        throw new AppError(ErrorCode.DeckTemplateNotFound, `No PPT template ${id}`, { id });
      }
      const { createdAt: _createdAt, ...snapshot } = template;
      return snapshot;
    },

    /** 只删除模板目录项；已有文稿保存的是独立快照。 */
    delete(id: string): void {
      if (repo.find(id) === undefined) {
        throw new AppError(ErrorCode.DeckTemplateNotFound, `No PPT template ${id}`, { id });
      }
      repo.delete(id);
    },
  };
}
export type DeckTemplatesService = ReturnType<typeof createDeckTemplatesService>;
