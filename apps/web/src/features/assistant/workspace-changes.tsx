import {
  type AssistantConversationDTO,
  getAssistantTurnDiffOp,
  StatusTone,
  type WorkspaceChanges,
  type WorkspaceDiffSide,
} from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { callOperation } from '../../api/client.ts';
import { FileDiff } from '../../components/diff/diff-browser.tsx';
import { type DiffMode, DiffView } from '../../components/diff/diff-view.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { Icon } from '../../components/icon.tsx';
import { toast } from '../../components/toast.tsx';
import { DEV_COPY as C } from '../../copy/assistant-workbench.ts';
import { COMMON_COPY } from '../../copy/common.ts';
import { workspaceKindLabel } from '../../copy/development.ts';
import { useTextDraft } from '../../state/use-text-draft.ts';
import { draggableFile } from './conversation-references.tsx';
import { repositoryRoot } from './file-scope.ts';
import s from './workspace-changes.module.css';
import {
  changesQuery,
  currentTab,
  type DevelopmentConversation,
  inWorkspace,
  openFile,
  openWorkspaceTab,
  setDiffAutoOpen,
  updateWorkbench,
  useDiffAutoOpen,
  useTabScroll,
  useWorkbench,
  workspaceDiffQuery,
  workspaceKey,
} from './workspace-state.ts';

type Props = { conversation: AssistantConversationDTO };
type DiffLayout = 'stream' | 'focus';
export type WorkspaceChangeEntry = WorkspaceChanges['files'][number] & {
  additions?: number | null | undefined;
  deletions?: number | null | undefined;
};
export type ChangeRow = WorkspaceChangeEntry & {
  side: WorkspaceDiffSide;
  group: (typeof groups)[number];
};
export type StatusBadgeInfo = {
  label: 'M' | 'A' | 'D' | 'R' | '?' | '!';
  tone: 'modified' | 'added' | 'deleted' | 'renamed' | 'untracked' | 'conflict';
};
export type MeterSlot = 'add' | 'del' | 'empty';

const groups = ['staged', 'unstaged', 'untracked', 'deleted', 'renamed', 'conflict'] as const;
const STREAM_FOLD_THRESHOLD = 20;
const STREAM_INITIAL_OPEN = 8;

export function groupChanges(files: readonly WorkspaceChangeEntry[]) {
  const result: Record<(typeof groups)[number], (WorkspaceChangeEntry & { side: WorkspaceDiffSide })[]> = {
    staged: [],
    unstaged: [],
    untracked: [],
    deleted: [],
    renamed: [],
    conflict: [],
  };
  for (const file of files) {
    const code = file.code;
    if (code.includes('U') || code === 'DD' || code === 'AA') result.conflict.push({ ...file, side: 'conflict' });
    else if (code === '??') result.untracked.push({ ...file, side: 'unstaged' });
    else
      for (const side of ['staged', 'unstaged'] as const) {
        const status = code[side === 'staged' ? 0 : 1];
        if (status !== '.')
          result[status === 'D' ? 'deleted' : status === 'R' ? 'renamed' : side].push({ ...file, side });
      }
  }
  return result;
}

export function fileStatusBadge(code: string): StatusBadgeInfo {
  if (code.includes('U') || code === 'DD' || code === 'AA') return { label: '!', tone: 'conflict' };
  if (code === '??') return { label: '?', tone: 'untracked' };
  if (code.includes('D')) return { label: 'D', tone: 'deleted' };
  if (code.includes('R')) return { label: 'R', tone: 'renamed' };
  if (code.includes('A')) return { label: 'A', tone: 'added' };
  return { label: 'M', tone: 'modified' };
}

export function splitFilePath(path: string): { dir: string; name: string } {
  const normalized = path.replaceAll('\\', '/');
  const slash = normalized.lastIndexOf('/');
  if (slash < 0) return { dir: '', name: normalized };
  return { dir: normalized.slice(0, slash + 1), name: normalized.slice(slash + 1) };
}

export function summarizeDiffStats(
  files: readonly { additions?: number | null | undefined; deletions?: number | null | undefined }[],
) {
  let additions = 0;
  let deletions = 0;
  let hasStats = false;
  for (const file of files) {
    if (typeof file.additions === 'number') {
      additions += file.additions;
      hasStats = true;
    }
    if (typeof file.deletions === 'number') {
      deletions += file.deletions;
      hasStats = true;
    }
  }
  return { fileCount: files.length, additions, deletions, hasStats };
}

