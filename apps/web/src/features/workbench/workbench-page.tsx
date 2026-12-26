import { type WorkbenchReportDTO, WorkbenchTemplateKind } from '@aw/shared';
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
import { ReportsView } from './reports-view.tsx';
import { TemplatesScheduleDialog } from './templates-schedule-dialog.tsx';
import { TodayView } from './today-view.tsx';
import styles from './workbench.module.css';
import { useGenerateReport, useSaveNote, workbenchTemplatesQuery } from './workbench.queries.ts';
import { localTodayDate, weekBoundsOf } from './workbench-date.ts';

type Tab = 'today' | 'reports' | 'notes';

export function WorkbenchPage() {
  const [tab, setTab] = useState<Tab>('today');
  const [date, setDate] = useState(localTodayDate);
  const [timelineOpen, setTimelineOpen] = useState(true);
  const [selectedReportId, setSelectedReportId] = useState<string | null>(null);
  const [selectedNoteId, setSelectedNoteId] = useState<string | null>(null);
  const [draftReportsByDate, setDraftReportsByDate] = useState<Record<string, WorkbenchReportDTO>>({});
  const [captureOpen, setCaptureOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const toastTimer = useRef<number | undefined>(undefined);

  const { data: templates = [] } = useQuery(workbenchTemplatesQuery);
  const generateReport = useGenerateReport();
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

  function handlePrimaryAction() {
    if (tab === 'today') {
      generateReport.mutate(
        { kind: WorkbenchTemplateKind.Daily, periodStart: date, periodEnd: date },
        {
          onSuccess: (report) => {
            setDraftReportsByDate((prev) => ({ ...prev, [report.periodStart]: report }));
            showToast(C.toastDraftReady);
          },
        },
      );
    } else if (tab === 'reports') {
      const week = weekBoundsOf(date);
      generateReport.mutate(
        { kind: WorkbenchTemplateKind.Weekly, periodStart: week.from, periodEnd: week.to },
        {
          onSuccess: (report) => {
            setSelectedReportId(report.id);
            showToast(C.toastDraftReady);
          },
        },
      );
    } else {
      saveNote.mutate(
        { title: '', content: '' },
        {
          onSuccess: (note) => setSelectedNoteId(note.id),
        },
      );
    }
  }

  const dailyTemplates = templates.filter((t) => t.kind === WorkbenchTemplateKind.Daily);
  const rawDraft = draftReportsByDate[date] ?? null;
  const activeDraft = rawDraft && rawDraft.periodStart === date && rawDraft.periodEnd === date ? rawDraft : null;
  const clearDraftForDate = (targetDate: string) => {
    setDraftReportsByDate((prev) => {
      if (!(targetDate in prev)) return prev;
      const next = { ...prev };
      delete next[targetDate];
      return next;
    });
  };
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
              onClick={() => setTab(key)}
            >
              {label}
            </button>
          ))}
        </nav>
        <div className="grow" />
        <button
          type="button"
          className="btn primary sm"
          disabled={tab === 'notes' ? saveNote.isPending : generateReport.isPending}
          onClick={handlePrimaryAction}
        >
          <Icon name={primaryIcon} size="sm" />
          {primaryLabel}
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
              onSelect: () => {
                const week = weekBoundsOf(date);
                generateReport.mutate(
                  { kind: WorkbenchTemplateKind.Weekly, periodStart: week.from, periodEnd: week.to },
                  {
                    onSuccess: (report) => {
                      setSelectedReportId(report.id);
                      setTab('reports');
                      showToast(C.toastDraftReady);
                    },
                  },
                );
              },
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
      {tab !== 'notes' && generateReport.isError && <ErrorState error={generateReport.error} />}
      <div className={styles.body}>
        {tab === 'today' && (
          <TodayView
            date={date}
            onDateChange={setDate}
            timelineOpen={timelineOpen}
            draftReport={activeDraft}
            dailyTemplates={dailyTemplates}
            onRedraft={(templateId) => {
              const targetStart = activeDraft?.periodStart ?? date;
              const targetEnd = activeDraft?.periodEnd ?? date;
              generateReport.mutate(
                {
                  kind: WorkbenchTemplateKind.Daily,
                  periodStart: targetStart,
                  periodEnd: targetEnd,
                  templateId,
                  ...(activeDraft ? { reportId: activeDraft.id } : {}),
                },
                {
                  onSuccess: (report) => {
                    setDraftReportsByDate((prev) => ({ ...prev, [report.periodStart]: report }));
                    showToast(C.toastDraftReady);
                  },
                },
              );
            }}
            onCloseDraft={() => clearDraftForDate(date)}
            onOpenReport={(id) => {
              clearDraftForDate(date);
              setSelectedReportId(id);
              setTab('reports');
            }}
            onSendTodoToAgent={(title) => openAssistantWithPrompt(`帮我跟进这条待办：${title}`)}
            onToast={showToast}
          />
        )}
        {tab === 'reports' && (
          <ReportsView
            selectedReportId={selectedReportId}
            onSelectReport={setSelectedReportId}
            templates={templates}
            onOpenTemplates={() => setSettingsOpen(true)}
            onToast={showToast}
          />
        )}
        {tab === 'notes' && (
          <NotesView
            selectedNoteId={selectedNoteId}
            onSelectNote={setSelectedNoteId}
            onJumpToday={(d) => {
              if (d) setDate(d);
              setTab('today');
            }}
            onJumpReport={(id) => {
              setSelectedReportId(id);
              setTab('reports');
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
          if (k === 'note') setTab('notes');
          else setTab('today');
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
