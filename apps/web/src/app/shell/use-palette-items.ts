import {
  API_PREFIX,
  listOperationsResponseSchema,
  OperationExposure,
  type ThemePreference,
  themePreferenceSchema,
} from '@aw/shared';
import { queryOptions, useQuery } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { getJson } from '../../api/client.ts';
import { queryKeys } from '../../api/query-keys.ts';
import type { PaletteItem } from '../../components/command-palette.tsx';
import type { IconName } from '../../components/icon.tsx';
import { DESIGNS_COPY } from '../../copy/designs.ts';
import { OPERATION_TITLE } from '../../copy/operations.ts';
import { PALETTE_COPY } from '../../copy/palette.ts';
import { TASK_DISPLAY_LABEL } from '../../copy/tasks.ts';
import { THEME_LABEL } from '../../copy/themes.ts';
import { useRecheckEnvironment } from '../../features/onboarding/environment.queries.ts';
import { projectsQuery } from '../../features/projects/projects.queries.ts';
import { useRestartRuntime } from '../../features/runtime/runtime.queries.ts';
import { useSettings, useUpdateSettings } from '../../features/settings/settings.queries.ts';
import { tasksQuery } from '../../features/tasks/tasks.queries.ts';
import { NAV_ITEMS } from '../navigation.ts';
import { MOD_KEY } from '../platform.ts';
import { ROUTES } from '../routes.ts';
import { START_TASK } from './task-panel.tsx';

const PAGE_SHORTCUTS: Readonly<Record<string, string>> = {
  settings: `${MOD_KEY},`,
};

const paletteOperationsQuery = queryOptions({
  queryKey: queryKeys.paletteOperations,
  queryFn: () => getJson(`${API_PREFIX}/operations?expose=${OperationExposure.Palette}`, listOperationsResponseSchema),
  staleTime: Number.POSITIVE_INFINITY,
});

/**
 * Palette sources (14 §2.1): business pages, recent tasks and projects to open, client commands, and the
 * palette-exposed operations (the backend leaves out critical ones). Operations with parameters
 * open the page or form that asks for them.
 */
export function usePaletteItems(): PaletteItem[] {
  const navigate = useNavigate();
  const settings = useSettings();
  const update = useUpdateSettings();
  const recheck = useRecheckEnvironment();
  const restart = useRestartRuntime();
  const operations = useQuery(paletteOperationsQuery).data?.items ?? [];
  const tasks = useQuery(tasksQuery()).data ?? [];
  const projects = useQuery(projectsQuery).data ?? [];

  const pages: PaletteItem[] = NAV_ITEMS.map((item) => {
    const shortcut = PAGE_SHORTCUTS[item.id];
    return {
      id: `page.${item.id}`,
      group: PALETTE_COPY.groupPages,
      label: item.label,
      icon: item.icon,
      ...(shortcut !== undefined && { shortcut }),
      run: () => void navigate({ to: item.route }),
    };
  });
  const themes: PaletteItem[] = themePreferenceSchema.options
    .filter((t) => t !== settings['ui.theme'])
    .map((t: ThemePreference) => ({
      id: `theme.${t}`,
      group: PALETTE_COPY.groupActions,
      label: `${PALETTE_COPY.switchTheme}${THEME_LABEL[t]}`,
      keywords: 'theme 主题',
      icon: 'sliders',
      run: () => update.mutate({ 'ui.theme': t }),
    }));
  const taskItems: PaletteItem[] = tasks.map((t) => ({
    id: `task.${t.id}`,
    group: PALETTE_COPY.groupTasks,
    label: `${t.key} · ${t.title}`,
    hint: TASK_DISPLAY_LABEL[t.displayGroup],
    keywords: `${t.project.name} ${t.workflow.name}`,
    icon: 'list',
    run: () => void navigate({ to: ROUTES.task, params: { taskId: t.id } }),
  }));
  const projectItems: PaletteItem[] = projects.map((p) => ({
    id: `project.${p.id}`,
    group: PALETTE_COPY.groupProjects,
    label: p.name,
    keywords: p.repoPath,
    icon: 'folder',
    run: () => void navigate({ to: ROUTES.project, params: { projectId: p.id } }),
  }));
  // Operations the renderer knows how to start; those with parameters open their form.
  const operationRunners: Record<string, { run: () => void; icon: IconName; shortcut?: string }> = {
    'system.recheckEnvironment': { run: () => recheck.mutate(), icon: 'refresh' },
    'system.restartRuntime': { run: () => restart.mutate(), icon: 'server' },
    'projects.create': { run: () => void navigate({ to: ROUTES.projects, search: { add: true } }), icon: 'folder' },
    'tasks.create': { run: () => void navigate(START_TASK), icon: 'plus', shortcut: `${MOD_KEY}N` },
    'batches.create': { run: () => void navigate({ to: ROUTES.batchNew }), icon: 'layers' },
    'schedules.create': { run: () => void navigate({ to: ROUTES.scheduleNew }), icon: 'clock' },
  };
  const actions: PaletteItem[] = operations.flatMap((op) => {
    const entry = operationRunners[op.id];
    const label = OPERATION_TITLE[op.title];
    return entry === undefined || label === undefined
      ? []
      : [
          {
            id: `op.${op.id}`,
            group: PALETTE_COPY.groupActions,
            label,
            icon: entry.icon,
            ...(entry.shortcut !== undefined && { shortcut: entry.shortcut }),
            run: entry.run,
          },
        ];
  });
  const designNew: PaletteItem = {
    id: 'page.designNew',
    group: PALETTE_COPY.groupActions,
    label: DESIGNS_COPY.newDesign,
    icon: 'plus',
    run: () => void navigate({ to: ROUTES.designNew }),
  };
  return [...pages, designNew, ...actions, ...themes, ...taskItems, ...projectItems];
}
