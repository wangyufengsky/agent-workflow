import { type WorkbenchReportDTO, WorkbenchReportKind, WorkbenchTemplateKind } from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { useRouterState } from '@tanstack/react-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ErrorState } from '../../components/error-state.tsx';
import { Icon } from '../../components/icon.tsx';
import { COMMON_COPY } from '../../copy/common.ts';
import { PERSONAL_WORKBENCH_COPY as C } from '../../copy/personal-workbench.ts';
import { useUiStore } from '../../state/ui.store.ts';
import { ActionMenu } from './action-menu.tsx';
import { ExportMarkdownDialog } from './export-markdown-dialog.tsx';
import { NotesView } from './notes-view.tsx';
import { QuickCaptureDialog } from './quick-capture-dialog.tsx';
import { ScheduleFailures, useReportGeneration } from './report-generation.tsx';
import { type ReportSelection, ReportsView } from './reports-view.tsx';
import { TemplatesScheduleDialog } from './templates-schedule-dialog.tsx';
import { TodayView } from './today-view.tsx';
import styles from './workbench.module.css';
import { useSaveNote, workbenchTemplatesQuery } from './workbench.queries.ts';
import { localTodayDate } from './workbench-date.ts';
import { prepareMemory, prepareTemplate } from './workbench-handoff.tsx';
import { type WorkbenchLocation, workbenchLocationQuery } from './workbench-link.tsx';

type Tab = 'today' | 'reports' | 'notes';

export function WorkbenchPage() {
  const target = useRouterState({ select: (s) => s.location.state.workbenchRecord });
  const visit = useRouterState({ select: (s) => s.location.state.workVisit });
  const query = useRouterState({ select: (s) => s.location.state.workbenchSearch });
  const location = useQuery(workbenchLocationQuery(target, visit));
  if (target) {
    if (location.error) return <ErrorState error={location.error} onRetry={() => void location.refetch()} />;
    if (location.isPending) return <p className="page hint">{COMMON_COPY.loading}</p>;
    if (!location.data)
      return (
        <p className="page hint" role="alert">
          {C.deletedRecord(C.recordKind[target.kind])}
        </p>
      );
  }
  return <Workbench key={visit} target={location.data ?? undefined} query={query ?? ''} />;
}

