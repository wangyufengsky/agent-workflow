import {
  APPROVER_ROLE_KEY,
  type ArtifactRevision,
  acceptNodeOp,
  archiveFinishedTasksOp,
  archiveTaskOp,
  type CreateRoleRequest,
  type CreateTaskRequest,
  type CreateWorkflowRequest,
  cancelTaskOp,
  confirmPlanOp,
  createRoleOp,
  createTaskOp,
  createWorkflowOp,
  type DeliverRequest,
  deleteRoleOp,
  deleteTaskOp,
  deleteWorkflowOp,
  deliverTaskOp,
  finishFrontendTaskOp,
  getNodeOp,
  getPlanOp,
  getTaskOp,
  getWorkflowOp,
  listRolesOp,
  listTasksOp,
  listWorkflowsOp,
  listWorkflowVersionsOp,
  type NodeDetailDTO,
  type NodeSummaryDTO,
  nodeDiffFileOp,
  nodeDiffOp,
  type PlanGraph,
  pauseTaskOp,
  type RequestChangesRequest,
  type ReviseFromReviewRequest,
  type RoleDTO,
  refreshDeliveryStatusOp,
  rejectNodeOp,
  replanOp,
  requestChangesOp,
  resumeTaskOp,
  retryNodeOp,
  retryTaskOp,
  reverifyPerformanceOp,
  reviewCommentsOp,
  reviseFromReviewOp,
  reviseTaskArtifactOp,
  saveDraftPlanOp,
  setTaskPermissionModeOp,
  skipCheckOp,
  skipNodeOp,
  startTaskOp,
  type TaskDetailDTO,
  type TaskDisplayGroup,
  TaskStatus,
  type TaskSummaryDTO,
  type TransferSource,
  taskDiffFileOp,
  taskDiffOp,
  transferTaskOp,
  type UpdateRoleRequest,
  type UpdateWorkflowRequest,
  unarchiveTaskOp,
  updateCheckCommandOp,
  updateRoleOp,
  updateWorkflowOp,
} from '@aw/shared';
import {
  infiniteQueryOptions,
  type QueryClient,
  queryOptions,
  useMutation,
  useQueryClient,
} from '@tanstack/react-query';
import { callOperation } from '../../api/client.ts';
import { queryKeys } from '../../api/query-keys.ts';
import type { FileDiffQuery } from '../../components/diff/diff-browser.tsx';

export const workflowsQuery = queryOptions({
  queryKey: queryKeys.workflows,
  queryFn: async () => (await callOperation(listWorkflowsOp, {})).items,
});

export const planVersionQuery = (id: string, version: number) =>
  queryOptions({ queryKey: ['plan', id, version], queryFn: () => callOperation(getPlanOp, { id, version }) });

export const workflowQuery = (id: string) =>
  queryOptions({ queryKey: queryKeys.workflow(id), queryFn: () => callOperation(getWorkflowOp, { id }) });

export const workflowVersionsQuery = (key: string) =>
  queryOptions({
    queryKey: queryKeys.workflowVersions(key),
    queryFn: async () => (await callOperation(listWorkflowVersionsOp, { key })).items,
  });

/**
 * Workflow and role definitions changed (M5-05 / M5-06): every list and version view refetches. Not awaited: a saved
 * workflow version is a new row, so the refetch remounts its editor, and the caller's `onSuccess` must run first.
 */
function useDefinitionMutation<I, O>(run: (input: I) => Promise<O>) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: run,
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.workflows });
      void queryClient.invalidateQueries({ queryKey: queryKeys.roles });
    },
  });
}
export const useCreateWorkflow = () =>
  useDefinitionMutation((input: CreateWorkflowRequest) => callOperation(createWorkflowOp, input));
export const useUpdateWorkflow = () =>
  useDefinitionMutation((input: UpdateWorkflowRequest) => callOperation(updateWorkflowOp, input));
export function useDeleteWorkflow() {
  const cache = useQueryClient();
  return useMutation({
    mutationFn: (key: string) => callOperation(deleteWorkflowOp, { key }),
    onSuccess: () => {
      void cache.invalidateQueries({ queryKey: queryKeys.workflows });
      void cache.invalidateQueries({ queryKey: queryKeys.skillBindings });
      void cache.invalidateQueries({ queryKey: queryKeys.skillCatalog });
    },
  });
}
export const useCreateRole = () =>
  useDefinitionMutation((input: CreateRoleRequest) => callOperation(createRoleOp, input));
