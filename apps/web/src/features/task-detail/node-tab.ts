/** The tabs of a step's details (14 §3.4); the task page's `?tab=` opens the drawer on one. */
export const NodeTab = { Output: 'output', Changes: 'changes', Process: 'process' } as const;
export type NodeTab = (typeof NodeTab)[keyof typeof NodeTab];
