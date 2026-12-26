import {
  type DiffFile,
  DiffFileStatus,
  InboxKind,
  NodeStatus,
  type NodeSummaryDTO,
  type TaskDetailDTO,
  TaskStatus,
  WorkflowDeliverable,
  WorktreeStatus,
} from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ROUTES } from '../../app/routes.ts';
import { Button } from '../../components/button.tsx';
import { FileDiff } from '../../components/diff/diff-browser.tsx';
import { DiffDialog } from '../../components/diff/diff-dialog.tsx';
import type { DiffMode } from '../../components/diff/diff-view.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { Icon } from '../../components/icon.tsx';
import { Markdown } from '../../components/markdown.tsx';
import { DEV_COPY as D } from '../../copy/assistant-workbench.ts';
import { COLLABORATION_COPY as C } from '../../copy/collaboration.ts';
import { MATERIALS_COPY as M } from '../../copy/collaboration-materials.ts';
import { COMMON_COPY } from '../../copy/common.ts';
import { DIFF_COPY } from '../../copy/diff.ts';
import { SKILLS_COPY } from '../../copy/skills.ts';
import { NODE_STATUS_LABEL, TASK_COPY } from '../../copy/tasks.ts';
import { SentAttachments } from '../attachments/sent-attachments.tsx';
import { InboxCard } from '../inbox/inbox-card.tsx';
import { UsedSkills } from '../skills/used-skills.tsx';
import { FailurePanel } from '../task-detail/failure-panel.tsx';
import { NodeDrawer, NodeTab } from '../task-detail/node-drawer.tsx';
import { PlanReview } from '../task-detail/plan-review.tsx';
import { TaskResult } from '../task-detail/result-card.tsx';
import { TaskRunActions } from '../task-detail/task-header.tsx';
import { TaskBadge } from '../tasks/task-badge.tsx';
import { taskDiffFileQuery, taskDiffQuery, taskQuery } from '../tasks/tasks.queries.ts';
import { AttemptLinks } from './browser-activity.tsx';
import { CollaborationOrigin } from './collaboration-origin.tsx';
import styles from './collaboration-task.module.css';
import { followAssistant } from './handoff.ts';
import { ResultDetails } from './result-details.tsx';
import { rememberOpenStep, taskSteps } from './work-position.ts';
import diffStyles from './workspace-changes.module.css';
import { DiffMeter, filterChangeRows, splitFilePath, summarizeDiffStats } from './workspace-changes.tsx';
import { openWorkspaceTab, type WorkspaceTab } from './workspace-state.ts';

type Props = { conversationId: string; tab: Extract<WorkspaceTab, { kind: 'task' }> };
type NodeVisualState = 'done' | 'skipped' | 'running' | 'waiting' | 'failed' | 'idle';

const FINISHED_STATUSES: readonly NodeStatus[] = [NodeStatus.Done, NodeStatus.Skipped];
const ACTIVE_TASK_STATUSES: readonly TaskStatus[] = [TaskStatus.Preparing, TaskStatus.Planning, TaskStatus.Running];

function nodeVisualState(status: NodeStatus): NodeVisualState {
  switch (status) {
    case NodeStatus.Done:
      return 'done';
    case NodeStatus.Skipped:
      return 'skipped';
    case NodeStatus.Running:
      return 'running';
    case NodeStatus.WaitingInput:
    case NodeStatus.Verifying:
    case NodeStatus.AwaitingAcceptance:
      return 'waiting';
    case NodeStatus.Failed:
      return 'failed';
    case NodeStatus.Pending:
    case NodeStatus.Ready:
    case NodeStatus.Cancelled:
      return 'idle';
  }
}

function NodeMarker({ state }: { state: NodeVisualState }) {
  return (
    <span className={styles.nodeDot} data-state={state} aria-hidden="true">
      {state === 'done' || state === 'skipped' ? (
        <Icon name="check" size="sm" />
      ) : state === 'failed' ? (
        <Icon name="x" size="sm" />
      ) : state === 'running' || state === 'waiting' ? (
        <span className={styles.innerDot} />
      ) : null}
    </span>
  );
}

