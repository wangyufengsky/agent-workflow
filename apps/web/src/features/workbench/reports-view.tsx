import {
  type WorkbenchReportDTO,
  WorkbenchReportKind,
  WorkbenchReportStatus,
  type WorkbenchTemplateDTO,
} from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { Button } from '../../components/button.tsx';
import { Dialog } from '../../components/dialog.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { Markdown } from '../../components/markdown.tsx';
import { PERSONAL_WORKBENCH_COPY as C } from '../../copy/personal-workbench.ts';
import { ActionMenu } from './action-menu.tsx';
import { EditFailure } from './edit-failure.tsx';
import { createWorkbenchEditor } from './use-workbench-editor.ts';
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

  const filterKind =
    filter === 'all' ? undefined : filter === 'daily' ? WorkbenchReportKind.Daily : WorkbenchReportKind.Weekly;
  const { data: reports = [] } = useQuery(workbenchReportsQuery(filterKind));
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
  }, [current, selectedReportId, selectedError, fetchedReport, fetchedMatch, onSelectReport]);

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
                onClick={() => onSelectReport(r.id)}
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
          <ReportEditor
            key={current.id}
            current={current}
            templates={templates}
            onOpenTemplates={onOpenTemplates}
            onSelectReport={onSelectReport}
            onToast={onToast}
          />
        ) : (
          <div className={styles.detailScroll}>
            <p className="hint">{C.noReports}</p>
          </div>
        )}
      </div>
    </div>
  );
}

const useReportEditor = createWorkbenchEditor<WorkbenchReportDTO, string>();

function ReportEditor({
  current,
  templates,
  onOpenTemplates,
  onSelectReport,
  onToast,
}: Omit<Props, 'selectedReportId'> & { current: WorkbenchReportDTO }) {
  const [editing, setEditing] = useState(false);
  const [confirmation, setConfirmation] = useState<{ templateId: string; updatedAt: number } | null>(null);
  const updateReport = useUpdateReport();
  const finalizeReport = useFinalizeReport(current.id);
  const reopenReport = useReopenReport();
  const deleteReport = useDeleteReport();
  const generateReport = useGenerateReport();
  const editor = useReportEditor(current.id, current, (content, updatedAt) =>
    updateReport.mutateAsync({ id: current.id, content, updatedAt }),
  );
  const isDraft = current.status === WorkbenchReportStatus.Draft;
  const body = isDraft ? (editor.value ?? current.content) : current.content;
  const localOnly = !isDraft && editor.value !== undefined && editor.value !== current.content;
  const kind = current.kind === WorkbenchReportKind.Weekly ? 'weekly' : 'daily';
  const sameKindTemplates = templates.filter((t) => t.kind === kind);
  const actionError = generateReport.error ?? finalizeReport.error ?? reopenReport.error ?? deleteReport.error;

  function redraft(templateId: string, updatedAt: number) {
    setConfirmation(null);
    generateReport.mutate(
      {
        kind,
        periodStart: current.periodStart,
        periodEnd: current.periodEnd,
        templateId,
        reportId: current.id,
        updatedAt,
      },
      { onSuccess: () => onToast(C.toastDraftReady) },
    );
  }

  function requestRedraft(templateId: string) {
    if (generateReport.isPending || !isDraft) return;
    void editor.afterSave((saved, stillHere) => {
      if (!saved.manuallyEdited) redraft(templateId, saved.updatedAt);
      else if (stillHere) setConfirmation({ templateId, updatedAt: saved.updatedAt });
    });
  }

  return (
    <>
      <div className={styles.detailBar}>
        <select
          className="select"
          style={{ width: 'auto', height: 30, fontSize: 12.5, padding: '0 28px 0 10px' }}
          value={current.templateId}
          disabled={!isDraft || generateReport.isPending || finalizeReport.pending}
          onChange={(e) => (e.target.value === '__ai__' ? onOpenTemplates() : requestRedraft(e.target.value))}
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
          {finalizeReport.pending && <span className="hint">{C.finalizing}</span>}
          {isDraft && editor.saving && <span className="hint">{C.saving}</span>}
          {isDraft && (
            <Button variant="ghost" size="sm" onClick={() => setEditing(!editing)}>
              {editing ? C.preview : C.edit}
            </Button>
          )}
          <Button
            variant="primary"
            size="sm"
            onClick={() => {
              void navigator.clipboard?.writeText(stripMarkdownToPlain(body));
              onToast(C.toastCopiedChat);
            }}
          >
            {C.copyForChat}
          </Button>
          <ActionMenu
            label={C.moreActions}
            items={[
              ...(isDraft
                ? [
                    {
                      kind: 'item' as const,
                      label: C.regenReport,
                      disabled: finalizeReport.pending,
                      onSelect: () => requestRedraft(current.templateId),
                    },
                  ]
                : []),
              {
                kind: 'item',
                label: C.copyMd,
                onSelect: () => {
                  void navigator.clipboard?.writeText(body);
                  onToast(C.toastCopied);
                },
              },
              { kind: 'separator' },
              {
                kind: 'item',
                label: isDraft ? C.finalizeReport : C.reopenReport,
                disabled: finalizeReport.pending,
                onSelect: () => {
                  if (isDraft) {
                    void editor.afterSave((saved) =>
                      finalizeReport.mutate(saved.updatedAt, { onSuccess: () => setEditing(false) }),
                    );
                  } else {
                    reopenReport.mutate(current.id);
                  }
                },
              },
              { kind: 'item', label: C.templatesAndSchedule, onSelect: onOpenTemplates },
              { kind: 'separator' },
              {
                kind: 'item',
                label: C.deleteReport,
                danger: true,
                disabled: finalizeReport.pending,
                onSelect: () =>
                  deleteReport.mutate(current.id, {
                    onSuccess: () => {
                      editor.discard();
                      onSelectReport(null);
                    },
                  }),
              },
            ]}
          />
        </div>
      </div>
      {isDraft && <EditFailure error={editor.error} latest={current.content} retry={editor.retry} />}
      {localOnly && (
        <details className={styles.localReport}>
          <summary>{C.viewLocalReport}</summary>
          <textarea className="textarea" readOnly aria-label={C.localReport} value={editor.value} />
        </details>
      )}
      {actionError && <ErrorState error={actionError} />}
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

          {editing && isDraft ? (
            <textarea
              aria-label={C.reportBody}
              readOnly={finalizeReport.pending}
              className={`${styles.docBodyInput} ${styles.monoEdit}`}
              value={body}
              onBlur={editor.flush}
              onChange={(e) => editor.edit(e.target.value)}
            />
          ) : (
            <Markdown source={body} />
          )}
        </div>
      </div>
      {confirmation && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) setConfirmation(null);
          }}
          title={C.replaceEdited}
          description={C.replaceEditedHint}
          footer={
            <>
              <Button onClick={() => setConfirmation(null)}>{C.cancel}</Button>
              <Button variant="primary" onClick={() => redraft(confirmation.templateId, confirmation.updatedAt)}>
                {C.redraft}
              </Button>
            </>
          }
        />
      )}
    </>
  );
}