export const useUpdateRole = () =>
  useDefinitionMutation((input: UpdateRoleRequest) => callOperation(updateRoleOp, input));
export function useDeleteRole() {
  const cache = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => callOperation(deleteRoleOp, { id }),
    onSuccess: () => {
      void cache.invalidateQueries({ queryKey: queryKeys.roles });
      void cache.invalidateQueries({ queryKey: queryKeys.skillBindings });
      void cache.invalidateQueries({ queryKey: queryKeys.skillCatalog });
    },
  });
}

export const rolesQuery = queryOptions({
  queryKey: queryKeys.roles,
  queryFn: async () => (await callOperation(listRolesOp, {})).items,
});

export const workflowRolesQuery = {
  ...rolesQuery,
  select: (roles: RoleDTO[]) => roles.filter((r) => r.key !== APPROVER_ROLE_KEY),
};

export type TaskFilter = { projectId?: string; displayGroup?: TaskDisplayGroup; archived?: boolean; limit?: number };

export const tasksQuery = (filter: TaskFilter = {}) =>
  queryOptions({
    queryKey: queryKeys.tasks(filter),
    queryFn: () => callOperation(listTasksOp, { ...filter }),
    select: (page) => page.items,
  });

/** The first page is asked for without a cursor. */
const FIRST_PAGE = '';

/** Every loaded page of a filtered list (11 §1 pagination), for the tasks page's「加载更多」. */
export const taskPagesQuery = (filter: TaskFilter = {}) =>
  infiniteQueryOptions({
    queryKey: queryKeys.taskPages(filter),
    queryFn: ({ pageParam }) =>
      callOperation(listTasksOp, { ...filter, ...(pageParam === FIRST_PAGE ? {} : { cursor: pageParam }) }),
    initialPageParam: FIRST_PAGE,
    getNextPageParam: (page) => page.nextCursor ?? undefined,
  });

export const taskQuery = (id: string) =>
  queryOptions({ queryKey: queryKeys.task(id), queryFn: () => callOperation(getTaskOp, { id }) });

export const nodeQuery = (taskId: string, nodeId: string) =>
  queryOptions({
    queryKey: queryKeys.node(taskId, nodeId),
    queryFn: () => callOperation(getNodeOp, { id: taskId, nodeId }),
  });

export const taskDiffQuery = (id: string) =>
  queryOptions({ queryKey: queryKeys.taskDiff(id), queryFn: () => callOperation(taskDiffOp, { id }) });

export const taskDiffFileQuery =
  (id: string): FileDiffQuery =>
  (path) => ({
    queryKey: queryKeys.taskDiffFile(id, path),
    queryFn: () => callOperation(taskDiffFileOp, { id, path }),
  });

export const nodeDiffQuery = (taskId: string, nodeId: string) =>
  queryOptions({
    queryKey: queryKeys.nodeDiff(taskId, nodeId),
    queryFn: () => callOperation(nodeDiffOp, { id: taskId, nodeId }),
  });

export const nodeDiffFileQuery =
  (taskId: string, nodeId: string): FileDiffQuery =>
  (path) => ({
    queryKey: queryKeys.nodeDiffFile(taskId, nodeId, path),
    queryFn: () => callOperation(nodeDiffFileOp, { id: taskId, nodeId, path }),
  });

/**
 * 刷新详情时取消已发出的读取。首次读取仍在进行时，直接刷新会复用它，拿到变化发生前的旧快照。
 */
async function refreshDetail(qc: QueryClient, queryKey: readonly unknown[]): Promise<void> {
  await qc.cancelQueries({ queryKey, exact: true });
  await qc.invalidateQueries({ queryKey, exact: true });
}