function StepsTimeline({ nodes, onOpen }: { nodes: readonly NodeSummaryDTO[]; onOpen: (id: string) => void }) {
  const doneCount = nodes.filter((node) => FINISHED_STATUSES.includes(node.status)).length;
  const percent = nodes.length > 0 ? Math.round((doneCount / nodes.length) * 100) : 0;
  return (
    <section className={styles.stepsCard} aria-label={C.steps}>
      <div className={styles.cardHead}>
        <h3 className={styles.cardTitle}>{C.steps}</h3>
        <div className={styles.bar} aria-hidden="true">
          <span className={styles.barFill} style={{ width: `${percent}%` }} />
        </div>
        <span className={styles.stepsCount}>{TASK_COPY.stepsDone(doneCount, nodes.length)}</span>
      </div>
      <ol className={styles.timeline}>
        {nodes.map((node) => {
          const state = nodeVisualState(node.status);
          return (
            <li className={styles.stepItem} key={node.id}>
              <button className={styles.stepBtn} data-state={state} type="button" onClick={() => onOpen(node.id)}>
                <NodeMarker state={state} />
                <span className={styles.stepBody}>
                  <span className={styles.stepTitle}>{node.title}</span>
                  <span className={styles.stepMeta}>
                    {node.roleName} · {NODE_STATUS_LABEL[node.status]}
                  </span>
                </span>
                <span className={styles.stepChevron} aria-hidden="true">
                  <Icon name="chevRight" size="sm" />
                </span>
              </button>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

export function TaskDetail({ conversationId, tab }: Props) {
  const query = useQuery(taskQuery(tab.id));
  if (query.isError) return <ErrorState error={query.error} onRetry={() => void query.refetch()} />;
  if (query.isPending) return <p className="hint">{COMMON_COPY.loading}</p>;
  if (tab.node && !query.data.nodes.some((node) => node.id === tab.node?.id))
    return (
      <>
        <p role="alert">{C.missingStep}</p>
        <CollaborationOrigin kind="task" id={tab.id} conversationId={conversationId} />
      </>
    );
  return <Details conversationId={conversationId} tab={tab} task={query.data} />;
}

const TASK_DIFF_BADGE: Record<
  DiffFileStatus,
  { label: 'A' | 'M' | 'D' | 'R'; tone: 'added' | 'modified' | 'deleted' | 'renamed' }
> = {
  [DiffFileStatus.Added]: { label: 'A', tone: 'added' },
  [DiffFileStatus.Modified]: { label: 'M', tone: 'modified' },
  [DiffFileStatus.Deleted]: { label: 'D', tone: 'deleted' },
  [DiffFileStatus.Renamed]: { label: 'R', tone: 'renamed' },
};

const TASK_STREAM_FOLD_THRESHOLD = 20;
const TASK_STREAM_INITIAL_OPEN = 8;

function TaskInlineDiff({
  taskId,
  files,
  isPending,
  error,
  onRetry,
  onExpandDialog,
}: {
  taskId: string;
  files: readonly DiffFile[];
  isPending: boolean;
  error: unknown;
  onRetry: () => void;
  onExpandDialog: () => void;
}) {
  const [layout, setLayout] = useState<'stream' | 'focus'>('stream');
  const [mode, setMode] = useState<DiffMode>('unified');
  const [filter, setFilter] = useState('');
  const [manifestOpen, setManifestOpen] = useState(true);
  const [selectedPath, setSelectedPath] = useState<string | undefined>(undefined);
  const [foldState, setFoldState] = useState<Map<string, boolean>>(() => new Map());
  const cardRefs = useRef<Map<string, HTMLElement>>(new Map());
  const [flashPath, setFlashPath] = useState<string | null>(null);
  const flashTimer = useRef<number | undefined>(undefined);
  useEffect(
    () => () => {
      if (flashTimer.current !== undefined) window.clearTimeout(flashTimer.current);
    },
    [],
  );
  const fileQuery = useMemo(() => taskDiffFileQuery(taskId), [taskId]);

  const filteredFiles = useMemo(() => filterChangeRows(files, filter), [files, filter]);
  const stats = useMemo(() => summarizeDiffStats(files), [files]);

  if (error) return <ErrorState error={error} onRetry={onRetry} />;
  if (isPending) return <p className="hint">{COMMON_COPY.loading}</p>;

  const selected = filteredFiles.find((f) => f.path === selectedPath) ?? filteredFiles[0];
  const visibleFiles = layout === 'focus' ? (selected ? [selected] : []) : filteredFiles;

  const isCardOpen = (path: string, index: number) => {
    const explicit = foldState.get(path);
    if (explicit !== undefined) return explicit;
    if (filteredFiles.length > TASK_STREAM_FOLD_THRESHOLD && index >= TASK_STREAM_INITIAL_OPEN) return false;
    return true;
  };

  const toggleCard = (path: string, nextOpen: boolean) => {
    setFoldState((prev) => {
      const next = new Map(prev);
      next.set(path, nextOpen);
      return next;
    });
  };

  const anyExpanded = filteredFiles.some((f, index) => isCardOpen(f.path, index));
  const setAllCards = (open: boolean) => {
    const next = new Map<string, boolean>();
    for (const file of files) next.set(file.path, open);
    setFoldState(next);
  };

  const handleSelectFile = (path: string) => {
    setSelectedPath(path);
    if (layout === 'stream') {
      toggleCard(path, true);
      window.requestAnimationFrame(() => {
        cardRefs.current.get(path)?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        setFlashPath(path);
        if (flashTimer.current !== undefined) window.clearTimeout(flashTimer.current);
        flashTimer.current = window.setTimeout(() => setFlashPath((cur) => (cur === path ? null : cur)), 1200);
      });
    }
  };

  return (
    <div className={styles.inlineDiffWrap}>
      <div className={diffStyles.header}>
        <div className={diffStyles.statsRow}>
          <span className={diffStyles.statFiles}>{D.diffFilesCount(stats.fileCount)}</span>
          {stats.hasStats && (
            <>
              <span className={diffStyles.statAdd}>+{stats.additions}</span>
              <span className={diffStyles.statDel}>−{stats.deletions}</span>
              <DiffMeter additions={stats.additions} deletions={stats.deletions} />
            </>
          )}
          <button
            type="button"
            className={diffStyles.cardActionBtn}
            style={{ marginInlineStart: 'auto' }}
            onClick={onExpandDialog}
          >
            <Icon name="expand" size="sm" />
            <span>{D.diffExpandDialog}</span>
          </button>
        </div>
        <div className={diffStyles.toolbar}>
          <div className={diffStyles.controlRow}>
            {/* biome-ignore lint/a11y/useSemanticElements: segmented layout control */}
            <div className={diffStyles.segmented} role="group" aria-label={D.diffLayoutLabel}>
              <button
                type="button"
                className={diffStyles.segBtn}
                aria-pressed={layout === 'stream'}
                onClick={() => setLayout('stream')}
              >
                {D.diffLayoutStream}
              </button>
              <button
                type="button"
                className={diffStyles.segBtn}
                aria-pressed={layout === 'focus'}
                onClick={() => setLayout('focus')}
              >
                {D.diffLayoutFocus}
              </button>
            </div>
            {/* biome-ignore lint/a11y/useSemanticElements: segmented diff view mode control */}
            <div className={diffStyles.segmented} role="group" aria-label={D.diffModeLabel}>
              <button
                type="button"
                className={diffStyles.segBtn}
                aria-pressed={mode === 'unified'}
                onClick={() => setMode('unified')}
              >
                {D.diffModeUnified}
              </button>
              <button
                type="button"
                className={diffStyles.segBtn}
                aria-pressed={mode === 'split'}
                onClick={() => setMode('split')}
              >
                {D.diffModeSplit}
              </button>
            </div>
          </div>
          <div className={diffStyles.filterRow}>
            <div className={diffStyles.searchWrap}>
              <span className={diffStyles.searchIcon} aria-hidden="true">
                <Icon name="search" size="sm" />
              </span>
              <input
                type="search"
                className={diffStyles.searchInput}
                aria-label={D.diffFilterPlaceholder}
                placeholder={D.diffFilterPlaceholder}
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
              />
              {filter && (
                <button
                  type="button"
                  className={diffStyles.clearBtn}
                  aria-label={D.diffFilterClear}
                  onClick={() => setFilter('')}
                >
                  <Icon name="x" size="sm" />
                </button>
              )}
            </div>
            {layout === 'stream' && filteredFiles.length > 0 && (
              <button type="button" className={diffStyles.toolBtn} onClick={() => setAllCards(!anyExpanded)}>
                {anyExpanded ? D.diffCollapseAll : D.diffExpandAll}
              </button>
            )}
          </div>
        </div>
      </div>

      <div className={diffStyles.scrollArea}>
        {files.length === 0 ? (
          <div className={diffStyles.emptyState}>{DIFF_COPY.noFiles}</div>
        ) : (
          <>
            <section className={diffStyles.manifest} data-open={manifestOpen}>
              <button
                type="button"
                className={diffStyles.manifestHead}
                aria-expanded={manifestOpen}
                onClick={() => setManifestOpen(!manifestOpen)}
              >
                <span className={diffStyles.manifestChevron} aria-hidden="true">
                  <Icon name="chevRight" size="sm" />
                </span>
                <span className={diffStyles.manifestTitle}>{D.diffManifest}</span>
              </button>
              {manifestOpen && (
                <ul className={diffStyles.manifestList}>
                  {filteredFiles.length === 0 ? (
                    <li className={diffStyles.hintText} style={{ padding: '8px' }}>
                      {D.diffNoMatch}
                    </li>
                  ) : (
                    filteredFiles.map((file) => {
                      const badge = TASK_DIFF_BADGE[file.status];
                      const { dir, name } = splitFilePath(file.path);
                      const isActive = layout === 'focus' ? file === selected : selectedPath === file.path;
                      return (
                        <li key={file.path}>
                          <button
                            type="button"
                            className={diffStyles.manifestRow}
                            aria-pressed={isActive}
                            title={`${DIFF_COPY.status[file.status]} · ${file.path}`}
                            onClick={() => handleSelectFile(file.path)}
                          >
                            <span className={diffStyles.statusBadge} data-tone={badge.tone}>
                              {badge.label}
                            </span>
                            <span className={diffStyles.pathWrap}>
                              <span className={diffStyles.fileName}>{name}</span>
                              {dir && <span className={diffStyles.dirName}>{dir}</span>}
                            </span>
                            {file.additions === null ? (
                              <span className="hint">{DIFF_COPY.binaryStat}</span>
                            ) : (
                              <span className={diffStyles.rowStats}>
                                <span className={diffStyles.statAdd}>+{file.additions}</span>
                                <span className={diffStyles.statDel}>−{file.deletions}</span>
                              </span>
                            )}
                          </button>
                        </li>
                      );
                    })
                  )}
                </ul>
              )}
            </section>

            {visibleFiles.length === 0 ? (
              <div className={diffStyles.emptyState}>{D.diffNoMatch}</div>
            ) : (
              <div className={diffStyles.cards}>
                {visibleFiles.map((file, index) => {
                  const badge = TASK_DIFF_BADGE[file.status];
                  const open = layout === 'focus' ? true : isCardOpen(file.path, index);
                  return (
                    <article
                      key={file.path}
                      className={diffStyles.card}
                      data-open={open}
                      data-flash={flashPath === file.path ? 'true' : undefined}
                      ref={(el) => {
                        if (el) cardRefs.current.set(file.path, el);
                        else cardRefs.current.delete(file.path);
                      }}
                    >
                      <header className={diffStyles.cardHead}>
                        {layout === 'stream' && (
                          <button
                            type="button"
                            className={diffStyles.cardToggle}
                            aria-expanded={open}
                            aria-label={open ? D.diffCollapseAll : D.diffExpandAll}
                            onClick={() => toggleCard(file.path, !open)}
                          >
                            <Icon name="chevRight" size="sm" />
                          </button>
                        )}
                        <span className={diffStyles.statusBadge} data-tone={badge.tone}>
                          {badge.label}
                        </span>
                        <span className={diffStyles.cardPath}>{file.path}</span>
                        {file.additions === null ? (
                          <span className="hint">{DIFF_COPY.binaryStat}</span>
                        ) : (
                          <span className={diffStyles.rowStats}>
                            <span className={diffStyles.statAdd}>+{file.additions}</span>
                            <span className={diffStyles.statDel}>−{file.deletions}</span>
                          </span>
                        )}
                      </header>
                      {open ? (
                        <div className={diffStyles.cardBody}>
                          <FileDiff mode={mode} path={file.path} query={fileQuery} />
                        </div>
                      ) : (
                        <div className={diffStyles.foldedHint}>{D.diffFoldedHint}</div>
                      )}
                    </article>
                  );
                })}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}

function Details({ conversationId, tab, task }: Props & { task: TaskDetailDTO }) {
  const navigate = useNavigate();
  const { node } = tab;
  const [diffDialog, showDiffDialog] = useState(false);
  const [activeTab, setActiveTab] = useState<'overview' | 'diff'>('overview');
  const open = (id: string, section: NodeTab = NodeTab.Process) =>
    openWorkspaceTab(conversationId, { ...tab, node: { id, tab: section } });
  useLayoutEffect(() => {
    if (node) rememberOpenStep(task.id, node.id, node.tab);
  }, [node, task.id]);
  const pending = task.openInbox
    .filter((i) => i.kind !== InboxKind.Failure && i.kind !== InboxKind.Plan)
    .sort((a, b) => Number(b.id === tab.inboxId) - Number(a.id === tab.inboxId));
  const focus = useRef<HTMLDivElement>(null);
  const target = pending.find((item) => item.id === tab.inboxId);
  useLayoutEffect(() => {
    if (!target || activeTab !== 'overview') return;
    focus.current?.scrollIntoView({ block: 'nearest' });
    focus.current?.focus({ preventScroll: true });
  }, [target, activeTab]);
  const standard = !task.artifact && !task.frontend && !task.codeReview && !task.functionalTest;
  const working =
    task.git.worktreeStatus === WorktreeStatus.Ready && task.workflow.deliverable === WorkflowDeliverable.CodeChanges;
  const taskDiff = useQuery({ ...taskDiffQuery(task.id), enabled: working });
  const diffCount = taskDiff.data?.files.length;
  const showTabs = working && ((diffCount ?? 0) > 0 || activeTab === 'diff');
  const doing = task.progress ?? task.currentStep;
  const active = ACTIVE_TASK_STATUSES.includes(task.status);
  const baseRef = task.git.baseCommit ?? task.git.baseBranch;
  const shortRef = task.git.baseCommit ? task.git.baseCommit.slice(0, 7) : task.git.baseBranch;
  return (
    <div className={styles.stack}>
      {showTabs && (
        <div className={styles.viewTabs} role="tablist" aria-label={task.title}>
          <button
            type="button"
            role="tab"
            className={styles.viewTabBtn}
            aria-selected={activeTab === 'overview'}
            onClick={() => setActiveTab('overview')}
          >
            {D.diffTaskOverview}
          </button>
          <button
            type="button"
            role="tab"
            className={styles.viewTabBtn}
            aria-selected={activeTab === 'diff'}
            onClick={() => setActiveTab('diff')}
          >
            {D.diffTaskTab(diffCount)}
          </button>
        </div>
      )}
      {activeTab === 'diff' && working ? (
        <TaskInlineDiff
          taskId={task.id}
          files={taskDiff.data?.files ?? []}
          isPending={taskDiff.isPending}
          error={taskDiff.error}
          onRetry={() => void taskDiff.refetch()}
          onExpandDialog={() => showDiffDialog(true)}
        />
      ) : (
        <>
          <section className={styles.hero} aria-label={task.title}>
            <div className={styles.heroHead}>
              <h2 className={styles.title}>{task.title}</h2>
              <TaskBadge
                group={task.displayGroup}
                archived={task.archivedAt !== null}
                label={task.status === TaskStatus.Draft ? C.draft : undefined}
              />
            </div>
            <div className={styles.meta}>
              <code className={styles.key}>{task.key}</code>
              <span className={styles.sep} aria-hidden="true">
                ·
              </span>
              <span>{task.project.name}</span>
              <span className={styles.sep} aria-hidden="true">
                ·
              </span>
              <span>{task.workflow.name}</span>
              <span className={styles.sep} aria-hidden="true">
                ·
              </span>
              <code className={styles.ref} title={baseRef}>
                {shortRef}
              </code>
            </div>
            {doing && (
              <div className={styles.progressNote} data-active={active}>
                <span className={styles.progressDot} aria-hidden="true" />
                <span className={styles.progressText}>{doing}</span>
              </div>
            )}
            <div className={styles.actions}>
              <Link
                className="btn sm"
                to={ROUTES.task}
                params={{ taskId: task.id }}
                search={taskSteps.get(task.id) ?? {}}
                onClick={(event) => {
                  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
                  event.preventDefault();
                  followAssistant(() =>
                    navigate({ to: ROUTES.task, params: { taskId: task.id }, search: taskSteps.get(task.id) ?? {} }),
                  );
                }}
              >
                {C.fullTask}
              </Link>
              {working && (
                <Button icon="layers" size="sm" onClick={() => setActiveTab('diff')}>
                  {C.viewChanges}
                </Button>
              )}
              <CollaborationOrigin kind="task" id={task.id} conversationId={conversationId} />
              <TaskRunActions task={task} />
            </div>
          </section>
          {pending.map((item) => (
            <div className={styles.focusItem} key={item.id} tabIndex={-1} ref={item === target ? focus : null}>
              <InboxCard item={item} showTask={false} />
            </div>
          ))}
          {task.status === TaskStatus.PlanReview && <PlanReview task={task} compact />}
          {task.status === TaskStatus.Failed && <FailurePanel task={task} onOpenStep={open} />}
          {task.nodes.length > 0 && <StepsTimeline nodes={task.nodes} onOpen={open} />}
          <AttemptLinks id={conversationId} taskId={task.id} title={task.title} />
          {task.result &&
            (standard ? (
              <TaskResult task={task} embedded />
            ) : (
              <section className={styles.resultCard} aria-label={C.result}>
                <div className={styles.cardHead}>
                  <h3 className={styles.cardTitle}>{C.result}</h3>
                </div>
                <div className={styles.resultBody}>
                  <Markdown source={task.result.summary} />
                </div>
              </section>
            ))}
          <div className={styles.detailsGroup}>
            <ResultDetails label={C.requirement}>
              <Markdown source={task.requirement} />
              {task.skills && <UsedSkills label={SKILLS_COPY.available} skills={task.skills} />}
              {task.attachments.length > 0 && <SentAttachments attachments={task.attachments} />}
            </ResultDetails>
            <ResultDetails label={M.taskDetails}>
              <span className="hint">
                {C.reference} · <code>{baseRef}</code>
              </span>
              {working && (
                <Button icon="layers" size="sm" onClick={() => setActiveTab('diff')}>
                  {C.viewChanges}
                </Button>
              )}
            </ResultDetails>
          </div>
        </>
      )}
      {node && (
        <NodeDrawer
          taskId={task.id}
          nodeId={node.id}
          tab={node.tab}
          onClose={() => openWorkspaceTab(conversationId, { ...tab, node: undefined })}
        />
      )}
      {working && diffDialog && (
        <DiffDialog
          open
          onOpenChange={showDiffDialog}
          title={C.viewChanges}
          query={taskDiffQuery(task.id)}
          fileQuery={taskDiffFileQuery(task.id)}
          path={undefined}
        />
      )}
    </div>
  );
}
