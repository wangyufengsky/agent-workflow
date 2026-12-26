import { AttemptStatus, DeckMaterialKind, DeckRunKind } from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { getRouteApi, Link } from '@tanstack/react-router';
import { useLayoutEffect, useState } from 'react';
import { ROUTE_IDS, ROUTES } from '../../app/routes.ts';
import { ErrorState } from '../../components/error-state.tsx';
import { COLLABORATION_COPY } from '../../copy/collaboration.ts';
import { MATERIALS_COPY } from '../../copy/collaboration-materials.ts';
import { COMMON_COPY } from '../../copy/common.ts';
import { PPT_COPY as C } from '../../copy/ppt.ts';
import { CollaborationOrigin } from '../assistant/collaboration-origin.tsx';
import { rememberDeckPage } from '../assistant/work-position.ts';
import { ModelPicker } from '../knowledge/model-picker.tsx';
import { useSettings } from '../settings/settings.queries.ts';
import { AiRecord } from './ai-record.tsx';
import { DeckHeader } from './deck-header.tsx';
import { OutlineEditor } from './outline-editor.tsx';
import styles from './ppt.module.css';
import { deckQuery, useDeleteSlide } from './ppt.queries.ts';
import { RunBanner } from './run-banner.tsx';
import { SlidesStage } from './slides-stage.tsx';

const route = getRouteApi(ROUTE_IDS.pptDeck);

/** One PPT's workspace (23 §2.4): the outline until it is confirmed, then the pages with their preview. */
export function PptDeckPage() {
  const { deckId } = route.useParams();
  const { slide, details } = route.useSearch();
  const settings = useSettings();
  const deck = useQuery(deckQuery(deckId));
  // 删除广播可能先于回执卸载编辑区，删除操作由仍在当前文稿的页面持有。
  const remove = useDeleteSlide();
  const page = slide ? deck.data?.slides.find((s) => s.id === slide) : deck.data?.slides[0];
  const pageId = page?.id;
  useLayoutEffect(() => {
    if (pageId) rememberDeckPage(deckId, pageId);
  }, [deckId, pageId]);
  const latestModel = deck.data?.runs.at(-1)?.model;
  // The next AI work keeps the model of the one before unless the user picks another (like knowledge, D67 ④).
  const [chosenModel, setModel] = useState<string | null | undefined>(undefined);
  const model = chosenModel === undefined ? (latestModel ?? settings['ai.defaultModel']) : chosenModel;

  const deleting = remove.isPending && remove.variables.id === deckId && remove.variables.slideId === slide;
  if (deck.isPending || (deleting && !page)) return <p className="hint page">{COMMON_COPY.loading}</p>;
  if (deck.isError) {
    return (
      <div className="page narrow">
        <ErrorState error={deck.error} onRetry={() => void deck.refetch()} />
      </div>
    );
  }
  const d = deck.data;
  if (slide && !page)
    return (
      <div className="page narrow">
        <p role="alert">{COLLABORATION_COPY.missingSlide}</p>
        <div className="row">
          <CollaborationOrigin kind="deck" id={deckId} />
          <Link className="btn sm" to={ROUTES.pptDeck} params={{ deckId }} search={{}}>
            {MATERIALS_COPY.fullDeck}
          </Link>
        </div>
      </div>
    );
  const artifactSources = d.materials.filter((material) => material.kind === DeckMaterialKind.Artifact);
  const detailed = details === true;
  // A new outline from the AI replaces the draft being edited.
  const outlineVersion = d.runs
    .filter((r) => r.kind === DeckRunKind.Outline && r.attempt.status === AttemptStatus.Succeeded)
    .at(-1)?.id;

  return (
    <div className={`page ${styles.workspace}`}>
      <DeckHeader deck={d} details={details === true} />
      <CollaborationOrigin
        kind="deck"
        id={d.id}
        selection={() => ({
          ref: { kind: 'deck', id: d.id, slideId: page?.id },
          label: COLLABORATION_COPY.page(d.title, page?.seq),
        })}
      />
      {artifactSources.length > 0 && (
        <section className="row wrap" aria-label={C.artifactSources}>
          <span className="hint">{C.artifactSources}</span>
          {artifactSources.map(({ id, refId, artifactVersionId, title }) =>
            refId === null || artifactVersionId === null ? (
              <span key={id}>{title}</span>
            ) : (
              <Link
                key={id}
                to={ROUTES.task}
                params={{ taskId: refId }}
                search={{ artifactVersion: artifactVersionId }}
              >
                {title}
              </Link>
            ),
          )}
        </section>
      )}
      <RunBanner deck={d} />
      <div className="row">
        <span className="hint">{C.model}</span>
        <ModelPicker value={model} projectId={d.project === null ? null : d.project.id} onChange={setModel} />
      </div>
      {d.outlineConfirmed ? (
        <SlidesStage deck={d} selectedId={pageId} model={model} remove={remove} />
      ) : (
        <OutlineEditor key={outlineVersion ?? 'none'} deck={d} model={model} />
      )}
      {detailed && <AiRecord deck={d} />}
    </div>
  );
}
