import {
  type AssistantConversationDTO,
  BROWSER_TEST_WORKFLOW_KEY,
  readWebsiteRequestSchema,
  TaskStatus,
} from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { useDeferredValue, useState } from 'react';
import { ErrorState } from '../../components/error-state.tsx';
import { Icon } from '../../components/icon.tsx';
import { ASSISTANT_BROWSER_COPY } from '../../copy/assistant.ts';
import { COMMON_COPY } from '../../copy/common.ts';
import { TABS_COPY as C } from '../../copy/workspace-tabs.ts';
import { openBrowserUrl } from '../browser/browser.page.tsx';
import { projectsQuery } from '../projects/projects.queries.ts';
import { tasksQuery } from '../tasks/tasks.queries.ts';
import { WorkspaceDialog } from './development-workspaces.tsx';
import {
  type DevelopmentConversation,
  filesQuery,
  inWorkspace,
  openFile,
  openPanel,
  openWorkspaceTab,
  tabKey,
  useWorkbench,
  type WorkspaceTab,
} from './workspace-state.ts';
import s from './workspace-tabs.module.css';
import { tabIcon, tabLabel, tabLabels } from './workspace-tabs.tsx';

function FileResults({ c, q }: { c: DevelopmentConversation; q: string }) {
  const phrase = useDeferredValue(q);
  const match = /:(\d+)(?::(\d+))?$/u.exec(phrase);
  const path = match ? phrase.slice(0, match.index) : phrase;
  const files = useQuery(filesQuery(c, '', path));
  if (files.isPending) return <span role="status">{COMMON_COPY.loading}</span>;
  if (files.isError) return <ErrorState error={files.error} onRetry={() => void files.refetch()} />;
  const results = files.data.items.filter((item) => !item.directory);
  return results.length ? (
    <div>
      {results.map((item) => (
        <button
          className={s.option}
          key={item.path}
          type="button"
          onClick={() =>
            openFile(
              c.id,
              item.path,
              match ? { line: Number(match[1]), column: Number(match[2] ?? 1) } : undefined,
              c.workspace.id,
            )
          }
        >
          <Icon name="file" size="sm" />
          {item.path}
        </button>
      ))}
    </div>
  ) : (
    <span className="hint">{tabLabels.empty}</span>
  );
}
function TaskPreviews({ c }: { c: AssistantConversationDTO }) {
  const tasks = useQuery(tasksQuery());
  const projects = useQuery(projectsQuery);
  const previews =
    tasks.data?.filter(
      (task) =>
        task.status !== TaskStatus.Completed &&
        task.status !== TaskStatus.Cancelled &&
        (c.projectId === null || task.project.id === c.projectId) &&
        (task.workflow.key === BROWSER_TEST_WORKFLOW_KEY ||
          projects.data?.some((project) => project.id === task.project.id && project.preview != null)),
    ) ?? [];
  if (!previews.length) return null;
  return (
    <select
      className="input"
      aria-label={ASSISTANT_BROWSER_COPY.preview}
      value=""
      onChange={(e) => openWorkspaceTab(c.id, { kind: 'preview', id: e.target.value })}
    >
      <option value="">{ASSISTANT_BROWSER_COPY.preview}</option>
      {previews.map((task) => (
        <option key={task.id} value={task.id}>
          {task.key} · {task.title}
        </option>
      ))}
    </select>
  );
}
export function WorkspaceStart({
  c,
  tab,
  names,
}: {
  c: AssistantConversationDTO;
  tab: Extract<WorkspaceTab, { kind: 'start' }>;
  names: ReadonlyMap<string, string>;
}) {
  const [manage, setManage] = useState(false);
  const input = tab.input ?? '';
  const q = input.trim();
  const url = readWebsiteRequestSchema.safeParse({ url: q });
  const all = useWorkbench(c.id).tabs;
  const recent = all.filter((t) => t.kind !== 'start').sort((a, b) => (b.recent ?? 0) - (a.recent ?? 0));
  const panels = [
    'collaboration',
    'browser',
    'files',
    'terminal',
    'tasks',
    'changes',
    'inbox',
    'context',
    'tools',
  ] as const;
  return (
    <div className={s.launch}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (url.success) {
            openBrowserUrl(url.data.url);
            openPanel(c.id, 'browser');
          }
        }}
      >
        <input
          type="search"
          className="input"
          aria-label={C.search}
          placeholder={C.search}
          value={input}
          onChange={(e) => openWorkspaceTab(c.id, { ...tab, input: e.target.value })}
        />
        {url.success && (
          <button type="submit" className="btn">
            {C.go}
          </button>
        )}
      </form>
      {inWorkspace(c) && !url.success && q && <FileResults c={c} q={q} />}
      <div className={s.grid}>
        {panels
          .filter((kind) => {
            if (kind === 'changes') return c.workspace !== undefined || c.projectId !== null;
            if (kind === 'terminal' || kind === 'tools') return c.workspace !== undefined;
            return true;
          })
          .map((kind) => (
            <button type="button" key={kind} onClick={() => openPanel(c.id, kind)}>
              <Icon name={tabIcon[kind]} />
              {tabLabels[kind]}
            </button>
          ))}
      </div>
      <button type="button" className="btn sm" onClick={() => setManage(true)}>
        {c.workspace ? C.manage : C.choose}
      </button>
      {manage && <WorkspaceDialog source={c} initialProjectId={c.projectId} close={() => setManage(false)} />}
      {window.aw && <TaskPreviews c={c} />}
      {!q && recent.length > 0 && (
        <div>
          <strong>{C.recent}</strong>
          {recent.map((item) => (
            <button
              type="button"
              className={s.option}
              aria-label={`${C.recent} · ${tabLabel(item, names)}`}
              key={tabKey(item)}
              onClick={() => openWorkspaceTab(c.id, item)}
            >
              <Icon name={tabIcon[item.kind]} size="sm" />
              {'path' in item ? item.path : tabLabel(item, names)}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
