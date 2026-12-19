import {
  DECK_MATERIALS_MAX_CHARS,
  DECK_MAX_SLIDES,
  DECK_THEME_IDS,
  DEFAULT_DECK_THEME,
  type DeckMaterialInput,
  DeckMaterialKind,
  type DeckTemplateDTO,
  DeckThemeId,
  GitReviewTarget,
  SlideLayout,
} from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { type FormEvent, type KeyboardEvent, useState } from 'react';
import { z } from 'zod';
import { ApiError } from '../../api/client.ts';
import { MOD_KEY } from '../../app/platform.ts';
import { ROUTES } from '../../app/routes.ts';
import { Button } from '../../components/button.tsx';
import { Dialog } from '../../components/dialog.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { Icon } from '../../components/icon.tsx';
import { toast } from '../../components/toast.tsx';
import { PPT_COPY as C } from '../../copy/ppt.ts';
import { DECK_THEME_LABEL } from '../../copy/themes.ts';
import { designQuery } from '../designs/designs.queries.ts';
import { gitReviewQuery } from '../git/git.queries.ts';
import { knowledgeConversationQuery } from '../knowledge/knowledge.queries.ts';
import { ModelPicker } from '../knowledge/model-picker.tsx';
import { projectsQuery } from '../projects/projects.queries.ts';
import { useSettings } from '../settings/settings.queries.ts';
import { taskQuery } from '../tasks/tasks.queries.ts';
import { MaterialsPicker, typedChars } from './materials-picker.tsx';
import styles from './ppt.module.css';
import { deckTemplatesQuery, useCreateDeck, useDeleteDeckTemplate, useUploadDeckTemplate } from './ppt.queries.ts';
import { SlideView } from './slide/slide-view.tsx';

const THEME_THUMB_WIDTH = 168;

export const newDeckSearchSchema = z.object({
  projectId: z.string().optional(),
  taskId: z.string().optional(),
  artifactVersionId: z.uuid().optional(),
  knowledgeConversationId: z.string().optional(),
  kind: z.enum([DeckMaterialKind.Design, DeckMaterialKind.GitReview]).optional(),
  refId: z.string().min(1).optional(),
});

type NewDeckSearch = z.infer<typeof newDeckSearchSchema>;
type ThemeChoice = { kind: 'builtin'; id: DeckThemeId } | { kind: 'template'; id: string };

/** Materials given in the address (23 §2.5). */
function prefilled(search: NewDeckSearch): DeckMaterialInput[] {
  return [
    ...(search.taskId === undefined
      ? []
      : search.artifactVersionId === undefined
        ? [{ kind: DeckMaterialKind.Task, taskId: search.taskId } as const]
        : [
            {
              kind: DeckMaterialKind.Artifact,
              taskId: search.taskId,
              artifactVersionId: search.artifactVersionId,
            } as const,
          ]),
    ...(search.knowledgeConversationId === undefined
      ? []
      : [{ kind: DeckMaterialKind.Knowledge, conversationId: search.knowledgeConversationId } as const]),
    ...(search.kind === undefined || search.refId === undefined ? [] : [{ kind: search.kind, refId: search.refId }]),
  ];
}