function Workbench({ target, query }: { target: WorkbenchLocation | undefined; query: string }) {
  const [tab, setTab] = useState<Tab>(
    target?.kind === 'note' || query ? 'notes' : target?.kind === 'report' ? 'reports' : 'today',
  );
  const [date, setDate] = useState(() => target?.date ?? localTodayDate());
  const [timelineOpen, setTimelineOpen] = useState(true);
  const [selection, setSelection] = useState<ReportSelection>({
    kind: undefined,
    id: target?.kind === 'report' ? target.id : null,
  });
  const [selectedNoteId, setSelectedNoteId] = useState<string | null>(target?.kind === 'note' ? target.id : null);
  const [dailyId, setDailyId] = useState<string | null>();
  const [captureOpen, setCaptureOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const toastTimer = useRef<number | undefined>(undefined);

  const { data: templates = [] } = useQuery(workbenchTemplatesQuery);
  const saveNote = useSaveNote();
  const openCreatedNote = useRef(false);

  const showToast = useCallback((msg: string) => {
    setToastMsg(msg);
    window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToastMsg(null), 2400);
  }, []);

  useEffect(() => () => window.clearTimeout(toastTimer.current), []);

  function selectReport(kind: WorkbenchReportKind | undefined, report?: WorkbenchReportDTO) {
    setSelection({ kind, id: report?.id ?? null });
    if (report?.kind === WorkbenchReportKind.Daily && report.periodStart === date) setDailyId(report.id);
  }

  function openReport(report: WorkbenchReportDTO) {
    selectReport(report.kind, report);
    setTab('reports');
  }

  const generation = useReportGeneration(
    date,
    (report) => {
      if (tab === 'today' && report.kind === WorkbenchReportKind.Daily) {
        selectReport(report.kind, report);
      } else openReport(report);
    },
    (report) => {
      openReport(report);
      showToast(C.reopenBeforeRedraft);
    },
  );

  function changeTab(next: Tab) {
    if (next === tab) return;
    generation.leave();
    openCreatedNote.current = false;
    setTab(next);
  }

  function changeDate(next: string) {
    generation.leave();
    setDailyId(undefined);
    setDate(next);
  }

  function handlePrimaryAction() {
    if (tab === 'notes') {
      openCreatedNote.current = true;
      saveNote.mutate(
        { title: '', content: '' },
        {
          onSuccess: (note) => {
            if (openCreatedNote.current) setSelectedNoteId(note.id);
          },
        },
      );
    } else generation.start(tab === 'today' ? WorkbenchTemplateKind.Daily : WorkbenchTemplateKind.Weekly);
  }

  const dailyTemplates = templates.filter((t) => t.kind === WorkbenchTemplateKind.Daily);
  const primaryLabel = tab === 'today' ? C.genDaily : tab === 'reports' ? C.genWeekly : C.newNote;
  const primaryIcon = tab === 'notes' ? 'plus' : 'sparkle';

  return (
    <div className={styles.root}>
      <header className={styles.topbar}>
        <nav className={styles.tabs} aria-label={C.title}>
          {(
            [
              ['today', C.tabToday],
              ['reports', C.tabReports],
              ['notes', C.tabNotes],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              className={`${styles.tabBtn} ${tab === key ? styles.tabActive : ''}`}
              onClick={() => changeTab(key)}
            >
              {label}
            </button>
          ))}
        </nav>
        <div className="grow" />
        <button
          type="button"
          className="btn primary sm"
          disabled={tab === 'notes' ? saveNote.isPending : generation.busy}
          onClick={handlePrimaryAction}
        >
          <Icon name={primaryIcon} size="sm" />
          {tab !== 'notes' && generation.busy ? C.generating : primaryLabel}
        </button>
        <button
          type="button"
          className="icon-btn"
          aria-label={C.openAssistant}
          title={C.openAssistant}
          onClick={() => {
            const ui = useUiStore.getState();
            ui.setAssistantOpen(!ui.assistantOpen);
          }}
        >
          <Icon name="message" />
        </button>
        <ActionMenu
          label={C.workbenchActions}
          items={[
            { kind: 'item', label: C.quickCapture, hint: '⌘⌥N', onSelect: () => setCaptureOpen(true) },
            {
              kind: 'item',
              label: C.genWeekly,
              disabled: generation.busy,
              onSelect: () => generation.start(WorkbenchTemplateKind.Weekly),
            },
            ...(tab === 'today'
              ? [
                  {
                    kind: 'item' as const,
                    label: timelineOpen ? C.hideActivity : C.showActivity,
                    onSelect: () => setTimelineOpen((v) => !v),
                  },
                ]
              : []),
            { kind: 'separator' },
            { kind: 'item', label: C.templatesAndSchedule, onSelect: () => setSettingsOpen(true) },
            { kind: 'item', label: C.exportMarkdown, onSelect: () => setExportOpen(true) },
          ]}
        />
      </header>

      {tab === 'notes' && saveNote.isError && <ErrorState error={saveNote.error} />}
      {generation.error && <ErrorState error={generation.error} />}
      {generation.dialog}
      <ScheduleFailures />
      {/* 新建时以用户主动回到列表或正文为准。加载完成后的默认选中不取消本次新建。 */}
      <div
        className={styles.body}
        onFocusCapture={() => {
          openCreatedNote.current = false;
        }}
      >
        {tab === 'today' && (
          <TodayView
            date={date}
            targetTodoId={target?.kind === 'todo' ? target.id : null}
            onDateChange={changeDate}
            timelineOpen={timelineOpen}
            dailyId={dailyId}
            prepare={generation.prepare}
            generating={generation.busy}
            dailyTemplates={dailyTemplates}
            onRedraft={generation.redraft}
            onCloseDraft={() => {
              generation.leave();
              setDailyId(null);
            }}
            onOpenReport={(report) => {
              generation.leave();
              openReport(report);
            }}
            onToast={showToast}
          />
        )}
        {tab === 'reports' && (
          <ReportsView
            selection={selection}
            onDelete={(id) => {
              setDailyId((current) => (current === id ? undefined : current));
              setSelection((current) => (current.id === id ? { kind: current.kind, id: null } : current));
            }}
            onSelect={(kind, report) => {
              generation.leave();
              selectReport(kind, report);
            }}
            prepare={generation.prepare}
            generating={generation.busy}
            onRedraft={generation.redraft}
            templates={templates}
            onOpenTemplates={() => setSettingsOpen(true)}
          />
        )}
        {tab === 'notes' && (
          <NotesView
            selectedNoteId={selectedNoteId}
            onSelectNote={(id) => {
              generation.leave();
              setSelectedNoteId(id);
            }}
            onDeleteNote={(id) => setSelectedNoteId((current) => (current === id ? null : current))}
            initialQuery={query}
            onExtractMemory={prepareMemory}
          />
        )}
      </div>

      <QuickCaptureDialog
        open={captureOpen}
        onOpenChange={setCaptureOpen}
        onSaved={(k, showResult) => {
          showToast(C.toastSaved);
          if (!showResult) return;
          changeTab(k === 'note' ? 'notes' : 'today');
        }}
      />
      <TemplatesScheduleDialog
        open={settingsOpen}
        onOpenChange={setSettingsOpen}
        templates={templates}
        onAskAiForTemplate={prepareTemplate}
        onToast={showToast}
      />
      <ExportMarkdownDialog open={exportOpen} onOpenChange={setExportOpen} onToast={showToast} />
      {toastMsg && (
        <div className={styles.toastBar} role="status" aria-live="polite">
          {toastMsg}
        </div>
      )}
    </div>
  );
}
