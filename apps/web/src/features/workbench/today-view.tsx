import {
  type WorkbenchActivityItemDTO,
  type WorkbenchJournalDTO,
  type WorkbenchReportDTO,
  WorkbenchReportStatus,
  type WorkbenchTemplateDTO,
  WorkbenchTodoPriority,
  WorkbenchTodoStatus,
} from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { type Ref, useImperativeHandle, useState } from 'react';
import { ErrorState } from '../../components/error-state.tsx';
import { Icon } from '../../components/icon.tsx';
import { IconButton } from '../../components/icon-button.tsx';
import { Markdown } from '../../components/markdown.tsx';
import { PERSONAL_WORKBENCH_COPY as C } from '../../copy/personal-workbench.ts';
import { projectsQuery } from '../projects/projects.queries.ts';
import { ActionMenu } from './action-menu.tsx';
import { EditFailure } from './edit-failure.tsx';
import type { Redraft } from './report-generation.tsx';
import { createWorkbenchEditor } from './use-workbench-editor.ts';
import styles from './workbench.module.css';
import {
  type PrepareReport,
  useAppendJournal,
  useCarryOverTodos,
  useDeleteTodo,
  useSaveJournal,
  useUpsertTodo,
  useWorkbenchReport,
  workbenchDayQuery,
} from './workbench.queries.ts';
import { formatChineseDateTitle, localTodayDate, shiftLocalDate, stripMarkdownToPlain } from './workbench-date.ts';

type Props = {
  date: string;
  onDateChange(date: string): void;
  timelineOpen: boolean;
  /** undefined 跟随当天的唯一报告，null 表示用户已收起卡片。 */
  dailyId: string | null | undefined;
  prepare: Ref<PrepareReport>;
  generating: boolean;
  dailyTemplates: WorkbenchTemplateDTO[];
  onRedraft: Redraft;
  onCloseDraft(): void;
  onOpenReport(report: WorkbenchReportDTO): void;
  onSendTodoToAgent(title: string): void;
  onToast(msg: string): void;
};

const useJournalEditor = createWorkbenchEditor<WorkbenchJournalDTO, string>();

