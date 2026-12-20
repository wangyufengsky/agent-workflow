import {
  DECK_TEMPLATE_ROLES,
  type DeckTemplateAssignments,
  type DeckTemplateDTO,
  type DeckTemplateParseResultDTO,
  DeckTemplateRole,
  type SlideContent,
  SlideLayout,
  ThemeId,
} from '@aw/shared';
import { useMutation, useQuery } from '@tanstack/react-query';
import { type ChangeEvent, useMemo, useRef, useState } from 'react';
import { getImageDataUrl } from '../../api/client.ts';
import { Button } from '../../components/button.tsx';
import { Dialog } from '../../components/dialog.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { toast } from '../../components/toast.tsx';
import { PPT_COPY as C } from '../../copy/ppt.ts';
import styles from './ppt.module.css';
import { SlideView } from './slide/slide-view.tsx';
import {
  deckTemplatesQuery,
  draftCandidatePreviewUrl,
  parseDeckTemplateFile,
  type ResolvedDeckTemplate,
  useCreateDeckTemplate,
  useDeleteDeckTemplate,
  useResolvedDeckTemplate,
  useUpdateDeckTemplate,
} from './template-queries.ts';

const T = C.templates;

const SAMPLE_BY_ROLE: Record<DeckTemplateRole, SlideContent> = {
  [DeckTemplateRole.Cover]: {
    layout: SlideLayout.Cover,
    title: '季度经营复盘与**数智化**升级',
    subtitle: '客户经营与产品交付专题汇报',
  },
  [DeckTemplateRole.Section]: {
    layout: SlideLayout.Section,
    title: '第一部分 · **核心进展**',
    subtitle: '重点目标达成与项目落地回顾',
  },
  [DeckTemplateRole.Content]: {
    layout: SlideLayout.Bullets,
    title: '本季度重点推进的三件事',
    bullets: [
      '**客户覆盖扩大**：重点区域服务渗透率稳步提升',
      '**交付质量提升**：标准方案按期上线率达到 98%',
      '**效率持续改善**：跨团队协同响应时间缩短',
    ],
  },
  [DeckTemplateRole.Ending]: {
    layout: SlideLayout.Ending,
    title: '感谢聆听',
    subtitle: '欢迎交流与指正 · Q&A',
  },
};

function SavedTemplateRow({
  template,
  onSelect,
}: {
  template: DeckTemplateDTO;
  onSelect?: (template: DeckTemplateDTO) => void;
}) {
  const { resolved } = useResolvedDeckTemplate(template.id);
  const update = useUpdateDeckTemplate();
  const remove = useDeleteDeckTemplate();
  const [confirming, setConfirming] = useState(false);

  const roleSummary = DECK_TEMPLATE_ROLES.filter((r) => template.roles[r] !== null)
    .map((r) => T.roleLabels[r].split('（')[0])
    .join(' · ');

  return (
    <div className={styles.tplCard} data-testid="deck-template-card">
      <div className={styles.tplThumb}>
        <SlideView
          content={{ layout: SlideLayout.Cover, title: template.name, subtitle: C.title }}
          theme={ThemeId.Default}
          template={resolved}
          width={148}
        />
      </div>
      <div className="col grow">
        <div className="row wrap">
          <strong>{template.name}</strong>
          {template.isDefault && <span className="chip">{T.defaultBadge}</span>}
        </div>
        <span className="hint">{roleSummary}</span>
        {template.sourceFileName !== null && (
          <span className="hint ellipsis">
            {T.sourcePrefix}
            {template.sourceFileName}
          </span>
        )}
        <div className="row wrap">
          {onSelect !== undefined && (
            <Button size="sm" variant="primary" onClick={() => onSelect(template)}>
              使用
            </Button>
          )}
          <Button
            size="sm"
            pending={update.isPending}
            onClick={() => update.mutate({ id: template.id, setAsDefault: !template.isDefault })}
          >
            {template.isDefault ? T.unsetDefault : T.setDefault}
          </Button>
          {confirming ? (
            <>
              <Button
                size="sm"
                variant="danger"
                pending={remove.isPending}
                onClick={() =>
                  remove.mutate(template.id, {
                    onSuccess: () => {
                      setConfirming(false);
                      toast(T.deletedToast);
                    },
                  })
                }
              >
                {C.delete}
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setConfirming(false)}>
                {C.cancel}
              </Button>
            </>
          ) : (
            <Button size="sm" variant="ghost" icon="trash" onClick={() => setConfirming(true)}>
              {C.delete}
            </Button>
          )}
        </div>
        {confirming && <p className="hint">{T.deleteConfirmBody(template.name)}</p>}
        {(update.isError || remove.isError) && <ErrorState error={update.error ?? remove.error} />}
      </div>
    </div>
  );
}

