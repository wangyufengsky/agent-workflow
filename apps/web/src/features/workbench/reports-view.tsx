import { WorkbenchReportKind, WorkbenchReportStatus, type WorkbenchTemplateDTO } from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { Markdown } from '../../components/markdown.tsx';
import { PERSONAL_WORKBENCH_COPY as C } from '../../copy/personal-workbench.ts';
import { ActionMenu } from './action-menu.tsx';
import styles from './workbench.module.css';
import {
  useDeleteReport,
  useFinalizeReport,
  useGenerateReport,
  useReopenReport,
  useUpdateReport,
  workbenchReportQuery,
  workbenchReportsQuery,
} from './workbench.queries.ts';
import { stripMarkdownToPlain } from './workbench-date.ts';

type Props = {
  selectedReportId: string | null;
  onSelectReport(id: string | null): void;
  templates: WorkbenchTemplateDTO[];
  onOpenTemplates(): void;
  onToast(msg: string): void;
};

export function ReportsView({ selectedReportId, onSelectReport, templates, onOpenTemplates, onToast }: Props) {
  const [filter, setFilter] = useState<'all' | 'daily' | 'weekly'>('all');
  const [editing, setEditing] = useState(false);
  const [bodyDraft, setBodyDraft] = useState('');

  const filterKind =
    filter === 'all' ? undefined : filter === 'daily' ? WorkbenchReportKind.Daily : WorkbenchReportKind.Weekly;
  const { data: reports = [] } = useQuery(workbenchReportsQuery(filterKind));
  const updateReport = useUpdateReport();
  const finalizeReport = useFinalizeReport();
  const reopenReport = useReopenReport();
  const deleteReport = useDeleteReport();
  const generateReport = useGenerateReport();

  const listMatch = selectedReportId ? (reports.find((r) => r.id === selectedReportId) ?? null) : null;
  const {
    data: fetchedReport,
    isLoading: loadingSelected,
    isError: selectedError,
  } = useQuery({
    ...workbenchReportQuery(selectedReportId),
    enabled: selectedReportId !== null && listMatch === null,
  });

  const fetchedMatch =
    selectedReportId !== null &&
    fetchedReport?.id === selectedReportId &&
    (filterKind === undefined || fetchedReport.kind === filterKind)
      ? fetchedReport
      : null;

  const current =
    listMatch ?? fetchedMatch ?? (selectedReportId !== null && loadingSelected ? null : (reports[0] ?? null));

  const displayedReports = fetchedMatch && !listMatch ? [fetchedMatch, ...reports] : reports;

  useEffect(() => {
    const filterMismatch = selectedReportId !== null && fetchedReport?.id === selectedReportId && fetchedMatch === null;
    if (current && (selectedReportId === null || selectedError || filterMismatch) && current.id !== selectedReportId) {
      onSelectReport(current.id);
    } else if (!current && filterMismatch) {
      onSelectReport(null);
    }
    if (current) setBodyDraft(current.content);
  }, [current, selectedReportId, selectedError, fetchedReport, fetchedMatch, onSelectReport]);

  const sameKindTemplates = current
    ? templates.filter((t) => t.kind === (current.kind === WorkbenchReportKind.Weekly ? 'weekly' : 'daily'))
    : [];

  return (
    <div className={styles.splitPane}>
      <div className={styles.listCol}>
        <div className={styles.listHead}>
          <div className={styles.textFilters}>
            {(
              [
                ['all', C.filterAll],
                ['daily', C.filterDaily],
                ['weekly', C.filterWeekly],
              ] as const
            ).map(([k, label]) => (
              <button
                key={k}
                type="button"
                className={`${styles.textFilter} ${filter === k ? styles.textFilterActive : ''}`}
                onClick={() => {
                  setFilter(k);
                  const nextKind =
                    k === 'all' ? undefined : k === 'daily' ? WorkbenchReportKind.Daily : WorkbenchReportKind.Weekly;
                  if (nextKind !== undefined && current && current.kind !== nextKind) {
                    onSelectReport(null);
                    setEditing(false);
                  }
                }}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
        <div className={styles.listScroll}>
          {displayedReports.length === 0 ? (
            <p className="hint" style={{ padding: '20px 14px' }}>
              {C.noReports}
            </p>
          ) : (
            displayedReports.map((r) => (
              <button
                key={r.id}
                type="button"
                className={`${styles.listRow} ${current?.id === r.id ? styles.listRowActive : ''}`}
                onClick={() => {
                  onSelectReport(r.id);
                  setEditing(false);
                }}
              >
                <div className="row" style={{ justifyContent: 'space-between' }}>
                  <span className={styles.listRowTitle}>{r.title}</span>
                  <span
                    className={`${styles.badge} ${r.status === WorkbenchReportStatus.Finalized ? styles.badgeOk : ''}`}
                  >
                    {r.status === WorkbenchReportStatus.Finalized ? C.reportFinalized : C.reportDraft}
                  </span>
                </div>
                <span className={styles.listRowSub}>
                  {r.periodStart === r.periodEnd ? r.periodStart : `${r.periodStart} ~ ${r.periodEnd}`}
                </span>
              </button>
            ))
          )}
        </div>
      </div>

      <div className={styles.detailCol}>
        {current ? (
          <>
            <div className={styles.detailBar}>
              <select
                className="select"
                style={{ width: 'auto', height: 30, fontSize: 12.5, padding: '0 28px 0 10px' }}
                value={current.templateId}
                onChange={(e) => {
                  const val = e.target.value;
                  if (val === '__ai__') {
                    onOpenTemplates();
                    return;
                  }
                  if (current.status === WorkbenchReportStatus.Finalized) {
                    onToast('已定稿报告不可直接重排，请先退回草稿');
                    return;
                  }
                  generateReport.mutate(
                    {
                      kind: current.kind === WorkbenchReportKind.Weekly ? 'weekly' : 'daily',
                      periodStart: current.periodStart,
                      periodEnd: current.periodEnd,
                      templateId: val,
                      reportId: current.id,
                    },
                    { onSuccess: () => onToast(C.toastDraftReady) },
                  );
                }}
              >
                {sameKindTemplates.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                    {t.builtin ? '' : C.customTag}
                  </option>
                ))}
                <option value="__ai__">{C.aiCustomTemplateOption}</option>
              </select>

              <div className="row">
                <button
                  type="button"
                  className="btn ghost sm"
                  onClick={() => {
                    if (editing) {
                      updateReport.mutate({ id: current.id, content: bodyDraft });
                      onToast(C.toastSaved);
                    }
                    setEditing(!editing);
                  }}
                >
                  {editing ? C.preview : C.edit}
                </button>
                <button
                  type="button"
                  className="btn primary sm"
                  onClick={() => {
                    void navigator.clipboard?.writeText(stripMarkdownToPlain(editing ? bodyDraft : current.content));
                    onToast(C.toastCopiedChat);
                  }}
                >
                  {C.copyForChat}
                </button>
                <ActionMenu
                  label={C.moreActions}
                  items={[
                    ...(current.status === WorkbenchReportStatus.Draft
                      ? [
                          {
                            kind: 'item' as const,
                            label: C.regenReport,
                            onSelect: () =>
                              generateReport.mutate(
                                {
                                  kind: current.kind === WorkbenchReportKind.Weekly ? 'weekly' : 'daily',
                                  periodStart: current.periodStart,
                                  periodEnd: current.periodEnd,
                                  templateId: current.templateId,
                                  reportId: current.id,
                                },
                                { onSuccess: () => onToast(C.toastDraftReady) },
                              ),
                          },
                        ]
                      : []),
                    {
                      kind: 'item',
                      label: C.copyMd,
                      onSelect: () => {
                        void navigator.clipboard?.writeText(editing ? bodyDraft : current.content);
                        onToast(C.toastCopied);
                      },
                    },
                    { kind: 'separator' },
                    {
                      kind: 'item',
                      label: current.status === WorkbenchReportStatus.Finalized ? C.reopenReport : C.finalizeReport,
                      onSelect: () => {
                        if (current.status === WorkbenchReportStatus.Finalized) {
                          reopenReport.mutate(current.id);
                          return;
                        }
                        if (editing && bodyDraft !== current.content) {
                          updateReport.mutate(
                            { id: current.id, content: bodyDraft },
                            {
                              onSuccess: () => {
                                setEditing(false);
                                finalizeReport.mutate(current.id);
                              },
                            },
                          );
                          return;
                        }
                        setEditing(false);
                        finalizeReport.mutate(current.id);
                      },
                    },
                    { kind: 'item', label: C.templatesAndSchedule, onSelect: onOpenTemplates },
                    { kind: 'separator' },
                    {
                      kind: 'item',
                      label: C.deleteReport,
                      danger: true,
                      onSelect: () => {
                        deleteReport.mutate(current.id);
                        onSelectReport(null);
                      },
                    },
                  ]}
                />
              </div>
            </div>

            <div className={styles.detailScroll}>
              <div className={styles.docSheet}>
                <details className={styles.evidenceLine}>
                  <summary>{C.evidenceSummary(current.evidence.length)} ▾</summary>
                  <div className={styles.evidenceItems}>
                    {current.evidence.map((ev) => (
                      <div key={ev.key} className="row wrap">
                        <span className={styles.badge}>{ev.kind}</span>
                        <span className="mono">{ev.ref}</span>
                        <span>{ev.title}</span>
                      </div>
                    ))}
                  </div>
                </details>
                {editing ? (
                  <textarea
                    className={`${styles.docBodyInput} ${styles.monoEdit}`}
                    value={bodyDraft}
                    onChange={(e) => setBodyDraft(e.target.value)}
                  />
                ) : (
                  <Markdown source={current.content} />
                )}
              </div>
            </div>
          </>
        ) : (
          <div className={styles.detailScroll}>
            <p className="hint">{C.noReports}</p>
          </div>
        )}
      </div>
    </div>
  );
}
