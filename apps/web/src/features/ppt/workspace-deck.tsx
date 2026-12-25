import { type DeckSlideDTO, DeckStatus, isAttemptActive, type ThemeId } from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useRef } from 'react';
import { ROUTES } from '../../app/routes.ts';
import { Button } from '../../components/button.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { IconButton } from '../../components/icon-button.tsx';
import { MATERIALS_COPY as C } from '../../copy/collaboration-materials.ts';
import { COMMON_COPY } from '../../copy/common.ts';
import { PPT_COPY as P } from '../../copy/ppt.ts';
import { CollaborationOrigin } from '../assistant/collaboration-origin.tsx';
import { ResultDetails } from '../assistant/result-details.tsx';
import { currentTab, openWorkspaceTab, useTabScroll, useWorkbench } from '../assistant/workspace-state.ts';
import { WorkspaceSource } from '../projects/code-source.tsx';
import { slideTitle } from './deck-status.ts';
import styles from './ppt.module.css';
import { deckQuery, useGenerateDeck, useUpdateSlide } from './ppt.queries.ts';
import { RunBanner } from './run-banner.tsx';
import { SlideView } from './slide/slide-view.tsx';
import { useWidth } from './slide/use-width.ts';
import { clearPageDraft, hasPageDraft, SlideFields } from './slide-fields.tsx';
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
  const current = currentTab(useWorkbench(owner));
  const generate = useGenerateDeck();
  const edit = useUpdateSlide();
  const scroll = useTabScroll(owner);
  const heading = useRef<HTMLHeadingElement>(null);
  if (data.isError) return <ErrorState error={data.error} onRetry={() => void data.refetch()} />;
  if (data.isPending) return <p className="hint">{COMMON_COPY.loading}</p>;
  if (current?.kind !== 'deck') return null;
  const deck = data.data;
  const selected = current.pageId ? deck.slides.findIndex((s) => s.id === current.pageId) : 0;
  const slide = deck.slides[selected];
  const latest = deck.runs.at(-1);
  const busy = !!latest && isAttemptActive(latest.attempt.status);
  const choose = (page: DeckSlideDTO | undefined) => {
    if (!page) return;
    openWorkspaceTab(owner, { ...current, pageId: page.id });
    heading.current?.scrollIntoView({ block: 'nearest' });
  };
  const draftKey = slide ? `${owner}:${id}:${slide.id}:${slide.updatedAt}` : '';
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
                <PagePreview theme={deck.theme} template={resolvedTemplate} page={slide} />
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
            <span className="hint">{C.missingSlide}</span>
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
          {slide?.content && (
            <ResultDetails key={draftKey} initiallyOpen={hasPageDraft(draftKey)} label={C.edit}>
              <div ref={revealEditor} className={styles.pageEditor}>
                <SlideFields
                  draftKey={draftKey}
                  content={slide.content}
                  disabled={busy || edit.isPending}
                  onSave={(content) =>
                    edit.mutate(
                      { id, slideId: slide.id, content, notes: slide.notes },
                      { onSuccess: () => clearPageDraft(draftKey) },
                    )
                  }
                />
                {edit.isError && <ErrorState error={edit.error} />}
              </div>
            </ResultDetails>
          )}
        </>
      )}
      <footer className={styles.deckLinks}>
        <CollaborationOrigin kind="deck" id={id} conversationId={owner} />
        <Link className="btn sm" to={ROUTES.pptDeck} params={{ deckId: id }} search={{ slide: slide?.id }}>
          {C.fullDeck}
        </Link>
      </footer>
    </div>
  );
}