/** 「做一份 PPT」(23 §2.3): brief, material, number of pages, theme and model; the AI writes the outline first. */
export function PptNewPage({ search }: { search: NewDeckSearch }) {
  const navigate = useNavigate();
  const settings = useSettings();
  const projects = useQuery(projectsQuery).data ?? [];
  const [briefDraft, setBrief] = useState<string>();
  const [materials, setMaterials] = useState<DeckMaterialInput[]>(() => prefilled(search));
  const [chosenProject, setChosenProject] = useState<string | null>();
  const [autoCount, setAutoCount] = useState(true);
  const [count, setCount] = useState(8);
  const [themeChoice, setThemeChoice] = useState<ThemeChoice>({ kind: 'builtin', id: DEFAULT_DECK_THEME });
  const [model, setModel] = useState(settings['ai.defaultModel']);
  const [deleting, setDeleting] = useState<DeckTemplateDTO>();
  const create = useCreateDeck();
  const templates = useQuery(deckTemplatesQuery);
  const uploadTemplate = useUploadDeckTemplate();
  const removeTemplate = useDeleteDeckTemplate();

  const taskId = search.taskId;
  const conversationId = search.knowledgeConversationId;
  const prefillTask = useQuery({ ...taskQuery(taskId ?? ''), enabled: taskId !== undefined });
  const prefillConversation = useQuery({
    ...knowledgeConversationQuery(conversationId ?? ''),
    enabled: conversationId !== undefined,
  });
  const isDesign = search.kind === DeckMaterialKind.Design && search.refId !== undefined;
  const isReview = search.kind === DeckMaterialKind.GitReview && search.refId !== undefined;
  const prefillDesign = useQuery({ ...designQuery(search.refId ?? ''), enabled: isDesign });
  const prefillReview = useQuery({ ...gitReviewQuery(search.refId ?? ''), enabled: isReview });
  const source = isDesign ? prefillDesign : isReview ? prefillReview : undefined;
  const projectHint = projects.find((p) => p.id === search.projectId)?.id;
  const fromMaterial = projectHint ?? prefillTask.data?.project.id ?? prefillConversation.data?.project.id ?? null;
  const projectId =
    chosenProject === undefined ? (source?.data === undefined ? fromMaterial : source.data.projectId) : chosenProject;
  const comparison = prefillReview.data?.target === GitReviewTarget.Compare;
  const brief =
    briefDraft ?? (isDesign ? C.designBrief : isReview ? (comparison ? C.comparisonBrief : C.reviewBrief) : '');
  const hasLinkedMaterial = materials.some(
    (m) => m.kind === DeckMaterialKind.Design || m.kind === DeckMaterialKind.GitReview,
  );
  const sourceUnavailable = hasLinkedMaterial && source?.data === undefined;

  const chars = typedChars(materials);
  const problem =
    brief.trim() === ''
      ? C.needBrief
      : chars > DECK_MATERIALS_MAX_CHARS
        ? C.tooMuch(chars, DECK_MATERIALS_MAX_CHARS)
        : undefined;

  const submit = (e?: FormEvent) => {
    e?.preventDefault();
    if (problem !== undefined || sourceUnavailable || create.isPending || uploadTemplate.isPending) return;
    create.mutate(
      {
        brief: brief.trim(),
        ...(projectId === null ? {} : { projectId }),
        materials,
        ...(autoCount ? {} : { slideCount: count }),
        ...(themeChoice.kind === 'template' ? { templateId: themeChoice.id } : { theme: themeChoice.id }),
        model,
      },
      { onSuccess: (deck) => void navigate({ to: ROUTES.pptDeck, params: { deckId: deck.id } }) },
    );
  };
  const materialChars = create.error instanceof ApiError ? create.error.details?.materialChars : undefined;
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) submit();
  };

  return (
    <div className="page">
      <div className="page-head">
        <div className="grow">
          <h1 className="title">{C.newTitle}</h1>
          <p className="lede">{C.newLede}</p>
        </div>
      </div>
      <form className="card pad col" onSubmit={submit} onKeyDown={onKeyDown} aria-label={C.newTitle}>
        <div className="field">
          <label className="label" htmlFor="deck-brief">
            {C.brief}
          </label>
          <textarea
            id="deck-brief"
            className="textarea"
            rows={4}
            placeholder={C.briefPlaceholder}
            value={brief}
            onChange={(e) => setBrief(e.target.value)}
          />
          <div className={styles.examples}>
            {C.briefExamples.map((text) => (
              <button key={text} type="button" className="chip" onClick={() => setBrief(text)}>
                {text}
              </button>
            ))}
          </div>
        </div>
        <MaterialsPicker
          projects={projects}
          projectId={projectId}
          materials={materials}
          onProject={setChosenProject}
          onChange={setMaterials}
          linkedTitle={prefillDesign.data?.title ?? prefillReview.data?.label}
          comparison={comparison}
        />
        {hasLinkedMaterial && source?.isError && (
          <ErrorState error={source.error} onRetry={() => void source.refetch()} />
        )}
        <div className="field">
          <span className="label">{C.slideCount}</span>
          <div className="row" role="radiogroup" aria-label={C.slideCount}>
            <label className="check">
              <input type="radio" checked={autoCount} onChange={() => setAutoCount(true)} />
              {C.slideCountAuto}
            </label>
            <label className="check">
              <input type="radio" checked={!autoCount} onChange={() => setAutoCount(false)} />
              {C.slideCountFixed}
            </label>
            <input
              className={`input ${styles.countInput}`}
              type="number"
              min={1}
              max={DECK_MAX_SLIDES}
              aria-label={C.slideCount}
              value={count}
              disabled={autoCount}
              onChange={(e) => setCount(Math.min(DECK_MAX_SLIDES, Math.max(1, Number(e.target.value))))}
            />
            <span className="hint">{C.slideCountUnit}</span>
          </div>
        </div>
        <div className="field">
          <span className="label">{C.theme}</span>
          <div className={styles.themes} role="radiogroup" aria-label={C.theme}>
            {DECK_THEME_IDS.map((id) => (
              <label
                key={id}
                className={
                  themeChoice.kind === 'builtin' && themeChoice.id === id
                    ? `${styles.themeOption} ${styles.themeOn}`
                    : styles.themeOption
                }
              >
                <input
                  className="sr"
                  type="radio"
                  name="deck-theme"
                  checked={themeChoice.kind === 'builtin' && themeChoice.id === id}
                  onChange={() => setThemeChoice({ kind: 'builtin', id })}
                />
                <SlideView
                  content={{ layout: SlideLayout.Cover, title: DECK_THEME_LABEL[id], subtitle: C.title }}
                  theme={id}
                  width={THEME_THUMB_WIDTH}
                />
                <span className="hint">{DECK_THEME_LABEL[id]}</span>
              </label>
            ))}
            {(templates.data?.items ?? []).map((template) => (
              <div key={template.id} className={styles.themeItem}>
                <label
                  className={
                    themeChoice.kind === 'template' && themeChoice.id === template.id
                      ? `${styles.themeOption} ${styles.themeOn}`
                      : styles.themeOption
                  }
                >
                  <input
                    className="sr"
                    type="radio"
                    name="deck-theme"
                    checked={themeChoice.kind === 'template' && themeChoice.id === template.id}
                    onChange={() => setThemeChoice({ kind: 'template', id: template.id })}
                  />
                  <SlideView
                    content={{ layout: SlideLayout.Cover, title: template.name, subtitle: C.title }}
                    theme={DeckThemeId.Default}
                    template={template}
                    width={THEME_THUMB_WIDTH}
                  />
                  <span className="hint">{template.name}</span>
                </label>
                <button
                  type="button"
                  className={`${styles.themeDelete} icon-btn`}
                  aria-label={C.deleteTemplate(template.name)}
                  title={C.deleteTemplate(template.name)}
                  onClick={() => {
                    removeTemplate.reset();
                    setDeleting(template);
                  }}
                >
                  <Icon name="trash" size="sm" />
                </button>
              </div>
            ))}
          </div>
          <div className="row wrap">
            <label className="btn secondary sm" aria-disabled={uploadTemplate.isPending || create.isPending}>
              <input
                className="sr"
                type="file"
                accept=".pptx,application/vnd.openxmlformats-officedocument.presentationml.presentation"
                aria-label={C.addTemplate}
                disabled={uploadTemplate.isPending || create.isPending || removeTemplate.isPending}
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  e.target.value = '';
                  if (file === undefined) return;
                  uploadTemplate.mutate(file, {
                    onSuccess: (template) => {
                      setThemeChoice({ kind: 'template', id: template.id });
                      toast(C.templateSaved);
                    },
                  });
                }}
              />
              {uploadTemplate.isPending ? <span className="spin" aria-hidden="true" /> : <Icon name="plus" size="sm" />}
              {uploadTemplate.isPending ? C.uploadingTemplate : C.addTemplate}
            </label>
            <span className="hint grow">{C.templateHint}</span>
          </div>
          {templates.isError && <ErrorState error={templates.error} onRetry={() => void templates.refetch()} />}
          {uploadTemplate.isError && <ErrorState error={uploadTemplate.error} />}
        </div>
        {create.isError && (
          <ErrorState
            error={create.error}
            message={typeof materialChars === 'number' ? C.tooMuch(materialChars, DECK_MATERIALS_MAX_CHARS) : undefined}
          />
        )}
        <div className="row">
          <span className="hint">{C.model}</span>
          <ModelPicker value={model} projectId={projectId} onChange={setModel} />
          <span className="grow" />
          {problem !== undefined && <span className="hint">{problem}</span>}
          <Button
            type="submit"
            variant="primary"
            icon="sparkle"
            pending={create.isPending}
            disabled={problem !== undefined || sourceUnavailable || uploadTemplate.isPending}
          >
            {C.generateOutline}
            <span className="kbd">
              {MOD_KEY}
              {C.submitShortcut}
            </span>
          </Button>
        </div>
      </form>
      <Dialog
        open={deleting !== undefined}
        onOpenChange={(open) => {
          if (!open) {
            setDeleting(undefined);
            removeTemplate.reset();
          }
        }}
        title={deleting === undefined ? '' : C.deleteTemplateTitle(deleting.name)}
        description={C.deleteTemplateBody}
        footer={
          <>
            <Button onClick={() => setDeleting(undefined)}>{C.cancel}</Button>
            <Button
              variant="danger"
              pending={removeTemplate.isPending}
              disabled={deleting === undefined}
              onClick={() => {
                if (deleting === undefined) return;
                removeTemplate.mutate(deleting.id, {
                  onSuccess: () => {
                    if (themeChoice.kind === 'template' && themeChoice.id === deleting.id) {
                      setThemeChoice({ kind: 'builtin', id: DEFAULT_DECK_THEME });
                    }
                    toast(C.templateDeleted);
                    setDeleting(undefined);
                  },
                });
              }}
            >
              {C.delete}
            </Button>
          </>
        }
      >
        {removeTemplate.isError && <ErrorState error={removeTemplate.error} />}
      </Dialog>
    </div>
  );
}