export function computeDiffMeter(additions: number, deletions: number, slots = 5): MeterSlot[] {
  const safeSlots = Math.max(0, slots);
  const add = Math.max(0, additions);
  const del = Math.max(0, deletions);
  const total = add + del;
  if (safeSlots === 0 || total === 0) return Array.from({ length: safeSlots }, () => 'empty');
  let addCount = Math.round((add / total) * safeSlots);
  let delCount = Math.round((del / total) * safeSlots);
  if (add > 0 && addCount === 0 && safeSlots >= 1) addCount = 1;
  if (del > 0 && delCount === 0 && safeSlots >= 2) delCount = 1;
  while (addCount + delCount > safeSlots) {
    if (addCount >= delCount && addCount > 0) addCount -= 1;
    else if (delCount > 0) delCount -= 1;
  }
  const emptyCount = safeSlots - addCount - delCount;
  return [
    ...Array.from({ length: addCount }, () => 'add' as const),
    ...Array.from({ length: delCount }, () => 'del' as const),
    ...Array.from({ length: emptyCount }, () => 'empty' as const),
  ];
}

export function filterChangeRows<T extends { path: string; oldPath?: string | undefined }>(
  rows: readonly T[],
  query: string,
): T[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...rows];
  return rows.filter((row) => row.path.toLowerCase().includes(q) || row.oldPath?.toLowerCase().includes(q) === true);
}

export function DiffMeter({ additions, deletions }: { additions: number; deletions: number }) {
  const slots = computeDiffMeter(additions, deletions, 5);
  return (
    <span className={s.meter} role="img" aria-label={C.diffMeterLabel(additions, deletions)}>
      {slots.map((kind, i) => (
        // 固定 5 格比例条，位置即槽位身份
        // biome-ignore lint/suspicious/noArrayIndexKey: fixed meter slot positions
        <span key={i} className={s.meterSlot} data-kind={kind} />
      ))}
    </span>
  );
}

function rowKey(row: { side: WorkspaceDiffSide; path: string }) {
  return `${row.side}:${row.path}`;
}

function RowStats({
  additions,
  deletions,
}: {
  additions?: number | null | undefined;
  deletions?: number | null | undefined;
}) {
  if (typeof additions !== 'number' && typeof deletions !== 'number') return null;
  return (
    <span className={s.rowStats}>
      {typeof additions === 'number' && <span className={s.statAdd}>+{additions}</span>}
      {typeof deletions === 'number' && <span className={s.statDel}>−{deletions}</span>}
    </span>
  );
}

function useFlashKey() {
  const [flashKey, setFlashKey] = useState<string | null>(null);
  const timerRef = useRef<number | undefined>(undefined);
  useEffect(
    () => () => {
      if (timerRef.current !== undefined) window.clearTimeout(timerRef.current);
    },
    [],
  );
  const trigger = (key: string) => {
    setFlashKey(key);
    if (timerRef.current !== undefined) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => setFlashKey((cur) => (cur === key ? null : cur)), 1200);
  };
  return { flashKey, trigger };
}

function useCiteToDraft(conversationId: string) {
  const [draft, setDraft] = useTextDraft(`assistant:${conversationId}`);
  return (path: string) => {
    const token = `@${path}`;
    const next =
      draft.trim().length === 0
        ? `${token} `
        : draft.endsWith(' ') || draft.endsWith('\n')
          ? `${draft}${token} `
          : `${draft} ${token} `;
    setDraft(next);
    toast(C.diffCitedToast(path), StatusTone.Ok);
  };
}

