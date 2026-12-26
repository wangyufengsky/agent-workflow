import {
  WorkbenchActivityKind,
  type WorkbenchReportDTO,
  WorkbenchReportKind,
  WorkbenchReportStatus,
  type WorkbenchTemplateDTO,
} from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { type Ref, useImperativeHandle, useMemo, useState } from 'react';
import { Button } from '../../components/button.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { Markdown } from '../../components/markdown.tsx';
import { COMMON_COPY } from '../../copy/common.ts';
import { PERSONAL_WORKBENCH_COPY as C } from '../../copy/personal-workbench.ts';
import { useSourceAnchor } from '../assistant/source-location.ts';
import { ActionMenu } from './action-menu.tsx';
import { EditFailure } from './edit-failure.tsx';
import type { Redraft } from './report-generation.tsx';
import { TomorrowPlan } from './tomorrow-plan.tsx';
import { createWorkbenchEditor } from './use-workbench-editor.ts';
import styles from './workbench.module.css';
import {
  type PrepareReport,
  useDeleteReport,
  useFinalizeReport,
  useReopenReport,
  useUpdateReport,
  useWorkbenchReport,
  workbenchDayQuery,
  workbenchReportsQuery,
} from './workbench.queries.ts';
import { useWorkbenchCopy } from './workbench-copy.tsx';
import { recordAnchor } from './workbench-link.tsx';

export type ReportSelection = { kind: WorkbenchReportKind | undefined; id: string | null };
type EditorProps = {
  prepare: Ref<PrepareReport>;
  generating: boolean;
  onRedraft: Redraft;
  onDelete(id: string): void;
  templates: WorkbenchTemplateDTO[];
  onOpenTemplates(): void;
};
type Props = EditorProps & {
  selection: ReportSelection;
  onSelect(kind: WorkbenchReportKind | undefined, report?: WorkbenchReportDTO): void;
};

export function ReportsView(props: Props) {
  const { data, error } = useQuery(workbenchReportsQuery(props.selection.kind));
  if (!data) return error ? <ErrorState error={error} /> : <span className="hint">{COMMON_COPY.loading}</span>;
  return <ReportResults key={props.selection.kind ?? 'all'} {...props} reports={data} />;
}