export function TodayView({
  date,
  onDateChange,
  timelineOpen,
  dailyId,
  prepare,
  generating,
  dailyTemplates,
  onRedraft,
  onCloseDraft,
  onOpenReport,
  onSendTodoToAgent,
  onToast,
}: Props) {
  const dayQuery = useQuery(workbenchDayQuery(date));
  const day = dayQuery.data;
  const latest = day?.latestDailyReport;
  const id = dailyId === undefined ? (latest?.id ?? null) : dailyId;
  const { report, error: reportError } = useWorkbenchReport(id, latest);
  const finalized = report?.status === WorkbenchReportStatus.Finalized;
  const { data: projects = [] } = useQuery(projectsQuery);
  const saveJournal = useSaveJournal();
  const appendJournal = useAppendJournal();
  const upsertTodo = useUpsertTodo();
  const carryOver = useCarryOverTodos();
  const deleteTodo = useDeleteTodo();

  const [newTodo, setNewTodo] = useState('');
  const [carryDismissed, setCarryDismissed] = useState(false);
  const [projectFilter, setProjectFilter] = useState('all');
  const [slashOpen, setSlashOpen] = useState(false);
  const [syncTomorrow, setSyncTomorrow] = useState(true);
  const setActivity = useSaveJournal();
  const editor = useJournalEditor(date, day?.journal, (content, updatedAt) =>
    saveJournal.mutateAsync({ date, content, updatedAt }),
  );
  const journalDraft = editor.value ?? day?.journal.content ?? '';
  const journalReady = day?.date === date;
  useImperativeHandle(prepare, () => (_input, ready) => {
    if (!journalReady) return ready();
    return editor.afterSave((_saved, stillHere) => {
      if (stillHere) ready();
    });
  });

  function changeDate(nextDate: string) {
    editor.flush();
    appendJournal.reset();
    setCarryDismissed(false);
    setSlashOpen(false);
    onDateChange(nextDate);
  }

  function insertSlash(kind: 'meeting' | 'debug' | 'risk') {
    if (!journalReady || !day) return;
    const snippets = {
      meeting: '### 会议纪要\n- 参与人：\n- 结论：\n- 待跟进：',
      debug: '### 排查线索\n- 现象：\n- 依据：\n- 结论：',
      risk: '### 风险与卡点\n- 影响：\n- 需协助：',
    };
    const next = `${journalDraft.replace(/\/$/, '')}${snippets[kind]}\n`;
    setSlashOpen(false);
    editor.edit(next);
  }

  function toggleActivityExcluded(item: WorkbenchActivityItemDTO) {
    if (!journalReady || !day) return;
    setActivity.mutate({ date, activity: { key: item.key, excluded: !item.excluded } });
  }

  const todos = day?.todos ?? [];
  const remain = todos.filter((t) => t.status !== WorkbenchTodoStatus.Done).length;
  const doneCount = todos.length - remain;
  const activities = day?.activity.items ?? [];
  const shownActivities =
    projectFilter === 'all' ? activities : activities.filter((a) => a.projectId === projectFilter);
  const yesterdayLeft = day?.yesterdayUnfinished ?? [];
  const projectMap = new Map(projects.map((p) => [p.id, p.name]));

  return (
    <div className={`${styles.todayGrid} ${timelineOpen ? '' : styles.todayGridNoTl}`}>
      <div className={styles.todayCanvas}>
        <div className={styles.paper}>
          <header className={styles.dayHead}>
            <div className={styles.dayTitleRow}>
              <h1 className={styles.dayTitle}>{formatChineseDateTitle(date)}</h1>
              <div className={styles.dayPager}>
                <IconButton icon="chevLeft" label={C.prevDay} onClick={() => changeDate(shiftLocalDate(date, -1))} />
                <button type="button" className="btn ghost sm" onClick={() => changeDate(localTodayDate())}>
                  {C.todayBtn}
                </button>
                <IconButton icon="chevRight" label={C.nextDay} onClick={() => changeDate(shiftLocalDate(date, 1))} />
              </div>
            </div>
            <p className={styles.daySub}>
              {C.remainTodos(remain)} · {C.activitySummary(activities.length)}
            </p>
          </header>

          {!carryDismissed && yesterdayLeft.length > 0 && date === localTodayDate() && (
            <div className={styles.carryLine}>
              <span>{C.yesterdayLeft(yesterdayLeft.length)}</span>
              <div className="row">
                <button
                  type="button"
                  className="btn ghost sm"
                  onClick={() => carryOver.mutate({ ids: yesterdayLeft.map((t) => t.id), targetDate: date })}
                >
                  {C.carryOver}
                </button>
                <IconButton icon="x" label={C.ignore} onClick={() => setCarryDismissed(true)} />
              </div>
            </div>
          )}

          {reportError && <ErrorState error={reportError} />}
          {report && !reportError && (
            <section className={styles.aiDraft} aria-label={report.title}>
              <div className={styles.aiDraftHead}>
                <span>
                  {C.reportCard(
                    finalized ? C.reportFinalized : C.reportDraft,
                    report.templateName,
                    report.evidence.length,
                  )}
                </span>
              </div>
              {report.manuallyEdited && day?.reportsWithNewEvidence.includes(report.id) && (
                <span className={styles.newEvidence}>{C.newEvidence}</span>
              )}
              <Markdown source={report.content} />
              <div className={styles.aiDraftFoot}>
                {!finalized && report.tomorrowSuggestions.length > 0 ? (
                  <label className={styles.quietCheck}>
                    <input type="checkbox" checked={syncTomorrow} onChange={(e) => setSyncTomorrow(e.target.checked)} />
                    <span>{C.syncTomorrow(report.tomorrowSuggestions.length)}</span>
                  </label>
                ) : (
                  <span />
                )}
                <div className="row">
                  <button
                    type="button"
                    className="btn secondary sm"
                    onClick={() => {
                      void navigator.clipboard?.writeText(stripMarkdownToPlain(report.content));
                      onToast(C.toastCopiedChat);
                    }}
                  >
                    {C.copyForChat}
                  </button>
                  <button
                    type="button"
                    className="btn primary sm"
                    onClick={() => {
                      if (!finalized && syncTomorrow) {
                        const tomorrow = shiftLocalDate(date, 1);
                        for (const title of report.tomorrowSuggestions) {
                          upsertTodo.mutate({
                            date: tomorrow,
                            title,
                            sourceLabel: '明日计划',
                          });
                        }
                      }
                      onOpenReport(report);
                    }}
                  >
                    {finalized ? C.openReport : C.saveDraftAsReport}
                  </button>
                  <ActionMenu
                    label={C.moreActions}
                    items={[
                      ...(finalized ? [] : dailyTemplates).map((tpl) => ({
                        kind: 'item' as const,
                        label: `${C.redraftWithTemplate} · ${tpl.name}`,
                        disabled: generating,
                        onSelect: () => onRedraft(report, tpl.id),
                      })),
                      { kind: 'separator' },
                      {
                        kind: 'item',
                        label: C.appendToJournal,
                        onSelect: () => {
                          appendJournal.mutate(
                            { date, content: report.content },
                            {
                              onSuccess: () => {
                                onCloseDraft();
                                onToast(C.toastSaved);
                              },
                            },
                          );
                        },
                      },
                      { kind: 'item', label: C.closeDraft, onSelect: onCloseDraft },
                    ]}
                  />
                </div>
              </div>
            </section>
          )}

          <section>
            <div className={styles.secLabel}>
              <span>{C.todosTitle}</span>
              <span>
                {doneCount}/{todos.length}
              </span>
            </div>
            <div className={styles.todoList}>
              {todos.map((t) => {
                const isDone = t.status === WorkbenchTodoStatus.Done;
                return (
                  <div key={t.id} className={styles.todoRow}>
                    <button
                      type="button"
                      className={`${styles.todoCheck} ${isDone ? styles.todoCheckDone : ''}`}
                      aria-label={isDone ? C.reopenTodo : C.markDone}
                      onClick={() =>
                        upsertTodo.mutate({
                          id: t.id,
                          status: isDone ? WorkbenchTodoStatus.Todo : WorkbenchTodoStatus.Done,
                        })
                      }
                    >
                      {isDone && <Icon name="check" size="sm" />}
                    </button>
                    <div className="grow">
                      <div className={`${styles.todoText} ${isDone ? styles.todoDoneText : ''}`}>{t.title}</div>
                      <div className={styles.todoMeta}>
                        <span>{t.projectId ? (projectMap.get(t.projectId) ?? C.noProject) : C.noProject}</span>
                        {t.priority === WorkbenchTodoPriority.High && (
                          <span className={`${styles.badge} ${styles.badgeDanger}`}>{C.highPriority}</span>
                        )}
                        {t.sourceLabel && <span className={styles.badge}>{t.sourceLabel}</span>}
                        {t.linkedTaskId && <span className={`${styles.badge} ${styles.badgeAccent}`}>已关联任务</span>}
                      </div>
                    </div>
                    <ActionMenu
                      label={C.todoMore}
                      triggerClassName={`icon-btn ${styles.rowMore}`}
                      items={[
                        { kind: 'item', label: C.sendToAgent, onSelect: () => onSendTodoToAgent(t.title) },
                        {
                          kind: 'item',
                          label: t.priority === WorkbenchTodoPriority.High ? C.markNormal : C.markHigh,
                          onSelect: () =>
                            upsertTodo.mutate({
                              id: t.id,
                              priority:
                                t.priority === WorkbenchTodoPriority.High
                                  ? WorkbenchTodoPriority.Normal
                                  : WorkbenchTodoPriority.High,
                            }),
                        },
                        { kind: 'separator' },
                        { kind: 'item', label: C.delete, danger: true, onSelect: () => deleteTodo.mutate(t.id) },
                      ]}
                    />
                  </div>
                );
              })}

              <form
                className={styles.todoAddLine}
                onSubmit={(e) => {
                  e.preventDefault();
                  const title = newTodo.trim();
                  if (!title) return;
                  setNewTodo('');
                  upsertTodo.mutate({ date, title });
                }}
              >
                <Icon name="plus" size="sm" />
                <input
                  className={styles.todoAddInput}
                  value={newTodo}
                  onChange={(e) => setNewTodo(e.target.value)}
                  placeholder={C.addTodoPlaceholder}
                />
              </form>
            </div>
          </section>

          <section>
            <div className={styles.secLabel}>
              <span>{C.journalTitle}</span>
              {journalReady && !editor.error && <span>{editor.saving ? C.saving : C.autoSaved}</span>}
            </div>
            <EditFailure
              error={editor.error}
              latest={dayQuery.isFetching || dayQuery.isError ? undefined : day?.journal.content}
              retry={editor.retry}
            />
            {dayQuery.isError && <ErrorState error={dayQuery.error} onRetry={() => void dayQuery.refetch()} />}
            {appendJournal.isError && <ErrorState error={appendJournal.error} />}
            {slashOpen && (
              <div className={styles.slashBar} role="menu" aria-label={C.slashHeading}>
                <span className="hint">{C.slashHeading}</span>
                <button type="button" className="btn ghost sm" onClick={() => insertSlash('meeting')}>
                  {C.slashMeeting}
                </button>
                <button type="button" className="btn ghost sm" onClick={() => insertSlash('debug')}>
                  {C.slashDebug}
                </button>
                <button type="button" className="btn ghost sm" onClick={() => insertSlash('risk')}>
                  {C.slashRisk}
                </button>
                <IconButton icon="x" label={C.cancel} onClick={() => setSlashOpen(false)} />
              </div>
            )}
            <textarea
              className={styles.journalArea}
              value={journalReady ? journalDraft : ''}
              disabled={!journalReady}
              onBlur={editor.flush}
              onChange={(e) => {
                const value = e.target.value;
                editor.edit(value);
                if (value.endsWith('/') && (value.length === 1 || /[\s\n]\/$/.test(value))) {
                  setSlashOpen(true);
                } else if (slashOpen) {
                  setSlashOpen(false);
                }
              }}
              placeholder={C.journalPlaceholder}
            />
          </section>
        </div>
      </div>

      {timelineOpen && (
        <aside className={styles.tlAside} aria-label={C.activityTitle}>
          <div className="row" style={{ justifyContent: 'space-between' }}>
            <span className={styles.secLabel} style={{ margin: 0 }}>
              {C.activityTitle}
            </span>
            <select
              className={styles.tlFilterSel}
              value={projectFilter}
              onChange={(e) => setProjectFilter(e.target.value)}
              aria-label={C.allProjects}
              title={C.activityFilter}
            >
              <option value="all">{C.allProjects}</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </div>
          {setActivity.isError && <ErrorState error={setActivity.error} />}
          {shownActivities.length === 0 ? (
            <p className="hint">{C.noActivity}</p>
          ) : (
            <div className={styles.timeline}>
              {shownActivities.map((item) => (
                <div key={item.key} className={styles.tlRow}>
                  <span className={styles.tlTime}>{item.time}</span>
                  <span className={styles.tlDot} />
                  <div className={`${styles.tlContent} ${item.excluded ? styles.tlExcluded : ''}`}>
                    <div className={styles.tlTitle}>{item.title}</div>
                    <div className={styles.tlMeta}>
                      {item.projectName ? `${item.projectName} · ` : ''}
                      {item.summary}
                    </div>
                    <div className={styles.tlHoverActs}>
                      <button
                        type="button"
                        className={styles.tlMiniBtn}
                        onClick={() => {
                          if (!journalReady || !day) return;
                          const line = `- [${item.time}] ${item.title}`;
                          const next = journalDraft.trim() ? `${journalDraft.trimEnd()}\n${line}` : line;
                          editor.edit(next);
                          onToast(C.toastCited);
                        }}
                      >
                        {C.cite}
                      </button>
                      <button
                        type="button"
                        className={styles.tlMiniBtn}
                        disabled={setActivity.isPending}
                        onClick={() => toggleActivityExcluded(item)}
                      >
                        {item.excluded ? C.restoreInclude : C.exclude}
                      </button>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </aside>
      )}
    </div>
  );
}
