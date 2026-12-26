import { type WorkbenchReportDTO, WorkbenchReportKind, WorkbenchTemplateKind } from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ErrorState } from '../../components/error-state.tsx';
import { Icon } from '../../components/icon.tsx';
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

type Tab = 'today' | 'reports' | 'notes';

export function WorkbenchPage() {
  const [tab, setTab] = useState<Tab>('today');
  const [date, setDate] = useState(localTodayDate);
  const [timelineOpen, setTimelineOpen] = useState(true);
  const [selection, setSelection] = useState<ReportSelection>({ kind: undefined, id: null });
  const [selectedNoteId, setSelectedNoteId] = useState<string | null>(null);
  const [dailyId, setDailyId] = useState<string | null>();
  const [captureOpen, setCaptureOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const toastTimer = useRef<number | undefined>(undefined);

  const { data: templates = [] } = useQuery(workbenchTemplatesQuery);
  const saveNote = useSaveNote();

  const showToast = useCallback((msg: string) => {
    setToastMsg(msg);
    window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToastMsg(null), 2400);
  }, []);

  useEffect(() => () => window.clearTimeout(toastTimer.current), []);

  function openAssistantWithPrompt(prompt: string) {
    void navigator.clipboard?.writeText(prompt);
    useUiStore.setState({ assistantOpen: true });
    showToast('已打开主 Agent 并复制指令，粘贴发送即可');
  }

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
    setTab(next);
  }

  function changeDate(next: string) {
    generation.leave();
    setDailyId(undefined);
    setDate(next);
  }

  function handlePrimaryAction() {
    if (tab === 'notes') {
      saveNote.mutate({ title: '', content: '' }, { onSuccess: (note) => setSelectedNoteId(note.id) });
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
          onClick={() => useUiStore.setState((s) => ({ assistantOpen: !s.assistantOpen }))}
        >
          <Icon name="message" />
        </button>
        <ActionMenu
          label={C.moreActions}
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
      <div className={styles.body}>
        {tab === 'today' && (
          <TodayView
            date={date}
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
            onSendTodoToAgent={(title) => openAssistantWithPrompt(`帮我跟进这条待办：${title}`)}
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
            onToast={showToast}
          />
        )}
        {tab === 'notes' && (
          <NotesView
            selectedNoteId={selectedNoteId}
            onSelectNote={(id) => {
              generation.leave();
              setSelectedNoteId(id);
            }}
            onJumpToday={(d) => {
              if (d) changeDate(d);
              changeTab('today');
            }}
            onJumpReport={(id) => {
              setSelection({ kind: undefined, id });
              changeTab('reports');
            }}
            onExtractMemory={({ title, content }) => {
              showToast(C.toastMemorySent);
              openAssistantWithPrompt(
                `请帮我把下面这条个人工作台笔记提炼为一条简洁的助手长期记忆（请走 memory_create 确认）：\n\n标题：${title}\n内容：${content.slice(0, 600)}`,
              );
            }}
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
        onAskAiForTemplate={(p) =>
          openAssistantWithPrompt(
            `请使用个人工作台的模板接口（workbench_upsertTemplate）按以下要求创建或更新一个自定义报告模板：\n${p}`,
          )
        }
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