function ReportResults({ selection, onSelect, reports, ...editorProps }: Props & { reports: WorkbenchReportDTO[] }) {
  // 后台刷新列表时，即使首项变化，也保留用户正在看的报告。
  const [firstId, setFirstId] = useState(() => reports[0]?.id);
  const id = selection.id ?? (reports.some((r) => r.id === firstId) ? firstId : reports[0]?.id) ?? null;
  if (!selection.id && id && id !== firstId) setFirstId(id);
  const anchor = useSourceAnchor(recordAnchor('report', id ?? ''));
  const match = reports.find((r) => r.id === id);
  const { report: current, error } = useWorkbenchReport(id, match);
  // 保存回执会先写入单份报告的缓存，列表通知稍后才到。清除草稿的同一次渲染必须读到这份回执。
  const updateReport = useUpdateReport();
  const reportId = current?.id ?? '';
  const editor = useReportEditor(reportId, current, (content, updatedAt) =>
    updateReport.mutateAsync({ id: reportId, content, updatedAt }),
  );

  // 输入正文时无需重新绘制报告列表。
  const list = useMemo(
    () => (
      <div className={styles.listCol}>
        <div className={styles.listHead}>
          <div className={styles.textFilters}>
            {(
              [
                [undefined, C.filterAll],
                [WorkbenchReportKind.Daily, C.filterDaily],
                [WorkbenchReportKind.Weekly, C.filterWeekly],
              ] as const
            ).map(([k, label]) => (
              <button
                key={k ?? 'all'}
                aria-pressed={selection.kind === k}
                type="button"
                className={`${styles.textFilter} ${selection.kind === k ? styles.textFilterActive : ''}`}
                onClick={() => onSelect(k, !k || current?.kind === k ? current : undefined)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
        <div className={styles.listScroll}>
          {(current && !match ? [current, ...reports] : reports).map((r) => (
            <button
              key={r.id}
              ref={r.id === id ? anchor : null}
              type="button"
              className={`${styles.listRow} ${current?.id === r.id ? styles.listRowActive : ''}`}
              aria-pressed={current?.id === r.id}
              onClick={() => onSelect(selection.kind, r)}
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
          ))}
        </div>
      </div>
    ),
    [anchor, current, id, match, onSelect, reports, selection.kind],
  );

  return (
    <div className={styles.splitPane}>
      {list}
      <div className={styles.detailCol}>
        {error ? (
          <ErrorState error={error} />
        ) : current ? (
          <ReportEditor key={current.id} current={current} editor={editor} {...editorProps} />
        ) : (
          <div className={styles.detailScroll}>
            <p className="hint">{id ? COMMON_COPY.loading : C.noReports}</p>
          </div>
        )}
      </div>
    </div>
  );
}

const useReportEditor = createWorkbenchEditor<WorkbenchReportDTO, string>();

function ReportEditor({
  current,
  editor,
  templates,
  onOpenTemplates,
  prepare,
  generating,
  onRedraft,
  onDelete,
}: EditorProps & { current: WorkbenchReportDTO; editor: ReturnType<typeof useReportEditor> }) {
  const [editing, setEditing] = useState(false);
  const finalizeReport = useFinalizeReport(current.id);
  const reopenReport = useReopenReport();
  const deleteReport = useDeleteReport((id) => {
    editor.discard();
    onDelete(id);
  });
  const isDraft = current.status === WorkbenchReportStatus.Draft;
  const body = isDraft ? (editor.value ?? current.content) : current.content;
  const { copy, feedback } = useWorkbenchCopy(current.id, body);
  const localOnly = !isDraft && editor.value !== undefined && editor.value !== current.content;
  const sameKindTemplates = templates.filter((t) => t.kind === current.kind);
  const selectedTemplate = sameKindTemplates.find((t) => t.id === current.templateId);
  const actionError = finalizeReport.error ?? reopenReport.error ?? deleteReport.error;
  const canRedraft = isDraft && current.kind !== WorkbenchReportKind.Custom && !generating && !finalizeReport.pending;
  const { data: day } = useQuery({
    ...workbenchDayQuery(current.periodStart),
    enabled: isDraft && current.manuallyEdited,
  });
  const newEvidence = isDraft && current.manuallyEdited && day?.reportsWithNewEvidence.includes(current.id);

  useImperativeHandle(prepare, () => (input, ready) => {
    if (
      !isDraft ||
      input.kind !== current.kind ||
      input.periodStart !== current.periodStart ||
      input.periodEnd !== current.periodEnd
    ) {
      ready();
      return;
    }
    return editor.afterSave((saved, stillHere) => {
      if (stillHere) ready(saved);
    });
  });

  function requestRedraft(templateId: string) {
    if (canRedraft) onRedraft(current, templateId);
  }

  return (
    <>
      <div className={styles.detailBar}>
        <select
          className="select"
          style={{ width: 'auto', height: 30, fontSize: 12.5, padding: '0 28px 0 10px' }}
          value={current.templateId}
          aria-label={C.reportTemplate}
          title={selectedTemplate?.name ?? current.templateName}
          disabled={!canRedraft}
          onChange={(e) => (e.target.value === '__ai__' ? onOpenTemplates() : requestRedraft(e.target.value))}
        >
          {!selectedTemplate && <option value={current.templateId}>{current.templateName}</option>}
          {sameKindTemplates.map((t) => (
            <option key={t.id} value={t.id}>
              {t.name}
              {t.builtin ? '' : C.customTag}
            </option>
          ))}
          <option value="__ai__">{C.aiCustomTemplateOption}</option>
        </select>

        {feedback}
        <div className="row">
          {finalizeReport.pending && <span className="hint">{C.finalizing}</span>}
          {isDraft && editor.saving && <span className="hint">{C.saving}</span>}
          {isDraft && (
            <Button variant="ghost" size="sm" onClick={() => setEditing(!editing)}>
              {editing ? C.preview : C.edit}
            </Button>
          )}
          <Button variant="primary" size="sm" onClick={() => copy('plain')}>
            {C.copyForChat}
          </Button>
          <ActionMenu
            label={C.reportActions}
            items={[
              ...(isDraft
                ? [
                    {
                      kind: 'item' as const,
                      label: C.regenReport,
                      disabled: !canRedraft,
                      onSelect: () => requestRedraft(current.templateId),
                    },
                  ]
                : []),
              { kind: 'item', label: C.copyMd, onSelect: () => copy('markdown') },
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
                onSelect: () => deleteReport.mutate(current),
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
          {newEvidence && <span className={styles.newEvidence}>{C.newEvidence}</span>}
          <details className={styles.evidenceLine}>
            <summary>{C.evidenceSummary(current.evidence.length)}</summary>
            <div className={styles.evidenceItems}>
              {current.evidence.map((ev) => (
                <div key={ev.key} className="row wrap">
                  <span className={styles.badge}>{C.evidenceKinds[ev.kind]}</span>
                  <span className="mono">{ev.ref}</span>
                  <span className={styles.evidenceText}>
                    {ev.kind === WorkbenchActivityKind.Journal ? ev.summary : ev.title}
                  </span>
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
          <TomorrowPlan
            report={current}
            disabled={generating || finalizeReport.pending}
            afterSave={isDraft ? editor.afterSave : undefined}
          />
        </div>
      </div>
    </>
  );
}
