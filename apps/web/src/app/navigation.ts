import type { IconName } from '../components/icon.tsx';
import { MEMORY_COPY } from '../copy/assistant.ts';
import { NAV_COPY } from '../copy/nav.ts';
import { SKILLS_COPY } from '../copy/skills.ts';
import { WORKBENCH_COPY } from '../copy/workbench.ts';
import { ROUTES, type RoutePath } from './routes.ts';

export type NavGroup = keyof typeof NAV_COPY.moreGroups;

export type NavItem = {
  id: string;
  route: RoutePath;
  label: string;
  icon: IconName;
  more?: boolean;
  group?: NavGroup;
};

export const NAV_GROUP_ORDER: readonly NavGroup[] = ['workspace', 'automation', 'insights', 'capabilities'];

export const NAV_ITEMS: readonly NavItem[] = [
  { id: 'home', route: ROUTES.home, label: NAV_COPY.home, icon: 'home' },
  { id: 'workbench', route: ROUTES.workbench, label: NAV_COPY.workbench, icon: 'clock' },
  { id: 'tasks', route: ROUTES.tasks, label: NAV_COPY.tasks, icon: 'list' },
  { id: 'projects', route: ROUTES.projects, label: NAV_COPY.projects, icon: 'folder', more: true, group: 'workspace' },
  { id: 'knowledge', route: ROUTES.knowledge, label: NAV_COPY.knowledge, icon: 'book', more: true, group: 'workspace' },
  {
    id: 'assistantMemory',
    route: ROUTES.assistantMemory,
    label: MEMORY_COPY.title,
    icon: 'memory',
    more: true,
    group: 'capabilities',
  },
  { id: 'browser', route: ROUTES.browser, label: WORKBENCH_COPY.browser, icon: 'browser' },
  { id: 'skills', route: ROUTES.skills, label: SKILLS_COPY.title, icon: 'sparkle', more: true, group: 'capabilities' },
  { id: 'ppt', route: ROUTES.ppt, label: NAV_COPY.ppt, icon: 'slides', more: true, group: 'insights' },
  { id: 'designs', route: ROUTES.designs, label: NAV_COPY.designs, icon: 'book', more: true, group: 'workspace' },
  { id: 'insights', route: ROUTES.insights, label: NAV_COPY.insights, icon: 'chart', more: true, group: 'insights' },
  { id: 'team', route: ROUTES.teamIndex, label: NAV_COPY.team, icon: 'team', more: true, group: 'insights' },
  { id: 'git', route: ROUTES.git, label: NAV_COPY.git, icon: 'git', more: true, group: 'workspace' },
  {
    id: 'workflows',
    route: ROUTES.workflows,
    label: NAV_COPY.workflows,
    icon: 'flow',
    more: true,
    group: 'capabilities',
  },
  { id: 'roles', route: ROUTES.roles, label: NAV_COPY.roles, icon: 'users', more: true, group: 'capabilities' },
  { id: 'servers', route: ROUTES.servers, label: NAV_COPY.servers, icon: 'server' },
  {
    id: 'databases',
    route: ROUTES.databases,
    label: NAV_COPY.databases,
    icon: 'db',
    more: true,
    group: 'capabilities',
  },
  { id: 'tools', route: ROUTES.tools, label: NAV_COPY.tools, icon: 'tool', more: true, group: 'capabilities' },
  { id: 'runtime', route: ROUTES.runtime, label: NAV_COPY.runtime, icon: 'server', more: true, group: 'capabilities' },
  { id: 'settings', route: ROUTES.settings, label: NAV_COPY.settings, icon: 'settings' },
  { id: 'inbox', route: ROUTES.inbox, label: NAV_COPY.inbox, icon: 'inbox' },
  {
    id: 'templates',
    route: ROUTES.initiativeTemplates,
    label: NAV_COPY.templates,
    icon: 'layers',
    more: true,
    group: 'automation',
  },
  { id: 'batches', route: ROUTES.batches, label: NAV_COPY.batches, icon: 'layers', more: true, group: 'automation' },
  {
    id: 'initiatives',
    route: ROUTES.initiatives,
    label: NAV_COPY.initiatives,
    icon: 'target',
    more: true,
    group: 'automation',
  },
  {
    id: 'schedules',
    route: ROUTES.schedules,
    label: NAV_COPY.schedules,
    icon: 'clock',
    more: true,
    group: 'automation',
  },
  {
    id: 'environment',
    route: ROUTES.environment,
    label: NAV_COPY.environment,
    icon: 'server',
    more: true,
    group: 'capabilities',
  },
];