function DraftSlotPreview({
  draft,
  role,
  candidateId,
  staticVisual,
  onChange,
  onStaticVisualChange,
}: {
  draft: DeckTemplateParseResultDTO;
  role: DeckTemplateRole;
  candidateId: string | null;
  staticVisual?: boolean;
  onChange(next: string | null): void;
  onStaticVisualChange?(next: boolean): void;
}) {
  const candidate = candidateId === null ? null : (draft.candidates.find((c) => c.id === candidateId) ?? null);
  const preview = useQuery({
    queryKey: ['deck-template-draft-preview', draft.draftId, candidate?.id ?? 'none'],
    queryFn: () =>
      candidate?.roleSpec.hasImage
        ? getImageDataUrl(draftCandidatePreviewUrl(draft.draftId, candidate.id))
        : Promise.resolve(undefined),
    enabled: Boolean(candidate?.roleSpec.hasImage),
    staleTime: Number.POSITIVE_INFINITY,
  });

  const resolved = useMemo<ResolvedDeckTemplate | null>(() => {
    if (candidate === null) return null;
    const spec = staticVisual === undefined ? candidate.roleSpec : { ...candidate.roleSpec, staticVisual };
    return {
      template: {
        id: draft.draftId,
        name: draft.suggestedName,
        sourceFileName: draft.sourceFileName,
        palette: draft.palette,
        roles: {
          cover: spec,
          section: spec,
          content: spec,
          ending: spec,
        },
        isDefault: false,
        createdAt: 0,
        updatedAt: 0,
      },
      assets: preview.data !== undefined ? { [role]: preview.data } : {},
    };
  }, [candidate, draft, preview.data, role, staticVisual]);

  return (
    <div className={styles.tplSlot}>
      <label className="field">
        <span className="label">{T.roleLabels[role]}</span>
        <select
          className="select"
          aria-label={T.roleLabels[role]}
          value={candidateId ?? ''}
          onChange={(e) => onChange(e.target.value === '' ? null : e.target.value)}
        >
          {role === DeckTemplateRole.Ending && <option value="">{T.endingNone}</option>}
          {draft.candidates.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </select>
      </label>
      {candidate !== null ? (
        <SlideView content={SAMPLE_BY_ROLE[role]} theme={ThemeId.Default} template={resolved} width={220} />
      ) : (
        <div className={styles.tplEmptySlot}>{T.endingNone}</div>
      )}
      {role === DeckTemplateRole.Ending && candidate !== null && candidate.roleSpec.hasImage && (
        <label className="check">
          <input
            type="checkbox"
            checked={staticVisual === true}
            onChange={(e) => onStaticVisualChange?.(e.target.checked)}
          />
          {T.endingStaticVisual}
        </label>
      )}
    </div>
  );
}

/**
 * Reusable modal for importing `.pptx`/`.potx` templates (with 4-role auto-parsing) and managing saved templates.
 */
export function TemplateManagerDialog({
  open,
  onOpenChange,
  onImported,
}: {
  open: boolean;
  onOpenChange(open: boolean): void;
  onImported?: (template: DeckTemplateDTO) => void;
}) {
  const templates = useQuery(deckTemplatesQuery);
  const createTemplate = useCreateDeckTemplate();
  const fileInput = useRef<HTMLInputElement>(null);

  const [draft, setDraft] = useState<DeckTemplateParseResultDTO | null>(null);
  const [name, setName] = useState('');
  const [assignments, setAssignments] = useState<DeckTemplateAssignments | null>(null);
  const [endingStaticVisual, setEndingStaticVisual] = useState(false);
  const [setAsDefault, setSetAsDefault] = useState(true);

  const parse = useMutation({
    mutationFn: parseDeckTemplateFile,
    onSuccess: (result) => {
      setDraft(result);
      setName(result.suggestedName);
      setAssignments(result.assignments);
      const endingCandidate =
        result.assignments.ending === null
          ? undefined
          : result.candidates.find((c) => c.id === result.assignments.ending);
      setEndingStaticVisual(endingCandidate?.roleSpec.staticVisual === true);
      setSetAsDefault((templates.data?.length ?? 0) === 0);
    },
  });

  const onFileSelected = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (file !== undefined) parse.mutate(file);
  };

  const resetDraft = () => {
    setDraft(null);
    setAssignments(null);
    setEndingStaticVisual(false);
    parse.reset();
    createTemplate.reset();
  };

  const handleClose = (nextOpen: boolean) => {
    if (!nextOpen) resetDraft();
    onOpenChange(nextOpen);
  };

  const saveDraft = () => {
    if (draft === null || assignments === null || name.trim() === '') return;
    createTemplate.mutate(
      {
        name: name.trim(),
        draftId: draft.draftId,
        assignments,
        ...(assignments.ending !== null
          ? { roleOverrides: { [DeckTemplateRole.Ending]: { staticVisual: endingStaticVisual } } }
          : {}),
        setAsDefault,
      },
      {
        onSuccess: (saved) => {
          toast(T.savedToast);
          resetDraft();
          if (onImported !== undefined) {
            onImported(saved);
            onOpenChange(false);
          }
        },
      },
    );
  };

  const paletteSwatches = draft
    ? [
        ['底色', draft.palette.bg],
        ['卡片', draft.palette.surface],
        ['文字', draft.palette.ink],
        ['主色', draft.palette.accent],
        ['强调底', draft.palette.fill],
      ]
    : [];

  return (
    <Dialog
      open={open}
      onOpenChange={handleClose}
      title={T.dialogTitle}
      description={T.dialogDesc}
      footer={
        draft !== null && assignments !== null ? (
          <>
            <Button onClick={resetDraft}>{T.reupload}</Button>
            <Button
              variant="primary"
              disabled={name.trim() === ''}
              pending={createTemplate.isPending}
              onClick={saveDraft}
            >
              {T.saveTemplate}
            </Button>
          </>
        ) : (
          <Button onClick={() => handleClose(false)}>{C.cancel}</Button>
        )
      }
    >
      <input
        ref={fileInput}
        type="file"
        accept=".pptx,.potx"
        className="sr"
        aria-label={T.pickFile}
        onChange={onFileSelected}
      />

      {draft === null || assignments === null ? (
        <div className="col">
          <div className="row">
            <Button variant="primary" icon="plus" pending={parse.isPending} onClick={() => fileInput.current?.click()}>
              {parse.isPending ? T.parsing : T.importButton}
            </Button>
          </div>
          {parse.isError && <ErrorState error={parse.error} />}
          {templates.isError && <ErrorState error={templates.error} onRetry={() => void templates.refetch()} />}
          {templates.isSuccess && templates.data.length === 0 && <p className="hint">{T.empty}</p>}
          <div className="col">
            {templates.data?.map((tpl) => (
              <SavedTemplateRow
                key={tpl.id}
                template={tpl}
                {...(onImported === undefined
                  ? {}
                  : {
                      onSelect: (chosen) => {
                        onImported(chosen);
                        onOpenChange(false);
                      },
                    })}
              />
            ))}
          </div>
        </div>
      ) : (
        <div className="col">
          <div className="row wrap">
            <label className="field grow">
              <span className="label">{T.name}</span>
              <input className="input" value={name} onChange={(e) => setName(e.target.value)} />
            </label>
          </div>
          <label className="check">
            <input type="checkbox" checked={setAsDefault} onChange={(e) => setSetAsDefault(e.target.checked)} />
            {T.setAsDefault}
          </label>
          {draft.warnings.map((w) => (
            <p key={w} className="hint">
              {w}
            </p>
          ))}
          <div className={styles.tplPaletteRow}>
            <span className="hint">{T.paletteTitle}：</span>
            {paletteSwatches.map(([label, hex]) => (
              <span key={label} className={styles.tplSwatch}>
                <span className={styles.tplSwatchDot} style={{ background: hex }} />
                {label}
              </span>
            ))}
          </div>
          <div className={styles.tplSlotGrid}>
            {DECK_TEMPLATE_ROLES.map((role) => (
              <DraftSlotPreview
                key={role}
                draft={draft}
                role={role}
                candidateId={assignments[role]}
                {...(role === DeckTemplateRole.Ending
                  ? {
                      staticVisual: endingStaticVisual,
                      onStaticVisualChange: setEndingStaticVisual,
                    }
                  : {})}
                onChange={(next) => {
                  if (role === DeckTemplateRole.Ending) {
                    setAssignments({ ...assignments, ending: next });
                    const picked = next === null ? undefined : draft.candidates.find((c) => c.id === next);
                    setEndingStaticVisual(picked?.roleSpec.staticVisual === true);
                  } else if (next !== null) {
                    setAssignments({ ...assignments, [role]: next });
                  }
                }}
              />
            ))}
          </div>
          {createTemplate.isError && <ErrorState error={createTemplate.error} />}
        </div>
      )}
    </Dialog>
  );
}
