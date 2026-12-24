import type { NodeTab } from '../task-detail/node-tab.ts';

// 只保留普通往返的位置。带定位的显式链接直接交给原页面。
export const deckPages = new Map<string, string>();
export const knowledgePositions = new Map<string, { turn: string; cite?: number | undefined }>();
export const taskSteps = new Map<string, { node: string; open?: boolean | undefined; tab?: NodeTab | undefined }>();
