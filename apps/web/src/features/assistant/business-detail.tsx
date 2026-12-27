import type { BusinessReference } from '@aw/shared';
import { type QueryKey, type UseQueryOptions, useQuery } from '@tanstack/react-query';
import { ErrorState } from '../../components/error-state.tsx';
import { COLLABORATION_COPY as C } from '../../copy/collaboration.ts';
import { COMMON_COPY, formatDateTime } from '../../copy/common.ts';
import { GIT_REVIEW_COPY } from '../../copy/git-review.ts';
import { INITIATIVE_ITEM_STATUS_LABEL } from '../../copy/initiatives.ts';
import { frequencyText, SCHEDULE_OUTCOME_LABEL, SCHEDULE_TRIGGER_LABEL } from '../../copy/schedules.ts';
import { TASK_DISPLAY_LABEL } from '../../copy/tasks.ts';
import { batchQuery } from '../batches/batches.queries.ts';
import { designQuery } from '../designs/designs.queries.ts';
import { gitReviewQuery } from '../git/git.queries.ts';
import { initiativeQuery } from '../initiatives/initiatives.queries.ts';
import { scheduleQuery } from '../schedules/schedules.queries.ts';
import s from './collaboration.module.css';
import { BusinessOrigin, CollaborationOrigin, MissingWorkPosition } from './collaboration-origin.tsx';
import { useOpenWork } from './work-navigation.ts';
import { openWorkspaceTab, type WorkspaceTab } from './workspace-state.ts';

type Props = { conversationId: string; tab: Extract<WorkspaceTab, { businessRef: BusinessReference }> };
type Choice = { ref: BusinessReference; label: string; detail?: string | null | undefined };

function key(ref: BusinessReference) {
  switch (ref.kind) {
    case 'initiative':
      return ref.itemId;
    case 'batch':
      return ref.taskId;
    case 'schedule':
      return ref.runId;
    case 'git_review':
      return ref.findingId ?? ref.tab;
    case 'design':
      return ref.targetKind && ref.targetKind + ':' + ref.targetId;
  }
}

// 分屏只读一份当前原件，所有编辑和处理操作留在现有业务页。
function Preview<T, K extends QueryKey>({
  tab,
  conversationId,
  query,
  show,
}: Props & {
  query: UseQueryOptions<T, Error, T, K>;
  show: (data: T) => { title: string; overview?: string | null; choices: Choice[] };
}) {
  const live = useQuery(query);
  const open = useOpenWork();
  if (live.isPending) return <p className="hint">{COMMON_COPY.loading}</p>;
  const { kind, id, businessRef } = tab;
  const back = <CollaborationOrigin kind={kind} id={id} conversationId={conversationId} />;
  if (live.isError)
    return (
      <>
        {back}
        <ErrorState error={live.error} onRetry={() => void live.refetch()} />
      </>
    );
  const { title, overview, choices } = show(live.data);
  const value = key(businessRef);
  const rootLabel = kind === 'git_review' ? C.fullReport : C.workOverview;
  const current =
    value === undefined
      ? { ref: businessRef, label: rootLabel, detail: overview }
      : choices.find((c) => key(c.ref) === value);
  return (
    <section className={s.rootCard} data-testid="business-detail">
      <strong>{title}</strong>
      <select
        className="select"
        aria-label={C.choosePosition}
        value={value ?? ''}
        onChange={(event) => {
          const ref = choices.find((c) => key(c.ref) === event.target.value)?.ref ?? { kind, id };
          openWorkspaceTab(conversationId, { kind, id, title, businessRef: ref });
        }}
      >
        <option value="">{rootLabel}</option>
        {!current && (
          <option value={value} disabled>
            {C.positionMissing}
          </option>
        )}
        {choices.map((c) => (
          <option key={key(c.ref)} value={key(c.ref)}>
            {c.label}
          </option>
        ))}
      </select>
      {current ? (
        <>
          {current.detail && <p className={s.excerpt}>{current.detail}</p>}
          <div className={s.actions}>
            <button className="btn sm" type="button" onClick={() => open(current.ref)}>
              {C.openOriginal}
            </button>
            <BusinessOrigin
              target={current.ref}
              title={title}
              position={current.label}
              conversationId={conversationId}
            />
          </div>
        </>
      ) : (
        <>
          <MissingWorkPosition />
          {back}
        </>
      )}
    </section>
  );
}

