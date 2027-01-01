export const DevelopmentRole = { Plan: 'plan', Build: 'build', Readonly: 'readonly' } as const;
export type DevelopmentRole = (typeof DevelopmentRole)[keyof typeof DevelopmentRole];
export const HostSelectionKind = { DynamicMcp: 'dynamicMcp', PluginTool: 'pluginTool' } as const;
export type HostSelectionKind = (typeof HostSelectionKind)[keyof typeof HostSelectionKind];
export const DevelopmentWorkspaceKind = { Direct: 'direct', Isolated: 'isolated' } as const;
export type DevelopmentWorkspaceKind = (typeof DevelopmentWorkspaceKind)[keyof typeof DevelopmentWorkspaceKind];
export const DevelopmentWorkspaceStatus = {
  Creating: 'creating',
  Ready: 'ready',
  Released: 'released',
  Failed: 'failed',
} as const;
export type DevelopmentWorkspaceStatus = (typeof DevelopmentWorkspaceStatus)[keyof typeof DevelopmentWorkspaceStatus];

export const DEVELOPMENT_AGENT_NAME = {
  [DevelopmentRole.Plan]: 'aw-development-plan',
  [DevelopmentRole.Build]: 'aw-development-build',
  [DevelopmentRole.Readonly]: 'aw-development-readonly',
} as const;

export const DEVELOPMENT_READ_TOOLS = ['read', 'grep', 'glob', 'list', 'todowrite', 'todoread'] as const;
