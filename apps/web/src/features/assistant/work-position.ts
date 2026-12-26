import { create } from 'zustand';
import { NodeTab } from '../task-detail/node-tab.ts';

// 每次选页保留独立的位置，区分从历史重新打开同一页和仍停在原页。
export const useDeckPages = create<Record<string, { slideId: string }>>(() => ({}));
export function rememberDeckPage(id: string, slideId: string) {
  useDeckPages.setState({ [id]: { slideId } });
}

export const knowledgePositions = new Map<string, { turn: string; cite?: number | undefined }>();
export const taskSteps = new Map<string, { node: string; open?: boolean | undefined; tab?: NodeTab | undefined }>();

// 选中流程节点和正在阅读步骤详情是两种位置。后者还要保留读到的标签。
export function rememberOpenStep(taskId: string, node: string, value: string) {
  const tab = Object.values(NodeTab).find((item) => item === value);
  taskSteps.set(taskId, { node, open: true, tab });
}