export function BusinessDetail(props: Props) {
  const { kind, id, businessRef } = props.tab;
  switch (kind) {
    case 'git_review':
      return (
        <Preview
          {...props}
          query={gitReviewQuery(id)}
          show={(r) => ({
            title: r.label,
            overview: [C.reviewBaseline(r.from, r.to), r.summary].filter(Boolean).join('\n'),
            choices: [
              { ref: { kind, id, tab: 'overview' }, label: C.tab.overview, detail: r.summary },
              {
                ref: { kind, id, tab: 'findings' },
                label: C.tab.findings,
                detail: r.findings.map((f) => f.title).join('\n'),
              },
              ...r.findings.map(
                (f): Choice => ({
                  ref: { kind, id, tab: 'findings', findingId: f.id },
                  label: f.title,
                  detail: [
                    C.reviewBaseline(r.from, r.to),
                    GIT_REVIEW_COPY.status[f.status],
                    f.path,
                    f.description,
                  ].join('\n'),
                }),
              ),
              {
                ref: { kind, id, tab: 'impacts' },
                label: C.tab.impacts,
                detail: r.impacts.map((i) => i.title).join('\n'),
              },
              { ref: { kind, id, tab: 'regression' }, label: C.tab.regression, detail: r.regressionChecks.join('\n') },
            ],
          })}
        />
      );
    case 'design':
      return (
        <Preview
          {...props}
          query={designQuery(id)}
          show={(d) => ({
            title: d.title,
            overview: d.commitSha,
            choices: [
              ...d.sections
                .filter((s) => s.selected)
                .map(
                  (s): Choice => ({
                    ref: { kind, id, targetKind: 'section', targetId: s.id },
                    label: s.title,
                    detail: s.summary,
                  }),
                ),
              ...d.diagrams
                .filter(
                  (diagram) =>
                    diagram.kind === 'business_flow' &&
                    d.sections.some((section) => section.selected && section.id === diagram.sectionId),
                )
                .map(
                  (d): Choice => ({
                    ref: { kind, id, targetKind: 'transaction', targetId: d.id },
                    label: C.refPosition.transaction + ' · ' + d.title,
                  }),
                ),
            ],
          })}
        />
      );
    case 'initiative':
      return (
        <Preview
          {...props}
          query={initiativeQuery(id)}
          show={(i) => ({
            title: i.title,
            overview: i.requirement,
            choices: i.items.map((v) => ({
              ref: { kind, id, itemId: v.id },
              label: C.businessItem(v.key, v.title, v.phase),
              detail: INITIATIVE_ITEM_STATUS_LABEL[v.status] + '\n' + v.requirement,
            })),
          })}
        />
      );
    case 'batch':
      return (
        <Preview
          {...props}
          query={batchQuery(id)}
          show={(b) => ({
            title: b.title,
            overview: b.requirementTemplate,
            choices: b.items.map((v) => ({
              ref: { kind, id, taskId: v.task.id },
              label: v.task.key + ' · ' + v.target,
              detail: TASK_DISPLAY_LABEL[v.task.displayGroup] + '\n' + v.task.title,
            })),
          })}
        />
      );
    case 'schedule':
      return (
        <Preview
          {...props}
          query={scheduleQuery(id, businessRef.kind === 'schedule' ? businessRef.runId : undefined)}
          show={(s) => ({
            title: s.title,
            overview: frequencyText(s.frequency) + '\n' + s.requirement,
            choices: s.runs.map((v) => ({
              ref: { kind, id, runId: v.id },
              label: [
                formatDateTime(v.createdAt),
                SCHEDULE_TRIGGER_LABEL[v.trigger],
                SCHEDULE_OUTCOME_LABEL[v.outcome],
              ].join(' · '),
              detail: v.task && [v.task.key, v.task.title, TASK_DISPLAY_LABEL[v.task.displayGroup]].join(' · '),
            })),
          })}
        />
      );
  }
}