/** SSE `task.updated`: lists refetch (order and filters may change); a loaded detail takes the summary fields. */
export async function updateTask(qc: QueryClient, summary: TaskSummaryDTO): Promise<void> {
  const detail = queryKeys.task(summary.id);
  // Cancelled first: cancelling restores the state from before the read, which would undo the update.
  await qc.cancelQueries({ queryKey: detail, exact: true });
  qc.setQueryData<TaskDetailDTO>(detail, (old) =>
    old === undefined ? old : { ...old, ...summary, workflow: old.workflow },
  );
  const diffKey = queryKeys.taskDiff(summary.id);
  const refreshDiff = async () => {
    // 最后一次写入可能发生在两次轮询之间，先取消旧快照，再刷新清单及其下的单文件查询。
    await qc.cancelQueries({ queryKey: diffKey });
    await qc.invalidateQueries({ queryKey: diffKey });
  };
  await Promise.all([
    summary.status === TaskStatus.Running ? undefined : refreshDiff(),
    qc.invalidateQueries({ queryKey: queryKeys.taskLists }),
    // The detail's plan, nodes, items and result change with its state; refetch it in the background.
    qc.invalidateQueries({ queryKey: detail, exact: true }),
    qc.invalidateQueries({ queryKey: queryKeys.taskRequirements(summary.id) }),
  ]);
}

/** SSE `node.updated`: the node in a loaded task detail, and its own detail. */
export async function updateNode(qc: QueryClient, taskId: string, node: NodeSummaryDTO): Promise<void> {
  qc.setQueryData<TaskDetailDTO>(queryKeys.task(taskId), (old) =>
    old === undefined ? old : { ...old, nodes: old.nodes.map((n) => (n.id === node.id ? node : n)) },
  );
  await refreshDetail(qc, queryKeys.node(taskId, node.id));
}

/** 操作返回的快照可能比已收到的执行事件早。已有详情重新读取，只给尚未加载的任务填入初始数据。 */
export async function refreshTaskAfterMutation(qc: QueryClient, task: TaskDetailDTO): Promise<void> {
  const key = queryKeys.task(task.id);
  const detail = qc.getQueryState(key);
  if (detail === undefined) qc.setQueryData(key, task);
  await Promise.all([
    detail === undefined ? undefined : refreshDetail(qc, key),
    qc.invalidateQueries({ queryKey: queryKeys.taskLists }),
  ]);
}

function useTaskMutation<I>(run: (input: I) => Promise<TaskDetailDTO>) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: run,
    onSuccess: (task) => refreshTaskAfterMutation(queryClient, task),
  });
}

export const useTaskPermission = () =>
  useTaskMutation((input: { id: string; permissionMode: import('@aw/shared').PermissionMode }) =>
    callOperation(setTaskPermissionModeOp, input),
  );
export const useCreateTask = (source?: () => Promise<Omit<TransferSource, 'requestId'>>) =>
  useTaskMutation(async (task: CreateTaskRequest) => {
    if (!source) return callOperation(createTaskOp, task);
    const transfer = await source();
    // 同一份确认内容重开后仍指向原任务，修改需求、材料或基准后才能形成新的交接。
    const bytes = new TextEncoder().encode(JSON.stringify([transfer, task]));
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    const requestId = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
    return callOperation(transferTaskOp, { source: { ...transfer, requestId }, task });
  });
export const useCancelTask = () => useTaskMutation((id: string) => callOperation(cancelTaskOp, { id }));
export const useArchiveTask = () => useTaskMutation((id: string) => callOperation(archiveTaskOp, { id }));
export const useUnarchiveTask = () => useTaskMutation((id: string) => callOperation(unarchiveTaskOp, { id }));

export function useArchiveFinishedTasks() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (projectId: string | undefined) =>
      callOperation(archiveFinishedTasksOp, projectId === undefined ? {} : { projectId }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.taskLists }),
  });
}

/**
 * `onDeleted` runs here rather than in `mutate`'s callbacks: `task.deleted` may arrive first and show the open task
 * page as gone, unmounting whatever called `mutate`, whose callbacks then never run.
 */
export function useDeleteTask(onDeleted: () => void) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => callOperation(deleteTaskOp, { id }),
    onSuccess: async () => {
      onDeleted();
      await queryClient.invalidateQueries({ queryKey: queryKeys.taskLists });
    },
  });
}

/**
 * SSE `task.deleted` (the assistant or another window deleted it): an open task page reads it again and shows that it
 * is gone (TASK_NOT_FOUND); lists, which include batches, initiatives and schedules, refetch.
 */
