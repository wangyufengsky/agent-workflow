import {
  DECK_MATERIALS_MAX_CHARS,
  DECK_MAX_SLIDES,
  type DeckMaterialInput,
  DeckMaterialKind,
  type DeckTemplateDTO,
  GitReviewTarget,
  SlideLayout,
  THEME_IDS,
  ThemeId,
} from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { type FormEvent, type KeyboardEvent, useState } from 'react';
import { ApiError } from '../../api/client.ts';
import { MOD_KEY } from '../../app/platform.ts';
import { ROUTES } from '../../app/routes.ts';
import { Button } from '../../components/button.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { PPT_COPY as C } from '../../copy/ppt.ts';
import { THEME_LABEL } from '../../copy/themes.ts';
import { resolveTheme } from '../../theme/apply-theme.ts';
import { designQuery } from '../designs/designs.queries.ts';
import { gitReviewQuery } from '../git/git.queries.ts';
import { knowledgeConversationQuery } from '../knowledge/knowledge.queries.ts';
import { ModelPicker } from '../knowledge/model-picker.tsx';
import { type CodeChoice, CodeSourcePicker, codeSource } from '../projects/code-source.tsx';
import { projectsQuery } from '../projects/projects.queries.ts';
import { useSettings } from '../settings/settings.queries.ts';
import { taskQuery } from '../tasks/tasks.queries.ts';
import { MaterialsPicker, typedChars } from './materials-picker.tsx';
import styles from './ppt.module.css';
import { useCreateDeck } from './ppt.queries.ts';
import { SlideView } from './slide/slide-view.tsx';
import { TemplateManagerDialog } from './template-manager-dialog.tsx';
import { deckTemplatesQuery, useResolvedDeckTemplate } from './template-queries.ts';

const THEME_THUMB_WIDTH = 168;

function TemplateThumbOption({
  template,
  selected,
  onSelect,
}: {
  template: DeckTemplateDTO;
  selected: boolean;
  onSelect(): void;
}) {
  const { resolved } = useResolvedDeckTemplate(template.id);
  return (
    <label className={selected ? `${styles.themeOption} ${styles.themeOn}` : styles.themeOption}>
      <input className="sr" type="radio" name="deck-theme" checked={selected} onChange={onSelect} />
      <SlideView
        content={{ layout: SlideLayout.Cover, title: template.name, subtitle: C.title }}
        theme={ThemeId.Default}
        template={resolved}
        width={THEME_THUMB_WIDTH}
      />
      <span className="hint">
        {template.name}
        {template.isDefault ? `（${C.templates.defaultBadge}）` : ''}
      </span>
    </label>
  );
}

import type { NewDeckSearch } from './ppt-search.ts';

export { newDeckSearchSchema } from './ppt-search.ts';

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
  const templates = useQuery(deckTemplatesQuery).data ?? [];
  const [templatesOpen, setTemplatesOpen] = useState(false);
  const [briefDraft, setBrief] = useState<string>();
  const [materials, setMaterials] = useState<DeckMaterialInput[]>(() => prefilled(search));
  const [chosenProject, setChosenProject] = useState<string | null>();
  const [autoCount, setAutoCount] = useState(true);
  const [count, setCount] = useState(8);
  const [theme, setTheme] = useState<ThemeId>(() =>
    resolveTheme(settings['ui.theme'], window.matchMedia('(prefers-color-scheme: dark)').matches),
  );
  // undefined = follow configured default imported template (if any); null = built-in theme; string = explicit template.
  const [chosenTemplateId, setChosenTemplateId] = useState<string | null | undefined>(undefined);
  const defaultTemplateId = templates.find((t) => t.isDefault)?.id ?? null;
  const selectedTemplateId = chosenTemplateId === undefined ? defaultTemplateId : chosenTemplateId;
  const [model, setModel] = useState(settings['ai.defaultModel']);
  const create = useCreateDeck();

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
  const [choice, setChoice] = useState<CodeChoice>();
  const location = codeSource(projectId, choice);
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
    if (problem !== undefined || sourceUnavailable || create.isPending) return;
    create.mutate(
      {
        brief: brief.trim(),
        ...(projectId === null ? {} : { projectId, ...location }),
        materials,
        ...(autoCount ? {} : { slideCount: count }),
        theme,
        templateId: selectedTemplateId,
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
        {projectId && (
          <CodeSourcePicker projectId={projectId} workspaceId={location.workspaceId} onChange={setChoice} />
        )}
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
          <div className="row">
            <span className="label">{C.theme}</span>
            <span className="grow" />
            <Button type="button" size="sm" variant="ghost" icon="layers" onClick={() => setTemplatesOpen(true)}>
              {C.templates.importButton}
            </Button>
          </div>
          <div className={styles.themes} role="radiogroup" aria-label={C.theme}>
            {templates.map((tpl) => (
              <TemplateThumbOption
                key={tpl.id}
                template={tpl}
                selected={selectedTemplateId === tpl.id}
                onSelect={() => setChosenTemplateId(tpl.id)}
              />
            ))}
            {THEME_IDS.map((id) => (
              <label
                key={id}
                className={
                  selectedTemplateId === null && theme === id
                    ? `${styles.themeOption} ${styles.themeOn}`
                    : styles.themeOption
                }
              >
                <input
                  className="sr"
                  type="radio"
                  name="deck-theme"
                  checked={selectedTemplateId === null && theme === id}
                  onChange={() => {
                    setTheme(id);
                    setChosenTemplateId(null);
                  }}
                />
                <SlideView
                  content={{ layout: SlideLayout.Cover, title: THEME_LABEL[id], subtitle: C.title }}
                  theme={id}
                  width={THEME_THUMB_WIDTH}
                />
                <span className="hint">{THEME_LABEL[id]}</span>
              </label>
            ))}
          </div>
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
            disabled={problem !== undefined || sourceUnavailable}
          >
            {C.generateOutline}
            <span className="kbd">
              {MOD_KEY}
              {C.submitShortcut}
            </span>
          </Button>
        </div>
      </form>
      <TemplateManagerDialog
        open={templatesOpen}
        onOpenChange={setTemplatesOpen}
        onImported={(tpl) => setChosenTemplateId(tpl.id)}
      />
    </div>
  );
}
