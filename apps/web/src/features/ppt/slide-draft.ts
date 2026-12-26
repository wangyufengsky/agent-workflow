import {
  applySlideEdits,
  type DeckDTO,
  type DeckSlideDTO,
  type SlideContent,
  type SlideEdits,
  type SlideLayout,
  slideContentSchema,
  slideEditsSchema,
  slideNotesSchema,
} from '@aw/shared';
import { useQueryClient } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { create } from 'zustand';
import { deckQuery, useUpdateSlide } from './ppt.queries.ts';

export type SlideDraftFields = Omit<SlideEdits, 'layout'> & { notes?: string };
type Draft = {
  updatedAt: number;
  layout: SlideLayout;
  fields: SlideDraftFields;
  saving?: boolean;
  saveAfter?: boolean;
  error?: unknown;
};
const usePageDrafts = create<Record<string, Draft | undefined>>(() => ({}));
const pageKey = (deckId: string, slideId: string) => `${deckId}:${slideId}`;

function preview(content: SlideContent, draft: Draft | undefined) {
  if (!draft || draft.layout !== content.layout) return content;
  return applySlideEdits(content, { ...draft.fields, layout: draft.layout });
}

export function useSlidePreview(id: string, slide: DeckSlideDTO | undefined) {
  const draft = usePageDrafts((s) => slide && s[pageKey(id, slide.id)]);
  const content = slide?.content;
  return {
    draft,
    content: useMemo(() => (content ? preview(content, draft) : null), [content, draft]),
  };
}

// 只保留尚未提交的输入。值改回去后不再参与写入，也不会遮住后续的外部修改。
function omitUnchanged<T extends object>(fields: T, current: T) {
  for (const key in fields) {
    if (JSON.stringify(fields[key] ?? null) === JSON.stringify(current[key] ?? null)) delete fields[key];
  }
}

function editedFields(fields: SlideDraftFields, current: SlideDraftFields) {
  for (const side of ['left', 'right'] as const) {
    const column = fields[side];
    const original = current[side];
    if (column && original) {
      const edits = { ...column };
      omitUnchanged(edits, original);
      if (Object.keys(edits).length) fields[side] = edits;
      else delete fields[side];
    }
  }
  // 表头与行是同一张表，必须一起保留或一起撤回。
  const { columns, rows } = fields;
  omitUnchanged(fields, current);
  if (columns && rows && (fields.columns || fields.rows)) Object.assign(fields, { columns, rows });
  return fields;
}

// 保留输入过程中的空行和空格，到提交时再整理。
function withoutBlankLines(fields: SlideDraftFields) {
  const filled = (text: string) => text.trim() !== '';
  const cleaned = { ...fields };
  if (fields.bullets) cleaned.bullets = fields.bullets.filter(filled);
  if (fields.rows) cleaned.rows = fields.rows.filter((row) => row.length > 1 || row.some(filled));
  for (const side of ['left', 'right'] as const) {
    const column = fields[side];
    if (column?.bullets) cleaned[side] = { ...column, bullets: column.bullets.filter(filled) };
  }
  return cleaned;
}

export type SlideEditorProps = {
  id: string;
  slideId: string;
  updatedAt: number;
  content: SlideContent;
  notes: string;
  onSaved?: () => void;
};

export function useSlideEditor({ id, slideId, updatedAt, content, notes, onSaved }: SlideEditorProps) {
  const key = pageKey(id, slideId);
  const saved = usePageDrafts((s) => s[key]);
  const current: SlideDraftFields = { ...content, notes };
  const [invalid, setInvalid] = useState(false);
  const discard = () => {
    usePageDrafts.setState({ [key]: undefined });
    setInvalid(false);
  };
  const cache = useQueryClient();
  const update = useUpdateSlide();
  const incompatible = saved && saved.layout !== content.layout;
  function setDraft(next: SlideDraftFields) {
    const fields = { ...saved?.fields, ...next };
    // 在途时改回原值仍然是一次编辑。等写入完成后用实际保存的页面判断还剩哪些修改。
    if (!saved?.saving) editedFields(fields, current);
    if (!Object.keys(fields).length) return discard();
    usePageDrafts.setState({
      [key]: { ...saved, updatedAt: saved?.updatedAt ?? updatedAt, layout: content.layout, fields, saveAfter: false },
    });
  }
  function commit() {
    if (!saved || incompatible || usePageDrafts.getState()[key] !== saved) return;
    if (saved.saving) {
      // 完整页再次失焦时，等前一次写入后再按新页计算本次修改。
      usePageDrafts.setState({ [key]: { ...saved, saveAfter: true } });
      return;
    }
    void write(saved, content, notes);
  }
  async function write(draft: Draft, base: SlideContent, baseNotes: string) {
    const { notes, ...values } = withoutBlankLines(draft.fields);
    const edits = slideEditsSchema.safeParse({ layout: base.layout, ...values });
    if (
      !edits.success ||
      !slideContentSchema.safeParse(applySlideEdits(base, edits.data)).success ||
      (notes !== undefined && !slideNotesSchema.safeParse(notes).success)
    )
      return setInvalid(true);
    const { layout, ...parsed } = edits.data;
    const { notes: script, ...changes } = editedFields(
      { ...parsed, ...(notes !== undefined && { notes: notes.trim() }) },
      { ...base, notes: baseNotes },
    );
    if (script === undefined && !Object.keys(changes).length) return discard();
    setInvalid(false);
    // 两个入口共用页草稿中的在途状态。一个入口卸载后仍由这次请求收尾。
    const sent = { ...draft, saving: true, error: undefined };
    usePageDrafts.setState({ [key]: sent });
    let result: DeckDTO;
    let queued: Draft | undefined;
    let refreshed: DeckSlideDTO | undefined;
    try {
      result = await update.mutateAsync({
        id,
        slideId,
        content: { layout, ...changes },
        ...(script !== undefined && { notes: script }),
      });
      // 离开文稿后，失效的详情不会自动重读。只在还有一次失焦保存时复核这一页。
      queued = usePageDrafts.getState()[key];
      if (queued?.saveAfter) {
        const latestDeck = await cache.fetchQuery({ ...deckQuery(id), staleTime: Number.POSITIVE_INFINITY });
        refreshed = latestDeck.slides.find((item) => item.id === slideId);
      }
    } catch (error) {
      const latest = usePageDrafts.getState()[key];
      if (latest) usePageDrafts.setState({ [key]: { ...latest, saving: false, error } });
      return;
    }
    const latest = usePageDrafts.getState()[key];
    if (latest === sent) {
      discard();
      onSaved?.();
      return;
    }
    const page = result.slides.find((item) => item.id === slideId);
    if (!latest || !page?.content) return;
    const fields = editedFields({ ...latest.fields }, { ...page.content, notes: page.notes });
    if (!Object.keys(fields).length) return discard();
    const remaining = { updatedAt: page.updatedAt, layout, fields };
    usePageDrafts.setState({ [key]: remaining });
    if (latest === queued && refreshed?.updatedAt === page.updatedAt) await write(remaining, page.content, page.notes);
  }
  return {
    draft: preview(content, saved),
    script: saved?.fields.notes ?? notes,
    current,
    saved,
    invalid,
    incompatible,
    changed: saved && !saved.saving && saved.updatedAt !== updatedAt,
    setDraft,
    discard,
    commit,
  };
}