export async function removeTask(qc: QueryClient, id: string): Promise<void> {
  await Promise.all([refreshDetail(qc, queryKeys.task(id)), qc.invalidateQueries({ queryKey: queryKeys.taskLists })]);
}
export const useReverifyPerformance = () =>
  useTaskMutation((input: { id: string; paths?: string[] }) => callOperation(reverifyPerformanceOp, input));

export const useRetryTask = () =>
  useTaskMutation((input: { id: string; feedback?: string }) => callOperation(retryTaskOp, input));
export const useSkipCheck = () => useTaskMutation((id: string) => callOperation(skipCheckOp, { id }));

/** The new check command may become the project's too (D116). */
export function useUpdateCheckCommand() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { id: string; command: string; updateProject: boolean; expectedCommand?: string }) =>
      callOperation(updateCheckCommandOp, input),
    onSuccess: async (task, input) => {
      await refreshTaskAfterMutation(queryClient, task);
      if (input.updateProject) await queryClient.invalidateQueries({ queryKey: queryKeys.project(task.project.id) });
    },
  });
}
export const useConfirmPlan = () =>
  useTaskMutation((input: { id: string; version: number }) => callOperation(confirmPlanOp, input));
export const useDeliver = () => useTaskMutation((input: DeliverRequest) => callOperation(deliverTaskOp, input));
export const useFinishFrontendTask = () =>
  useTaskMutation((input: { id: string; path?: string }) => callOperation(finishFrontendTaskOp, input));
export const useReviseTaskArtifact = () =>
  useTaskMutation((input: ArtifactRevision) => callOperation(reviseTaskArtifactOp, input));
export const useRequestChanges = () =>
  useTaskMutation((input: RequestChangesRequest) => callOperation(requestChangesOp, input));
export const useRefreshDeliveryStatus = () =>
  useTaskMutation((input: { id: string }) => callOperation(refreshDeliveryStatusOp, input));
export const useReviseFromReview = () =>
  useTaskMutation((input: ReviseFromReviewRequest) => callOperation(reviseFromReviewOp, input));

/** Review comments of the task's open pull request, read live from the platform when the user asks (D87). */
export const reviewCommentsQuery = (id: string) =>
  queryOptions({
    queryKey: queryKeys.reviewComments(id),
    queryFn: () => callOperation(reviewCommentsOp, { id }),
    enabled: false,
  });
export const useReplan = () =>
  useTaskMutation((input: { id: string; feedback: string }) => callOperation(replanOp, input));
export const useStartTask = () => useTaskMutation((id: string) => callOperation(startTaskOp, { id }));
export const usePauseTask = () => useTaskMutation((id: string) => callOperation(pauseTaskOp, { id }));
export const useResumeTask = () => useTaskMutation((id: string) => callOperation(resumeTaskOp, { id }));

/** A user-edited plan saved as a new draft version (M5-01 / M5-02); the task detail then shows it. */
export function useSaveDraftPlan() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { id: string; baseVersion: number; graph: PlanGraph }) => callOperation(saveDraftPlanOp, input),
    onSuccess: (_plan, input) => queryClient.invalidateQueries({ queryKey: queryKeys.task(input.id), exact: true }),
  });
}

/** Step actions (M5-03): the node detail comes back; the task refetches through SSE. */
function useNodeMutation<I extends { id: string; nodeId: string }>(run: (input: I) => Promise<NodeDetailDTO>) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: run,
    onSuccess: (node) => queryClient.setQueryData(queryKeys.node(node.taskId, node.id), node),
  });
}
export const useSkipNode = () =>
  useNodeMutation((input: { id: string; nodeId: string }) => callOperation(skipNodeOp, input));
export const useRetryNode = () =>
  useNodeMutation((input: { id: string; nodeId: string; feedback?: string }) => callOperation(retryNodeOp, input));

export function useAcceptNode() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: import('zod').input<typeof acceptNodeOp.input>) => callOperation(acceptNodeOp, input),
    onSuccess: (node) => queryClient.setQueryData(queryKeys.node(node.taskId, node.id), node),
  });
}

export function useRejectNode() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { id: string; nodeId: string; feedback: string }) => callOperation(rejectNodeOp, input),
    onSuccess: (node) => queryClient.setQueryData(queryKeys.node(node.taskId, node.id), node),
  });
}
