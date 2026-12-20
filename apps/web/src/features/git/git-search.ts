export const GIT_VIEWS = ['changes', 'commits', 'branches', 'files', 'worktrees', 'review'] as const;
export type GitView = (typeof GIT_VIEWS)[number];
export const DETAIL_TABS = ['files', 'review'] as const;
