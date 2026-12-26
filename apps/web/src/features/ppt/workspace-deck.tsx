import { type DeckSlideDTO, DeckStatus, isAttemptActive, type ThemeId } from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useLayoutEffect, useRef } from 'react';
import { ROUTES } from '../../app/routes.ts';
import { Button } from '../../components/button.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { IconButton } from '../../components/icon-button.tsx';
import { MATERIALS_COPY as C } from '../../copy/collaboration-materials.ts';
import { COMMON_COPY } from '../../copy/common.ts';
import { PPT_COPY as P } from '../../copy/ppt.ts';
import { CollaborationOrigin } from '../assistant/collaboration-origin.tsx';
import { ResultDetails } from '../assistant/result-details.tsx';
import { rememberDeckPage, useDeckPages } from '../assistant/work-position.ts';
import { useTabScroll } from '../assistant/workspace-state.ts';
import { WorkspaceSource } from '../projects/code-source.tsx';
import { slideTitle } from './deck-status.ts';
import styles from './ppt.module.css';
import { deckQuery, useGenerateDeck } from './ppt.queries.ts';
import { RunBanner } from './run-banner.tsx';
import { SlideView } from './slide/slide-view.tsx';
import { useWidth } from './slide/use-width.ts';
import { useSlidePreview } from './slide-draft.ts';
import { SlideFields } from './slide-fields.tsx';
import { type ResolvedDeckTemplate, useResolvedDeckTemplate } from './template-queries.ts';

function revealEditor(editor: HTMLDivElement | null) {
  editor?.scrollIntoView({ block: 'nearest' });
}

function PagePreview({
  page,
  theme,
  template,
}: {
  page: DeckSlideDTO;
  theme: ThemeId;
  template: ResolvedDeckTemplate | null;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const width = useWidth(ref);
  return (
    <div className={styles.previewPage} ref={ref}>
      {width > 0 && (
        <SlideView width={width} content={page.content} theme={theme} template={template} placeholder={page.title} />
      )}
    </div>
  );
}

export function WorkspaceDeck({ owner, id }: { owner: string; id: string }) {
  const data = useQuery(deckQuery(id));
  const { resolved: resolvedTemplate } = useResolvedDeckTemplate(data.data?.templateId);
  const pageId = useDeckPages((pages) => pages[id]?.slideId);
  const generate = useGenerateDeck();
  const scroll = useTabScroll(owner);
  const heading = useRef<HTMLHeadingElement>(null);
  const slides = data.data?.slides ?? [];
  const selected = pageId ? slides.findIndex((s) => s.id === pageId) : 0;
  const slide = slides[selected];
  const previous = useRef(pageId);
  useLayoutEffect(() => {
    if (pageId !== previous.current) heading.current?.scrollIntoView({ block: 'nearest' });
    previous.current = pageId;
  }, [pageId]);
  const { draft, content } = useSlidePreview(id, slide);
  const savedContent = slide?.content;
  if (data.isError) return <ErrorState error={data.error} onRetry={() => void data.refetch()} />;
  if (data.isPending) return <p className="hint">{COMMON_COPY.loading}</p>;
  const deck = data.data;
  const latest = deck.runs.at(-1);
  const busy = !!latest && isAttemptActive(latest.attempt.status);
  const choose = (page: DeckSlideDTO | undefined) => {
    if (!page) return;
    rememberDeckPage(id, page.id);
  };
  return (
    <div className={styles.workspaceDeck} ref={scroll}>
      <div className="row wrap">
        <span className="hint grow">{P.title}</span>
        <span className={styles.deckStage}>{P.status[deck.status]}</span>
      </div>
      <div className={styles.deckPage}>
        <h2 ref={heading} className={styles.deckTitle}>
          {deck.title}
        </h2>
        <WorkspaceSource id={deck.workspaceId} location={deck.runs.at(-1)?.codeLocation} />
        <RunBanner deck={deck} />
        {deck.slides.length > 0 &&
          (slide ? (
            <>
              {slide.content ? (
                <PagePreview theme={deck.theme} template={resolvedTemplate} page={{ ...slide, content }} />
              ) : (
                <div>
                  <strong>{slide.title}</strong>
                  <ul>
                    {slide.points.map((point) => (
                      <li key={point}>{point}</li>
                    ))}
                  </ul>
                </div>
              )}
              <div className={styles.pager}>
                <IconButton
                  icon="chevLeft"
                  label={C.previous}
                  disabled={!deck.slides[selected - 1]}
                  onClick={() => choose(deck.slides[selected - 1])}
                />
                <span className="hint">{C.step(slide.seq, deck.slides.length)}</span>
                <IconButton
                  icon="chevRight"
                  label={C.next}
                  disabled={!deck.slides[selected + 1]}
                  onClick={() => choose(deck.slides[selected + 1])}
                />
              </div>
            </>
          ) : (
            <span role="alert">{C.missingSlide}</span>
          ))}
      </div>
      {deck.slides.length > 0 && (
        <>
          <span className="hint">{C.toc}</span>
          <ol className={styles.deckOutline} aria-label={C.outline}>
            {deck.slides.map((page) => (
              <li key={page.id}>
                <button type="button" aria-current={page === slide ? 'page' : undefined} onClick={() => choose(page)}>
                  <span className="hint mono">{String(page.seq).padStart(2, '0')}</span>
                  {slideTitle(page)}
                </button>
              </li>
            ))}
          </ol>
          {deck.status === DeckStatus.OutlineReady && (
            <Button
              variant="primary"
              pending={generate.isPending}
              disabled={busy}
              onClick={() => generate.mutate({ id, model: latest?.model ?? null })}
            >
              {P.confirmOutline}
            </Button>
          )}
          {generate.isError && <ErrorState error={generate.error} />}
          {slide && savedContent && (
            <ResultDetails key={slide.id} initiallyOpen={!!draft} label={C.edit}>
              {(close) => (
                <div ref={revealEditor} className={styles.pageEditor}>
                  <SlideFields
                    compact
                    id={id}
                    slideId={slide.id}
                    updatedAt={slide.updatedAt}
                    content={savedContent}
                    notes={slide.notes}
                    disabled={busy}
                    onSaved={close}
                  />
                </div>
              )}
            </ResultDetails>
          )}
        </>
      )}
      <footer className={styles.deckLinks}>
        <CollaborationOrigin kind="deck" id={id} conversationId={owner} />
        <Link className="btn sm" to={ROUTES.pptDeck} params={{ deckId: id }} search={{ slide: slide?.id ?? pageId }}>
          {C.fullDeck}
        </Link>
      </footer>
    </div>
  );
}
