import { type DeckSlideDTO, DeckStatus, isAttemptActive, type ThemeId } from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useRef } from 'react';
import { ROUTES } from '../../app/routes.ts';
import { Button } from '../../components/button.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { MATERIALS_COPY as C } from '../../copy/collaboration-materials.ts';
import { COMMON_COPY } from '../../copy/common.ts';
import { PPT_COPY as P } from '../../copy/ppt.ts';
import { CollaborationOrigin } from '../assistant/collaboration-origin.tsx';
import { currentTab, openWorkspaceTab, useTabScroll, useWorkbench } from '../assistant/workspace-state.ts';
import { deckCounts, deckStatusLabel, slideTitle } from './deck-status.ts';
import styles from './ppt.module.css';
import { deckQuery, useGenerateDeck, useUpdateSlide } from './ppt.queries.ts';
import { RunBanner } from './run-banner.tsx';
import { SlideView } from './slide/slide-view.tsx';
import { useWidth } from './slide/use-width.ts';
import { clearPageDraft, SlideFields } from './slide-fields.tsx';

function PagePreview({ page, theme }: { page: DeckSlideDTO; theme: ThemeId }) {
  const ref = useRef<HTMLDivElement>(null);
  const width = useWidth(ref);
  return (
    <div ref={ref}>
      {width > 0 && <SlideView width={width} content={page.content} theme={theme} placeholder={page.title} />}
    </div>
  );
}

export function WorkspaceDeck({ owner, id }: { owner: string; id: string }) {
  const data = useQuery(deckQuery(id));
  const current = currentTab(useWorkbench(owner));
  const generate = useGenerateDeck();
  const edit = useUpdateSlide();
  const scroll = useTabScroll(owner);
  if (data.isError) return <ErrorState error={data.error} onRetry={() => void data.refetch()} />;
  if (data.isPending) return <p className="hint">{COMMON_COPY.loading}</p>;
  if (current?.kind !== 'deck') return null;
  const deck = data.data;
  const selected = current.pageId ? deck.slides.findIndex((s) => s.id === current.pageId) : 0;
  const slide = deck.slides[selected];
  const latest = deck.runs.at(-1);
  const busy = !!latest && isAttemptActive(latest.attempt.status);
  const choose = (pageId: string) => openWorkspaceTab(owner, { ...current, pageId });
  const draftKey = slide ? `${owner}:${id}:${slide.id}:${slide.updatedAt}` : '';
  return (
    <div className={styles.workspaceDeck} ref={scroll}>
      <div className="row wrap">
        <CollaborationOrigin kind="deck" id={id} conversationId={owner} />
        <Link className="btn sm" to={ROUTES.pptDeck} params={{ deckId: id }} search={{ slide: slide?.id }}>
          {C.fullDeck}
        </Link>
      </div>
      <div className="row wrap">
        <strong className="grow">{deck.title}</strong>
        <span className="hint">{deckStatusLabel(deckCounts(deck))}</span>
      </div>
      <RunBanner deck={deck} />
      {deck.slides.length > 0 && (
        <>
          <select
            className="select"
            aria-label={C.outline}
            value={slide?.id ?? ''}
            onChange={(e) => choose(e.target.value)}
          >
            {!slide && (
              <option disabled value="">
                {C.missingSlide}
              </option>
            )}
            {deck.slides.map((s) => (
              <option key={s.id} value={s.id}>
                {s.seq} · {slideTitle(s)}
              </option>
            ))}
          </select>
          {slide && (
            <>
              <div className="row wrap">
                <Button
                  size="sm"
                  icon="chevLeft"
                  disabled={!deck.slides[selected - 1]}
                  onClick={() => {
                    const previous = deck.slides[selected - 1];
                    if (previous) choose(previous.id);
                  }}
                >
                  {C.previous}
                </Button>
                <span className="hint grow">{C.step(slide.seq, deck.slides.length)}</span>
                <Button
                  size="sm"
                  icon="chevRight"
                  disabled={!deck.slides[selected + 1]}
                  onClick={() => {
                    const next = deck.slides[selected + 1];
                    if (next) choose(next.id);
                  }}
                >
                  {C.next}
                </Button>
              </div>
              {slide.content ? (
                <>
                  <PagePreview theme={deck.theme} page={slide} />
                  <SlideFields
                    key={draftKey}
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
                </>
              ) : (
                <>
                  <strong>{slide.title}</strong>
                  <ul>
                    {slide.points.map((point) => (
                      <li key={point}>{point}</li>
                    ))}
                  </ul>
                </>
              )}
            </>
          )}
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
        </>
      )}
    </div>
  );
}
