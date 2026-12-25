import {
  type WorkbenchActivityItemDTO,
  type WorkbenchReportDTO,
  type WorkbenchTemplateDTO,
  WorkbenchTodoPriority,
  WorkbenchTodoStatus,
} from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { Icon } from '../../components/icon.tsx';
import { IconButton } from '../../components/icon-button.tsx';
import { Markdown } from '../../components/markdown.tsx';
import { PERSONAL_WORKBENCH_COPY as C } from '../../copy/personal-workbench.ts';
import { projectsQuery } from '../projects/projects.queries.ts';
import { ActionMenu } from './action-menu.tsx';
import { createDebouncedSaver, reconcileRemoteText } from './debounced-save.ts';
import styles from './workbench.module.css';
import {
  useAppendJournal,
  useCarryOverTodos,
  useDeleteTodo,
  useSaveJournal,
  useUpsertTodo,
  workbenchDayQuery,
} from './workbench.queries.ts';
import { formatChineseDateTitle, localTodayDate, shiftLocalDate, stripMarkdownToPlain } from './workbench-date.ts';

type Props = {
  date: string;
  onDateChange(date: string): void;
  timelineOpen: boolean;
  draftReport: WorkbenchReportDTO | null;
  dailyTemplates: WorkbenchTemplateDTO[];
  onRedraft(templateId: string): void;
  onCloseDraft(): void;
  onOpenReport(reportId: string): void;
  onSendTodoToAgent(title: string): void;
  onToast(msg: string): void;
};

