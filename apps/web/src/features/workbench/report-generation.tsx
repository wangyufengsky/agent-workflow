import {
  ErrorCode,
  type GenerateWorkbenchReport,
  type WorkbenchReportDTO,
  WorkbenchReportKind,
  WorkbenchReportStatus,
  WorkbenchTemplateKind,
} from '@aw/shared';
import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { z } from 'zod';
import { ApiError } from '../../api/client.ts';
import { Button } from '../../components/button.tsx';
import { Dialog } from '../../components/dialog.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { IconButton } from '../../components/icon-button.tsx';
import { COMMON_COPY } from '../../copy/common.ts';
import { ERROR_COPY } from '../../copy/errors.ts';
import { PERSONAL_WORKBENCH_COPY as C } from '../../copy/personal-workbench.ts';
import styles from './workbench.module.css';
import {
  type PrepareReport,
  reportFailuresQuery,
  setReportFailure,
  useGenerateReport,
  useReportTarget,
  workbenchReportQuery,
} from './workbench.queries.ts';
import { weekBoundsOf } from './workbench-date.ts';

export type Redraft = (report: WorkbenchReportDTO, templateId: string) => void;

export function useReportGeneration(
  date: string,
  onSaved: (report: WorkbenchReportDTO) => void,
  onOpen: (report: WorkbenchReportDTO) => void,
) {
  const prepare = useRef<PrepareReport>(null);
  const [confirm, setConfirm] = useState<{ request: GenerateWorkbenchReport; title: string } | null>(null);
  const generate = useGenerateReport();
  const lookup = useReportTarget(prepare);
  const busy = lookup.isPending || generate.isPending;
  const candidates =
    generate.error instanceof ApiError && generate.error.code === ErrorCode.WorkbenchReportAmbiguous
      ? z.array(z.string()).min(2).safeParse(generate.error.details?.reportIds).data
      : undefined;

  // 取消当前页对结果的关注，已经发出的请求仍会更新查询缓存。
  function leave() {
    lookup.reset();
    generate.reset();
    setConfirm(null);
  }

  function submit(input: GenerateWorkbenchReport) {
    setConfirm(null);
    generate.mutate(input, { onSuccess: onSaved });
  }

  function choose(input: GenerateWorkbenchReport, report: WorkbenchReportDTO | null) {
    leave();
    if (!report) return submit(input);
    if (report.status === WorkbenchReportStatus.Finalized) return onOpen(report);
    const request = { ...input, reportId: report.id, updatedAt: report.updatedAt };
    if (report.manuallyEdited) setConfirm({ request, title: report.title });
    else submit(request);
  }

  function request(input: GenerateWorkbenchReport, report?: WorkbenchReportDTO) {
    if (busy) return;
    generate.reset();
    lookup.mutate(
      { input, report },
      {
        onSuccess: (target) => {
          if (target !== undefined) choose(input, target);
        },
      },
    );
  }

  function start(kind: WorkbenchTemplateKind) {
    const { from, to } = kind === WorkbenchTemplateKind.Weekly ? weekBoundsOf(date) : { from: date, to: date };
    request({ kind, periodStart: from, periodEnd: to });
  }

  const redraft: Redraft = (report, templateId) => {
    if (report.kind === WorkbenchReportKind.Custom) return;
    request({ kind: report.kind, periodStart: report.periodStart, periodEnd: report.periodEnd, templateId }, report);
  };

  const dismiss = (open: boolean) => {
    if (!open) leave();
  };
  return {
    start,
    busy,
    redraft,
    prepare,
    leave,
    error: lookup.error ?? (candidates ? null : generate.error),
    dialog:
      candidates && generate.variables ? (
        <ReportChoices ids={candidates} input={generate.variables} choose={choose} onOpenChange={dismiss} />
      ) : (
        confirm && (
          <Dialog
            open
            onOpenChange={dismiss}
            title={C.replaceEdited}
            description={C.replaceEditedHint(
              confirm.request.kind === WorkbenchTemplateKind.Weekly ? C.filterWeekly : C.filterDaily,
              confirm.title,
              confirm.request.periodStart,
              confirm.request.periodEnd,
            )}
            footer={
              <>
                <Button onClick={leave}>{C.cancel}</Button>
                <Button variant="primary" onClick={() => submit(confirm.request)}>
                  {C.redraft}
                </Button>
              </>
            }
          />
        )
      ),
  };
}

function ReportChoices({
  ids,
  input,
  choose,
  onOpenChange,
}: {
  ids: string[];
  input: GenerateWorkbenchReport;
  choose(input: GenerateWorkbenchReport, report: WorkbenchReportDTO): void;
  onOpenChange(open: boolean): void;
}) {
  const reports = useQueries({ queries: ids.map((id) => workbenchReportQuery(id)) });
  return (
    <Dialog
      open
      onOpenChange={onOpenChange}
      title={C.selectReport}
      description={C.selectReportHint}
      footer={<Button onClick={() => onOpenChange(false)}>{C.cancel}</Button>}
    >
      {reports.some((result) => result.isPending) && <p className="hint">{COMMON_COPY.loading}</p>}
      {reports.map(({ data: report, error }, index) => {
        if (error) return <ErrorState key={ids[index]} error={error} />;
        if (!report) return null;
        return (
          <button key={report.id} type="button" className={styles.listRow} onClick={() => choose(input, report)}>
            <span className={styles.listRowTitle}>{report.title}</span>
            <span className={styles.listRowSub}>
              {report.periodStart} · {report.templateName} ·{' '}
              {report.status === WorkbenchReportStatus.Finalized ? C.openReport : C.reportDraft}
            </span>
            <span className={styles.listRowSub}>{report.content.slice(0, 100)}</span>
          </button>
        );
      })}
    </Dialog>
  );
}

export function ScheduleFailures() {
  const client = useQueryClient();
  const { data: failures = [] } = useQuery(reportFailuresQuery);
  if (!failures.length) return null;
  return (
    <div className={styles.scheduleFailures}>
      {failures.map((failure) => (
        <div key={`${failure.kind}-${failure.periodStart}-${failure.periodEnd}`} className="row">
          <div className="grow">
            <ErrorState
              error={failure.error}
              message={C.scheduledFailure(
                failure.kind === WorkbenchReportKind.Daily ? C.filterDaily : C.filterWeekly,
                failure.periodStart,
                failure.periodEnd,
                ERROR_COPY[failure.error.code],
              )}
            />
          </div>
          <IconButton icon="x" label={C.dismiss} onClick={() => setReportFailure(client, failure)} />
        </div>
      ))}
    </div>
  );
}