function AllChanges({
  conversation: c,
  layout,
  mode,
  filter,
  manifestOpen,
  setManifestOpen,
  foldState,
  onToggleCard,
  onToggleAutoOpen,
  autoOpen,
  scopeButtons,
  toolbarControls,
}: Props & {
  layout: DiffLayout;
  mode: DiffMode;
  filter: string;
  manifestOpen: boolean;
  setManifestOpen: (next: boolean) => void;
  foldState: ReadonlyMap<string, boolean>;
  onToggleCard: (key: string, nextOpen: boolean) => void;
  onToggleAutoOpen: () => void;
  autoOpen: boolean;
  scopeButtons: React.ReactNode;
  toolbarControls: React.ReactNode;
}) {
  const data = useQuery(changesQuery(c));
  const tab = currentTab(useWorkbench(c.id));
  const scroll = useTabScroll(c.id);
  const pick = tab?.kind === 'diff' ? tab : undefined;
  const citePath = useCiteToDraft(c.id);
  const cardRefs = useRef<Map<string, HTMLElement>>(new Map());
  const { flashKey, trigger } = useFlashKey();
  const hasWorkspace = inWorkspace(c);

  const sorted = useMemo(() => (data.data ? groupChanges(data.data.files) : undefined), [data.data]);
  const allRows: ChangeRow[] = useMemo(
    () => (sorted ? groups.flatMap((group) => sorted[group].map((entry) => ({ ...entry, group }))) : []),
    [sorted],
  );
  const filteredRows = useMemo(() => filterChangeRows(allRows, filter), [allRows, filter]);
  const summaryStats = useMemo(() => summarizeDiffStats(data.data?.files ?? []), [data.data?.files]);

  if (data.isError) return <ErrorState error={data.error} onRetry={() => void data.refetch()} />;
  if (data.isPending) {
    return (
      <div className={s.pane}>
        <div className={s.header}>{toolbarControls}</div>
        <div className={s.scrollArea}>
          <p className="hint">{COMMON_COPY.loading}</p>
        </div>
      </div>
    );
  }

  const branchLabel = data.data.branch ?? data.data.commit?.slice(0, 12) ?? C.detached;
  const selected =
    filteredRows.find((r) => r.path === pick?.path && r.side === pick.side) ??
    filteredRows.find((r) => r.path === pick?.path) ??
    filteredRows[0];

  const isCardOpen = (key: string, index: number) => {
    const explicit = foldState.get(key);
    if (explicit !== undefined) return explicit;
    if (filteredRows.length > STREAM_FOLD_THRESHOLD && index >= STREAM_INITIAL_OPEN) return false;
    return true;
  };

  const root = repositoryRoot(c.projectId, c.workspace?.id);
  const openDiffTab = (row: ChangeRow) => {
    if (!root) return;
    openWorkspaceTab(c.id, { kind: 'diff', ...root, path: row.path, side: row.side, turn: false });
  };

  const handleSelectManifestRow = (row: ChangeRow) => {
    openDiffTab(row);
    if (layout === 'stream') {
      const key = rowKey(row);
      onToggleCard(key, true);
      window.requestAnimationFrame(() => {
        const el = cardRefs.current.get(key);
        if (el) el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        trigger(key);
      });
    }
  };

  const openFileForRow = (row: ChangeRow) => {
    if (c.workspace) openFile(c.id, row.path, undefined, c.workspace.id);
    else if (c.projectId !== null) openWorkspaceTab(c.id, { kind: 'file', path: row.path, projectId: c.projectId });
  };

  const visibleCards = layout === 'focus' ? (selected ? [selected] : []) : filteredRows;

  return (
    <div className={s.pane}>
      <div className={s.header}>
        <div className={s.summaryTop}>
          <span className={s.branchPill} title={c.workspace?.directory ?? branchLabel}>
            <Icon name="branch" size="sm" />
            <span>{branchLabel}</span>
          </span>
          <span className={s.sourceBadge} data-kind={hasWorkspace ? 'workspace' : 'project'}>
            {hasWorkspace ? workspaceKindLabel(c.workspace.kind) : C.diffSourceProject}
          </span>
          {hasWorkspace && (
            <button
              type="button"
              className={s.autoOpenBtn}
              aria-pressed={autoOpen}
              title={C.diffAutoOpenTitle}
              onClick={onToggleAutoOpen}
            >
              <span className={s.autoOpenDot} aria-hidden="true" />
              <span>{autoOpen ? C.diffAutoOpen : C.diffManualOpen}</span>
            </button>
          )}
        </div>
        <div className={s.statsRow}>
          <span className={s.statFiles}>{C.diffFilesCount(summaryStats.fileCount)}</span>
          {summaryStats.hasStats && (
            <>
              <span className={s.statAdd}>+{summaryStats.additions}</span>
              <span className={s.statDel}>−{summaryStats.deletions}</span>
              <DiffMeter additions={summaryStats.additions} deletions={summaryStats.deletions} />
            </>
          )}
        </div>
        {scopeButtons}
        {toolbarControls}
        <p className={s.hintText}>{C.changeHint}</p>
      </div>

      <div className={s.scrollArea} ref={scroll}>
        {allRows.length === 0 ? (
          <div className={s.emptyState}>{C.clean}</div>
        ) : (
          <>
            {pick && !allRows.some((r) => r.path === pick.path) && (
              <p className={s.hintText}>{C.cleanFile(pick.path)}</p>
            )}
            <section className={s.manifest} data-open={manifestOpen}>
              <button
                type="button"
                className={s.manifestHead}
                aria-expanded={manifestOpen}
                onClick={() => setManifestOpen(!manifestOpen)}
              >
                <span className={s.manifestChevron} aria-hidden="true">
                  <Icon name="chevRight" size="sm" />
                </span>
                <span className={s.manifestTitle}>{C.diffManifest}</span>
                <span className={s.manifestChips}>
                  {groups.map(
                    (group) =>
                      sorted &&
                      sorted[group].length > 0 && (
                        <span key={group} className={s.groupChip} data-group={group}>
                          {C[group]} {sorted[group].length}
                        </span>
                      ),
                  )}
                </span>
              </button>
              {manifestOpen && (
                <ul className={s.manifestList}>
                  {filteredRows.length === 0 ? (
                    <li className={s.hintText} style={{ padding: '8px' }}>
                      {C.diffNoMatch}
                    </li>
                  ) : (
                    filteredRows.map((row) => {
                      const badge = fileStatusBadge(row.code);
                      const { dir, name } = splitFilePath(row.path);
                      const active =
                        layout === 'focus' ? row === selected : pick?.path === row.path && pick.side === row.side;
                      return (
                        <li key={rowKey(row)}>
                          <button
                            type="button"
                            className={s.manifestRow}
                            aria-pressed={active}
                            title={row.path}
                            {...(root &&
                              (row.side === 'conflict' || !row.code.includes('D')) &&
                              draggableFile(c.id, root, row.path))}
                            onClick={() => handleSelectManifestRow(row)}
                          >
                            <span className={s.statusBadge} data-tone={badge.tone}>
                              {badge.label}
                            </span>
                            <span className={s.pathWrap}>
                              <span className={s.fileName}>{name}</span>
                              {dir && <span className={s.dirName}>{dir}</span>}
                              {row.oldPath && row.side === 'staged' && (
                                <span className={s.dirName}>← {row.oldPath}</span>
                              )}
                              {row.original && <span className={s.origTag}>{C.original}</span>}
                            </span>
                            {(row.group === 'deleted' || row.group === 'renamed' || row.side === 'staged') && (
                              <span className={s.sideTag}>{C[row.side]}</span>
                            )}
                            <RowStats additions={row.additions} deletions={row.deletions} />
                          </button>
                        </li>
                      );
                    })
                  )}
                </ul>
              )}
            </section>

            {visibleCards.length === 0 ? (
              <div className={s.emptyState}>{C.diffNoMatch}</div>
            ) : (
              <div className={s.cards}>
                {visibleCards.map((row, index) => {
                  const key = rowKey(row);
                  const badge = fileStatusBadge(row.code);
                  const open = layout === 'focus' ? true : isCardOpen(key, index);
                  const canShowFile = row.side === 'conflict' || !row.code.includes('D');
                  return (
                    <article
                      key={key}
                      className={s.card}
                      data-open={open}
                      data-flash={flashKey === key ? 'true' : undefined}
                      ref={(el) => {
                        if (el) cardRefs.current.set(key, el);
                        else cardRefs.current.delete(key);
                      }}
                    >
                      <header className={s.cardHead}>
                        {layout === 'stream' && (
                          <button
                            type="button"
                            className={s.cardToggle}
                            aria-expanded={open}
                            aria-label={open ? C.diffCollapseAll : C.diffExpandAll}
                            onClick={() => onToggleCard(key, !open)}
                          >
                            <Icon name="chevRight" size="sm" />
                          </button>
                        )}
                        <span className={s.statusBadge} data-tone={badge.tone}>
                          {badge.label}
                        </span>
                        <span className={s.cardPath}>
                          <span>
                            {row.oldPath && row.side === 'staged' ? `${row.oldPath} → ` : ''}
                            {row.path}
                          </span>
                          {(row.side === 'staged' || row.side === 'conflict') && (
                            <span className={s.sideTag}>{C[row.side]}</span>
                          )}
                          {row.original && <span className={s.origTag}>{C.original}</span>}
                        </span>
                        <RowStats additions={row.additions} deletions={row.deletions} />
                        <div className={s.cardActions}>
                          {canShowFile && (
                            <button type="button" className={s.cardActionBtn} onClick={() => openFileForRow(row)}>
                              {C.showFile}
                            </button>
                          )}
                          {hasWorkspace && (
                            <button type="button" className={s.cardActionBtn} onClick={() => citePath(row.path)}>
                              {C.diffCitePath}
                            </button>
                          )}
                        </div>
                      </header>
                      {open ? (
                        <div className={s.cardBody}>
                          {row.side === 'conflict' && <p className={s.conflictNote}>{C.ours}</p>}
                          <FileDiff
                            mode={mode}
                            path={row.path}
                            query={(path) => workspaceDiffQuery(c, path, row.side)}
                          />
                        </div>
                      ) : (
                        <div className={s.foldedHint}>{C.diffFoldedHint}</div>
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

export function useTurnChanges(c: DevelopmentConversation) {
  return useQuery({
    queryKey: [...workspaceKey(c), 'turn', c.usage.latest?.id],
    queryFn: () => callOperation(getAssistantTurnDiffOp, { id: c.id }),
  });
}

function TurnChanges({
  conversation: c,
  layout,
  mode,
  filter,
  manifestOpen,
  setManifestOpen,
  foldState,
  onToggleCard,
  scopeButtons,
  toolbarControls,
}: {
  conversation: DevelopmentConversation;
  layout: DiffLayout;
  mode: DiffMode;
  filter: string;
  manifestOpen: boolean;
  setManifestOpen: (next: boolean) => void;
  foldState: ReadonlyMap<string, boolean>;
  onToggleCard: (key: string, nextOpen: boolean) => void;
  scopeButtons: React.ReactNode;
  toolbarControls: React.ReactNode;
}) {
  const turn = useTurnChanges(c);
  const tab = currentTab(useWorkbench(c.id));
  const scroll = useTabScroll(c.id);
  const pick = tab?.kind === 'diff' ? tab : undefined;
  const citePath = useCiteToDraft(c.id);
  const cardRefs = useRef<Map<string, HTMLElement>>(new Map());
  const { flashKey, trigger } = useFlashKey();

  if (turn.isError) return <ErrorState error={turn.error} onRetry={() => void turn.refetch()} />;
  if (turn.isPending) {
    return (
      <div className={s.pane}>
        <div className={s.header}>
          {scopeButtons}
          {toolbarControls}
        </div>
        <div className={s.scrollArea}>
          <p className="hint">{COMMON_COPY.loading}</p>
        </div>
      </div>
    );
  }
  const { files, turnId } = turn.data;
  const filteredFiles = filterChangeRows(files, filter);
  const selected = filteredFiles.find((f) => f.path === pick?.path) ?? filteredFiles[0];
  const visibleFiles = layout === 'focus' ? (selected ? [selected] : []) : filteredFiles;

  const isCardOpen = (path: string, index: number) => {
    const explicit = foldState.get(`turn:${path}`);
    if (explicit !== undefined) return explicit;
    if (filteredFiles.length > STREAM_FOLD_THRESHOLD && index >= STREAM_INITIAL_OPEN) return false;
    return true;
  };

  return (
    <div className={s.pane}>
      <div className={s.header}>
        <div className={s.summaryTop}>
          {turnId !== null && <span className={s.branchPill}>{C.turnId(turnId)}</span>}
          <span className={s.sourceBadge} data-kind="workspace">
            {workspaceKindLabel(c.workspace.kind)}
          </span>
        </div>
        <div className={s.statsRow}>
          <span className={s.statFiles}>{C.diffFilesCount(files.length)}</span>
        </div>
        {scopeButtons}
        {toolbarControls}
        <p className={s.hintText}>{C.changeHint}</p>
      </div>
      <div className={s.scrollArea} ref={scroll}>
        {files.length === 0 ? (
          <div className={s.emptyState}>{C.emptyTurn}</div>
        ) : (
          <>
            <section className={s.manifest} data-open={manifestOpen}>
              <button
                type="button"
                className={s.manifestHead}
                aria-expanded={manifestOpen}
                onClick={() => setManifestOpen(!manifestOpen)}
              >
                <span className={s.manifestChevron} aria-hidden="true">
                  <Icon name="chevRight" size="sm" />
                </span>
                <span className={s.manifestTitle}>{C.diffManifest}</span>
              </button>
              {manifestOpen && (
                <ul className={s.manifestList}>
                  {filteredFiles.map((file) => {
                    const { dir, name } = splitFilePath(file.path);
                    return (
                      <li key={file.path}>
                        <button
                          type="button"
                          className={s.manifestRow}
                          aria-pressed={file === selected}
                          {...draggableFile(c.id, { workspaceId: c.workspace.id }, file.path)}
                          onClick={() => {
                            openWorkspaceTab(c.id, {
                              kind: 'diff',
                              workspaceId: c.workspace.id,
                              path: file.path,
                              side: 'unstaged',
                              turn: true,
                            });
                            if (layout === 'stream') {
                              const key = `turn:${file.path}`;
                              onToggleCard(key, true);
                              window.requestAnimationFrame(() => {
                                cardRefs.current.get(key)?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
                                trigger(key);
                              });
                            }
                          }}
                        >
                          <span className={s.statusBadge} data-tone="modified">
                            M
                          </span>
                          <span className={s.pathWrap}>
                            <span className={s.fileName}>{name}</span>
                            {dir && <span className={s.dirName}>{dir}</span>}
                          </span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>
            <div className={s.cards}>
              {visibleFiles.map((file, index) => {
                const key = `turn:${file.path}`;
                const open = layout === 'focus' ? true : isCardOpen(file.path, index);
                return (
                  <article
                    key={file.path}
                    className={s.card}
                    data-open={open}
                    data-flash={flashKey === key ? 'true' : undefined}
                    ref={(el) => {
                      if (el) cardRefs.current.set(key, el);
                      else cardRefs.current.delete(key);
                    }}
                  >
                    <header className={s.cardHead}>
                      {layout === 'stream' && (
                        <button
                          type="button"
                          className={s.cardToggle}
                          aria-expanded={open}
                          aria-label={open ? C.diffCollapseAll : C.diffExpandAll}
                          onClick={() => onToggleCard(key, !open)}
                        >
                          <Icon name="chevRight" size="sm" />
                        </button>
                      )}
                      <span className={s.statusBadge} data-tone="modified">
                        M
                      </span>
                      <span className={s.cardPath}>{file.path}</span>
                      <div className={s.cardActions}>
                        <button
                          type="button"
                          className={s.cardActionBtn}
                          onClick={() => openFile(c.id, file.path, undefined, c.workspace.id)}
                        >
                          {C.showFile}
                        </button>
                        <button type="button" className={s.cardActionBtn} onClick={() => citePath(file.path)}>
                          {C.diffCitePath}
                        </button>
                      </div>
                    </header>
                    {open ? (
                      <div className={s.cardBody}>
                        <DiffView mode={mode} file={file} />
                      </div>
                    ) : (
                      <div className={s.foldedHint}>{C.diffFoldedHint}</div>
                    )}
                  </article>
                );
              })}
            </div>
          </>
        )}
      </div>
    </div>
  );
}

export function WorkspaceChangesPane({ conversation: c }: Props) {
  const view = useWorkbench(c.id);
  const tab = currentTab(view);
  const hasWorkspace = inWorkspace(c);
  const turn = hasWorkspace && (tab?.kind === 'diff' ? Boolean(tab.turn) : Boolean(view.turn));
  const autoOpen = useDiffAutoOpen();
  const [layout, setLayout] = useState<DiffLayout>('stream');
  const [mode, setMode] = useState<DiffMode>('unified');
  const [filter, setFilter] = useState('');
  const [manifestOpen, setManifestOpen] = useState(true);
  const [foldState, setFoldState] = useState<Map<string, boolean>>(() => new Map());

  const selectScope = (nextTurn: boolean) => {
    setFoldState(new Map());
    if (tab?.kind === 'diff') openWorkspaceTab(c.id, { ...tab, turn: nextTurn });
    else updateWorkbench(c.id, { turn: nextTurn });
  };

  const toggleCard = (key: string, nextOpen: boolean) => {
    setFoldState((prev) => {
      const next = new Map(prev);
      next.set(key, nextOpen);
      return next;
    });
  };

  const changesForAll = useQuery({ ...changesQuery(c), enabled: !turn });
  const turnForAll = useQuery({
    queryKey: hasWorkspace ? [...workspaceKey(c), 'turn', c.usage.latest?.id] : ['workspace', c.id, 'no-turn'],
    queryFn: () => callOperation(getAssistantTurnDiffOp, { id: c.id }),
    enabled: hasWorkspace && turn,
  });

  const allCardKeys = useMemo(() => {
    if (turn) return (turnForAll.data?.files ?? []).map((f) => `turn:${f.path}`);
    if (!changesForAll.data) return [];
    const sorted = groupChanges(changesForAll.data.files);
    return groups.flatMap((g) => sorted[g].map((entry) => rowKey(entry)));
  }, [turn, turnForAll.data?.files, changesForAll.data]);

  const anyExpanded = allCardKeys.some((key, index) => {
    const explicit = foldState.get(key);
    if (explicit !== undefined) return explicit;
    if (allCardKeys.length > STREAM_FOLD_THRESHOLD && index >= STREAM_INITIAL_OPEN) return false;
    return true;
  });

  const setAllCards = (open: boolean) => {
    const next = new Map<string, boolean>();
    for (const key of allCardKeys) next.set(key, open);
    setFoldState(next);
  };

  const scopeButtons = hasWorkspace ? (
    // biome-ignore lint/a11y/useSemanticElements: segmented scope control
    <div className={s.segmented} role="group" aria-label={C.diffScopeLabel}>
      <button type="button" className={s.segBtn} aria-pressed={!turn} onClick={() => selectScope(false)}>
        {C.workspace}
      </button>
      <button type="button" className={s.segBtn} aria-pressed={turn} onClick={() => selectScope(true)}>
        {C.turn}
      </button>
    </div>
  ) : null;

  const toolbarControls = (
    <div className={s.toolbar}>
      <div className={s.controlRow}>
        {/* biome-ignore lint/a11y/useSemanticElements: segmented layout control */}
        <div className={s.segmented} role="group" aria-label={C.diffLayoutLabel}>
          <button
            type="button"
            className={s.segBtn}
            aria-pressed={layout === 'stream'}
            onClick={() => setLayout('stream')}
          >
            {C.diffLayoutStream}
          </button>
          <button
            type="button"
            className={s.segBtn}
            aria-pressed={layout === 'focus'}
            onClick={() => setLayout('focus')}
          >
            {C.diffLayoutFocus}
          </button>
        </div>
        {/* biome-ignore lint/a11y/useSemanticElements: segmented diff view mode control */}
        <div className={s.segmented} role="group" aria-label={C.diffModeLabel}>
          <button
            type="button"
            className={s.segBtn}
            aria-pressed={mode === 'unified'}
            onClick={() => setMode('unified')}
          >
            {C.diffModeUnified}
          </button>
          <button type="button" className={s.segBtn} aria-pressed={mode === 'split'} onClick={() => setMode('split')}>
            {C.diffModeSplit}
          </button>
        </div>
      </div>
      <div className={s.filterRow}>
        <div className={s.searchWrap}>
          <span className={s.searchIcon} aria-hidden="true">
            <Icon name="search" size="sm" />
          </span>
          <input
            type="search"
            className={s.searchInput}
            aria-label={C.diffFilterPlaceholder}
            placeholder={C.diffFilterPlaceholder}
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          />
          {filter && (
            <button type="button" className={s.clearBtn} aria-label={C.diffFilterClear} onClick={() => setFilter('')}>
              <Icon name="x" size="sm" />
            </button>
          )}
        </div>
        {layout === 'stream' && allCardKeys.length > 0 && (
          <button type="button" className={s.toolBtn} onClick={() => setAllCards(!anyExpanded)}>
            {anyExpanded ? C.diffCollapseAll : C.diffExpandAll}
          </button>
        )}
      </div>
    </div>
  );

  if (turn && hasWorkspace) {
    return (
      <TurnChanges
        conversation={c}
        layout={layout}
        mode={mode}
        filter={filter}
        manifestOpen={manifestOpen}
        setManifestOpen={setManifestOpen}
        foldState={foldState}
        onToggleCard={toggleCard}
        scopeButtons={scopeButtons}
        toolbarControls={toolbarControls}
      />
    );
  }
  return (
    <AllChanges
      conversation={c}
      layout={layout}
      mode={mode}
      filter={filter}
      manifestOpen={manifestOpen}
      setManifestOpen={setManifestOpen}
      foldState={foldState}
      onToggleCard={toggleCard}
      onToggleAutoOpen={() => setDiffAutoOpen(!autoOpen)}
      autoOpen={autoOpen}
      scopeButtons={scopeButtons}
      toolbarControls={toolbarControls}
    />
  );
}