export function TodayView({
  date,
  onDateChange,
  timelineOpen,
  draftReport,
  dailyTemplates,
  onRedraft,
  onCloseDraft,
  onOpenReport,
  onSendTodoToAgent,
  onToast,
}: Props) {
  const { data: day } = useQuery(workbenchDayQuery(date));
  const { data: projects = [] } = useQuery(projectsQuery);
  const saveJournal = useSaveJournal();
  const appendJournal = useAppendJournal();
  const upsertTodo = useUpsertTodo();
  const carryOver = useCarryOverTodos();
  const deleteTodo = useDeleteTodo();

  const [newTodo, setNewTodo] = useState('');
  const [journalDraft, setJournalDraft] = useState('');
  const [carryDismissed, setCarryDismissed] = useState(false);
  const [projectFilter, setProjectFilter] = useState('all');
  const [slashOpen, setSlashOpen] = useState(false);
  const [syncTomorrow, setSyncTomorrow] = useState(true);
  const [hasPendingSave, setHasPendingSave] = useState(false);
  const [loadedDate, setLoadedDate] = useState('');
  const lastLoadedDate = useRef('');
  const lastSyncedRef = useRef<{ date: string; updatedAt: number; content: string } | null>(null);
  const submittedContentsRef = useRef<Set<string>>(new Set());
  const journalDraftRef = useRef(journalDraft);
  journalDraftRef.current = journalDraft;
  const mutateJournalRef = useRef(saveJournal.mutate);
  mutateJournalRef.current = saveJournal.mutate;
  const saverRef = useRef(
    createDebouncedSaver<{ date: string; content: string }>((payload) => {
      setHasPendingSave(false);
      submittedContentsRef.current.add(payload.content);
      mutateJournalRef.current(payload);
    }, 450),
  );

  const journalReady = day !== undefined && day.date === date && loadedDate === date;

  function flushJournalSave() {
    if (saverRef.current.flush()) setHasPendingSave(false);
  }

  useEffect(() => {
    if (!day || day.date !== date) return;
    if (lastLoadedDate.current !== day.date) {
      if (lastLoadedDate.current) saverRef.current.flush();
      submittedContentsRef.current.clear();
      setHasPendingSave(false);
      setJournalDraft(day.journal.content);
      setCarryDismissed(false);
      lastLoadedDate.current = day.date;
      setLoadedDate(day.date);
      lastSyncedRef.current = {
        date: day.date,
        updatedAt: day.journal.updatedAt,
        content: day.journal.content,
      };
      return;
    }
    const prev = lastSyncedRef.current;
    if (prev && (day.journal.updatedAt !== prev.updatedAt || day.journal.content !== prev.content)) {
      const hasLocalEdit = saverRef.current.isPending() || saveJournal.isPending;
      const isSelfEcho = submittedContentsRef.current.delete(day.journal.content);
      const res = reconcileRemoteText(
        journalDraftRef.current,
        prev.content,
        day.journal.content,
        hasLocalEdit,
        isSelfEcho,
      );
      lastSyncedRef.current = {
        date: day.date,
        updatedAt: day.journal.updatedAt,
        content: day.journal.content,
      };
      if (res.nextDraft !== journalDraftRef.current) {
        setJournalDraft(res.nextDraft);
        if (res.needsResave) {
          setHasPendingSave(true);
          saverRef.current.schedule({ date: day.date, content: res.nextDraft });
        }
      }
    }
  }, [day, date, saveJournal.isPending]);

  useEffect(
    () => () => {
      saverRef.current.flush();
    },
    [],
  );

  function scheduleJournalSave(nextText: string) {
    if (!journalReady || !day) return;
    setJournalDraft(nextText);
    setHasPendingSave(true);
    saverRef.current.schedule({ date: day.date, content: nextText });
  }

  function changeDate(nextDate: string) {
    flushJournalSave();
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
    scheduleJournalSave(next);
  }

  function toggleActivityExcluded(item: WorkbenchActivityItemDTO) {
    if (!journalReady || !day) return;
    saverRef.current.cancel();
    setHasPendingSave(false);
    const set = new Set(day.journal.excludedActivityKeys);
    if (set.has(item.key)) set.delete(item.key);
    else set.add(item.key);
    submittedContentsRef.current.add(journalDraft);
    saveJournal.mutate({ date: day.date, content: journalDraft, excludedActivityKeys: [...set] });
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

          {draftReport && (
            <section className={styles.aiDraft} aria-label={draftReport.title}>
              <div className={styles.aiDraftHead}>
                <span>{C.aiDraftLabel(draftReport.templateName, draftReport.evidence.length)}</span>
              </div>
              <Markdown source={draftReport.content} />
              <div className={styles.aiDraftFoot}>
                {draftReport.tomorrowSuggestions.length > 0 ? (
                  <label className={styles.quietCheck}>
                    <input type="checkbox" checked={syncTomorrow} onChange={(e) => setSyncTomorrow(e.target.checked)} />
                    <span>{C.syncTomorrow(draftReport.tomorrowSuggestions.length)}</span>
                  </label>
                ) : (
                  <span />
                )}
                <div className="row">
                  <button
                    type="button"
                    className="btn secondary sm"
                    onClick={() => {
                      void navigator.clipboard?.writeText(stripMarkdownToPlain(draftReport.content));
                      onToast(C.toastCopiedChat);
                    }}
                  >
                    {C.copyForChat}
                  </button>
                  <button
                    type="button"
                    className="btn primary sm"
                    onClick={() => {
                      if (syncTomorrow) {
                        const tomorrow = shiftLocalDate(date, 1);
                        for (const title of draftReport.tomorrowSuggestions) {
                          upsertTodo.mutate({
                            date: tomorrow,
                            title,
                            sourceLabel: '明日计划',
                          });
                        }
                      }
                      onOpenReport(draftReport.id);
                    }}
                  >
                    {C.saveDraftAsReport}
                  </button>
                  <ActionMenu
                    label={C.moreActions}
                    items={[
                      ...dailyTemplates.map((tpl) => ({
                        kind: 'item' as const,
                        label: `${C.redraftWithTemplate} · ${tpl.name}`,
                        onSelect: () => onRedraft(tpl.id),
                      })),
                      { kind: 'separator' },
                      {
                        kind: 'item',
                        label: C.appendToJournal,
                        onSelect: () => {
                          appendJournal.mutate({ date, content: draftReport.content });
                          lastLoadedDate.current = '';
                          onCloseDraft();
                          onToast(C.toastSaved);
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
              <span>{saveJournal.isPending || hasPendingSave ? C.saving : C.autoSaved}</span>
            </div>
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
              onBlur={flushJournalSave}
              onChange={(e) => {
                const value = e.target.value;
                scheduleJournalSave(value);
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
            >
              <option value="all">{C.allProjects}</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </div>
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
                          scheduleJournalSave(next);
                          onToast(C.toastCited);
                        }}
                      >
                        {C.cite}
                      </button>
                      <button type="button" className={styles.tlMiniBtn} onClick={() => toggleActivityExcluded(item)}>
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
