import { type BrowserTestScope, type CreateTaskRequest, type FunctionalTestScope, UiMode } from '@aw/shared';
import { useNavigate } from '@tanstack/react-router';
import { useRef, useState } from 'react';
import { ROUTES } from '../../app/routes.ts';
import { ATTACHMENTS_COPY } from '../../copy/attachments.ts';
import { REQUIREMENTS_COPY } from '../../copy/requirements.ts';
import { TRANSFER_COPY } from '../../copy/task-transfer.ts';
import { BROWSER_TEST_COPY, HOME_TASK_COPY as C, COMPARISON_COPY, PERFORMANCE_COPY } from '../../copy/tasks.ts';
import { type DraftRequirement, isComplete, toInputs } from '../requirements/checklist-editor.tsx';
import { useSettings } from '../settings/settings.queries.ts';
import { useCreateTask } from '../tasks/tasks.queries.ts';
import { type MoreOptions, NO_OPTIONS } from './more-options.tsx';

/**
 * 「开始任务」in one step (14 §3.2, D111): the same `tasks.create` the old form called, straight from the home input
 * without the assistant. `workflowId` and `requirement` are the input's; the rest is this mode's own state.
 */
export function useStartTask({
  transfer,
  checkingTarget,
  projectId,
  permissionMode,
  workflowId,
  comparison,
  requirement,
  attachmentIds,
  attachmentsBlocked,
  performanceInputMissing,
  performanceOptimization,
  optimizationBlocked,
  requirements,
  browserTest,
  browserTestBlocked,
  functionalTest,
  onStarted,
}: {
  checkingTarget: boolean;
  transfer?: import('../assistant/transfer-fields.tsx').TransferSelection | undefined;
  projectId: string;
  permissionMode: import('@aw/shared').PermissionMode;
  workflowId: string | undefined;
  comparison?: { newRef: string; input: CreateTaskRequest['comparison']; blocked?: string };
  requirement: string;
  /** Files attached to the requirement (30 §2); none are still uploading or failed. */
  attachmentIds: readonly string[];
  /** An attachment is uploading or failed: the task waits until it is removed (30 §2). */
  attachmentsBlocked: boolean;
  performanceInputMissing: boolean;
  performanceOptimization: CreateTaskRequest['performanceOptimization'];
  optimizationBlocked: string | undefined;
  /** The acceptance checklist being written (31 §2.1); empty for none. */
  requirements: readonly DraftRequirement[];
  browserTest: BrowserTestScope | undefined;
  browserTestBlocked: boolean;
  functionalTest: FunctionalTestScope | undefined;
  onStarted: () => void;
}) {
  const pro = useSettings()['ui.mode'] === UiMode.Pro;
  const [confirmPlan, setConfirmPlan] = useState(false);
  const [options, setOptions] = useState<MoreOptions>(NO_OPTIONS);
  const create = useCreateTask(transfer);
  const navigate = useNavigate();
  const submitting = useRef(false);
  const checklistReady = isComplete(requirements);
  const canStart =
    workflowId !== undefined &&
    projectId !== '' &&
    requirement.trim() !== '' &&
    !checkingTarget &&
    !attachmentsBlocked &&
    !performanceInputMissing &&
    optimizationBlocked === undefined &&
    checklistReady &&
    !browserTestBlocked &&
    (comparison === undefined || (comparison.input !== undefined && comparison.blocked === undefined));
  // Why「开始」is unavailable, said next to it (only the requirement can be missing once projects and workflows load).
  const blocked = canStart
    ? undefined
    : (optimizationBlocked ??
      comparison?.blocked ??
      (checkingTarget
        ? TRANSFER_COPY.notReady
        : requirement.trim() === ''
          ? C.needsRequirement
          : attachmentsBlocked
            ? ATTACHMENTS_COPY.notReady
            : performanceInputMissing
              ? PERFORMANCE_COPY.missingSource
              : !checklistReady
                ? REQUIREMENTS_COPY.incomplete
                : browserTestBlocked
                  ? BROWSER_TEST_COPY.invalidScope
                  : comparison !== undefined && comparison.input === undefined
                    ? COMPARISON_COPY.needsOldSystem
                    : C.needsWorkflow));

  const start = (asDraft = false) => {
    if (!canStart || submitting.current) return;
    submitting.current = true;
    const more = pro ? options : NO_OPTIONS;
    const checkpoints = {
      ...(confirmPlan ? { confirm_plan: true } : {}),
      ...(more.acceptEachNode === null ? {} : { accept_each_node: more.acceptEachNode }),
      ...(more.askOnUncertainty === null ? {} : { ask_on_uncertainty: more.askOnUncertainty }),
    };
    create.mutate(
      {
        projectId,
        permissionMode,
        workflowId,
        requirement: requirement.trim(),
        ...(performanceOptimization === undefined ? {} : { performanceOptimization }),
        ...(browserTest === undefined ? {} : { browserTest }),
        ...(functionalTest === undefined ? {} : { functionalTest }),
        ...(Object.keys(checkpoints).length === 0 ? {} : { checkpoints }),
        ...(more.title.trim() === '' ? {} : { title: more.title.trim() }),
        ...(comparison === undefined
          ? more.baseBranch === null
            ? {}
            : { baseBranch: more.baseBranch }
          : {
              comparison: comparison.input,
              ...(comparison.newRef === '' ? {} : { baseBranch: comparison.newRef }),
            }),
        ...(asDraft ? { start: false } : {}),
        ...(attachmentIds.length === 0 ? {} : { attachmentIds: [...attachmentIds] }),
        ...(requirements.length === 0 ? {} : { requirements: toInputs(requirements) }),
      },
      {
        onSettled: () => {
          submitting.current = false;
        },
        onSuccess: (task) => {
          onStarted();
          void navigate({ to: ROUTES.task, params: { taskId: task.id } });
        },
      },
    );
  };
  return { pro, confirmPlan, setConfirmPlan, options, setOptions, canStart, blocked, start, create };
}
