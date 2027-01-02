import {
  type AssistantConversationDTO,
  ATTACHMENTS_PER_INPUT_MAX,
  type AttachmentDTO,
  BROWSER_TEST_WORKFLOW_KEY,
  type BrowserTestScope,
  browserTestScopeSchema,
  canRunInBatchOrSchedule,
  FUNCTIONAL_TEST_WORKFLOW_KEY,
  type FunctionalTestScope,
  functionalTestScopeSchema,
  PERF_DIAGNOSE_WORKFLOW_KEY,
  PERF_OPTIMIZE_WORKFLOW_KEY,
  type PerformanceOptimizationInput,
  PermissionMode,
  type ProjectDTO,
  SYSTEM_COMPARE_WORKFLOW_KEY,
} from '@aw/shared';
import { useQueries, useQuery } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import {
  type FormEvent,
  type KeyboardEvent,
  type RefObject,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from 'react';
import { MOD_KEY } from '../../app/platform.ts';
import { ROUTES } from '../../app/routes.ts';
import { SidebarToggle } from '../../app/shell/sidebar-toggle.tsx';
import { Button } from '../../components/button.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { Icon } from '../../components/icon.tsx';
import { IconButton } from '../../components/icon-button.tsx';
import { ASSISTANT_COPY } from '../../copy/assistant.ts';
import { ATTACHMENTS_COPY } from '../../copy/attachments.ts';
import { BATCHES_COPY } from '../../copy/batches.ts';
import { COMMON_COPY } from '../../copy/common.ts';
import { COMPARISON_REPLAY_COPY } from '../../copy/comparison-replay.ts';
import { EXCEL_COPY } from '../../copy/excel-script.ts';
import { FUNCTIONAL_TEST_COPY } from '../../copy/functional-testing.ts';
import { HOME_COPY as C } from '../../copy/home.ts';
import { INITIATIVES_COPY } from '../../copy/initiatives.ts';
import { KNOWLEDGE_COPY } from '../../copy/knowledge.ts';
import { SCHEDULES_COPY } from '../../copy/schedules.ts';
import { TRANSFER_COPY } from '../../copy/task-transfer.ts';
import { BROWSER_TEST_COPY, COMPARISON_COPY, HOME_TASK_COPY, PERFORMANCE_COPY } from '../../copy/tasks.ts';
import { WORKBENCH_COPY } from '../../copy/workbench.ts';
import { TABS_COPY } from '../../copy/workspace-tabs.ts';
import { useUiStore } from '../../state/ui.store.ts';
import { useSkillDraft, useTextDraft } from '../../state/use-text-draft.ts';
import { AddMenu, type AddMenuItem } from '../assistant/add-menu.tsx';
import { useAbortAssistant, useSetConversationPermission } from '../assistant/assistant.queries.ts';
import { HomeWelcome } from '../assistant/assistant-welcome.tsx';
import { useBrowserShare } from '../assistant/browser-surface.tsx';
import { useContextAttachments } from '../assistant/context-attachments.tsx';
import { SendError } from '../assistant/conversation-fork.tsx';
import { useConversationModel } from '../assistant/conversation-model.tsx';
import { ConversationProjectSelect } from '../assistant/conversation-project-select.tsx';
import { useComposerFiles, useComposerReferences } from '../assistant/conversation-references.tsx';
import type { DevelopmentHandle } from '../assistant/development-controls.tsx';
import { type TransferDraft, transferChangeMessage, useTransferFields } from '../assistant/transfer-fields.tsx';
import { EmptyUsage, UsageButton } from '../assistant/usage-line.tsx';
import { assistantDraftId, composerSubmission, useAsk, useDraftPermission } from '../assistant/use-ask.ts';
import { WorkingEnvironment } from '../assistant/working-environment.tsx';
import { useWorkspaceInput } from '../assistant/workspace-input.tsx';
import { AttachmentList, pasteFilesInto, useAttachmentPickers } from '../attachments/attachment-bar.tsx';
import { attachmentQuery } from '../attachments/attachments.api.ts';
import { SentAttachments } from '../attachments/sent-attachments.tsx';
import { browserWriteLines, parseBrowserWriteLines } from '../browser-cases/browser-case-scope.tsx';
import { canImportCaseAttachment, FunctionalTestFields } from '../functional-testing/functional-test-fields.tsx';
import { AllowedWorkflowsField } from '../initiatives/allowed-workflows-field.tsx';
import { initiativeTemplatesQuery } from '../initiatives/initiatives.queries.ts';
import { templateChain, useStartInitiative } from '../initiatives/use-start-initiative.ts';
import { PermissionPicker } from '../permissions/permission-picker.tsx';
import { ProjectPicker } from '../projects/project-picker.tsx';
import type { DraftRequirement } from '../requirements/checklist-editor.tsx';
import { ChecklistField } from '../requirements/checklist-field.tsx';
import { OpencodeRecoveryBanner } from '../runtime/opencode-recovery-banner.tsx';
import { WorkflowSkillSummary } from '../skills/workflow-skill-summary.tsx';
import { workflowsQuery } from '../tasks/tasks.queries.ts';
import { ComparisonReplayFields, type ReplayChoice } from './comparison-replay-fields.tsx';
import { FunctionalTestSource, useFunctionalTestSource } from './functional-test-source.tsx';
import styles from './home.module.css';
import { MoreOptionsFields } from './more-options.tsx';
import { PerformanceOptimizationFields } from './performance-optimization-fields.tsx';
import { useStartTask } from './use-start-task.ts';
import { workflowIcon } from './workflow-icon.ts';
import { WorkflowPicker } from './workflow-picker.tsx';

/** 新对话和会话内共用输入框。「＋」中的直接开始沿用原任务和组合表单。 */
export function HomeComposer({
  conversation,
  projects,
  projectId,
  onProjectChange,
  assistantProjectId,
  onAssistantProjectChange,
  initialWorkflowKey,
  initialRequirement,
  initialBrowserTest,
  initialFunctionalTest,
  initialFunctionalTestAttachmentIds,
  knowledgeDraft,
  transfer,
  docked,
  development,
}: {
  conversation: AssistantConversationDTO | undefined;
  projects: readonly ProjectDTO[];
  projectId: string;
  onProjectChange: (id: string) => void;
  assistantProjectId: string | null;
  onAssistantProjectChange: (id: string | null) => void;
  initialWorkflowKey: string | undefined;
  initialRequirement: string | undefined;
  initialBrowserTest: BrowserTestScope | undefined;
  initialFunctionalTest: FunctionalTestScope | undefined;
  initialFunctionalTestAttachmentIds: string[] | undefined;
  transfer?: TransferDraft;
  development?: RefObject<DevelopmentHandle | null>;
  knowledgeDraft?:
    | { attachment: AttachmentDTO | undefined; loading: boolean; error: unknown; retry(): void; dismiss(): void }
    | undefined;
  /** Under a conversation rather than in the hero: a smaller box. */
  docked: boolean;
}) {
  const workflows = useQuery(workflowsQuery);
  const templates = useQuery(initiativeTemplatesQuery);
  const model = useConversationModel(conversation, assistantProjectId, true);
  const continuation = conversation?.continuation;
  const draftId =
    initialWorkflowKey || initialRequirement !== undefined || knowledgeDraft || transfer
      ? undefined
      : assistantDraftId(conversation, assistantProjectId);
  const [text, setText, clearDraft] = useTextDraft(
    transfer?.draftKey ?? (draftId && `assistant:${draftId}`),
    initialRequirement ?? (continuation?.consumedAt === null ? continuation.draftText : null) ?? '',
    transfer?.draftKey ? initialRequirement : undefined,
  );
  useBrowserShare(text, setText, !transfer);
  const [workflowKey, setWorkflowKey] = useState(initialWorkflowKey);
  const [templateKey, setTemplateKey] = useState<string>();
  // 「让 AI 拆解」: an initiative the AI breaks down, instead of one made from a template (34 §5.1).
  const [breakdown, setBreakdown] = useState(false);
  const [allowedWorkflows, setAllowedWorkflows] = useState<string[] | undefined>(undefined);
  const ask = useAsk(conversation, assistantProjectId, !workflowKey && !templateKey && !breakdown);
  const [draftMode, setDraftMode] = useDraftPermission(assistantProjectId);
  const changeMode = useSetConversationPermission();
  const chatMode = conversation ? (conversation.permissionMode ?? PermissionMode.Ask) : draftMode;
  const [skillIds, setSkillIds, clearSkills] = useSkillDraft(draftId);
  const abort = useAbortAssistant();
  const input = useRef<HTMLTextAreaElement>(null);
  const focusSeq = useUiStore((s) => s.homeInputFocus);
  const material = knowledgeDraft?.attachment;
  const [prefillIds, setPrefillIds] = useState(() => [
    ...new Set([
      ...(transfer?.initialAttachmentIds.slice(-ATTACHMENTS_PER_INPUT_MAX) ?? []),
      ...(initialFunctionalTestAttachmentIds ?? []),
      ...(initialFunctionalTest?.caseAttachmentIds ?? []),
    ]),
  ]);
  const prefill = useQueries({ queries: prefillIds.map(attachmentQuery) });
  const prefillAttachments = prefill.flatMap(({ data }) => (data === undefined ? [] : [data]));
  const files = useComposerFiles(draftId, prefillIds.length + (knowledgeDraft === undefined ? 0 : 1));
  const context = useContextAttachments(files);
  const [examples, setExamples] = useState<HTMLButtonElement>();
  const firstExample = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (examples) firstExample.current?.focus();
  }, [examples]);
  const closeExamples = () => {
    setExamples(undefined);
    examples?.focus();
  };
  const [flowsOpen, setFlowsOpen] = useState(false);
  const flowsId = useId();
  const flowsOpener = useRef<HTMLButtonElement>(null);
  const [checklist, setChecklist] = useState<DraftRequirement[]>([]);
  const [moreOpen, setMoreOpen] = useState(false);
  const moreId = useId();
  const browserTesting = workflowKey === BROWSER_TEST_WORKFLOW_KEY;
  const functionalTesting = workflowKey === FUNCTIONAL_TEST_WORKFLOW_KEY;
  const project = projects.find((p) => p.id === projectId);
  const comparing = workflowKey === SYSTEM_COMPARE_WORKFLOW_KEY;
  const [newRef, setNewRef] = useState('');
  const [oldRef, setOldRef] = useState('');
  const [oldProjectId, setOldProjectId] = useState('');
  const [replay, setReplay] = useState<{ projectId: string; choices: ReplayChoice[] }>();
  const hasReplay = project?.replayCommand != null;
  const replayChoices = hasReplay && replay?.projectId === projectId ? replay.choices : [];
  const replaySelection = replayChoices.map(({ selection }) => selection);
  const oldProject = projects.find((p) => p.id !== projectId && p.id === oldProjectId);
  const performanceDiagnosis = workflowKey === PERF_DIAGNOSE_WORKFLOW_KEY;
  const optimizing = workflowKey === PERF_OPTIMIZE_WORKFLOW_KEY;
  const [optimization, setOptimization] = useState<PerformanceOptimizationInput>();
  const attachmentIds = [...new Set([...(material === undefined ? [] : [material.id]), ...prefillIds, ...files.ids])];
  const hasPerformanceCommand = project !== undefined && project.perfCommand !== null;
  const performanceInputMissing = performanceDiagnosis && attachmentIds.length === 0 && !hasPerformanceCommand;
  const functionalSource = useFunctionalTestSource({
    project,
    prefill: {
      moduleSelection: initialFunctionalTest?.moduleSelection,
      compoundSelection: initialFunctionalTest?.compoundSelection,
    },
    enabled: functionalTesting,
  });
  const [selectedCaseIds, setSelectedCaseIds] = useState(initialFunctionalTest?.caseAttachmentIds ?? []);
  const [onFailure, setOnFailure] = useState(initialFunctionalTest?.onFailure);
  const caseAttachments = [
    ...prefillAttachments.filter(canImportCaseAttachment),
    ...files.items.flatMap((item) =>
      item.state === 'ready' && canImportCaseAttachment(item.attachment) ? [item.attachment] : [],
    ),
  ];
  const caseAttachmentIds = caseAttachments.filter(({ id }) => selectedCaseIds.includes(id)).map(({ id }) => id);
  const [approvedFunctionalScope, setApprovedFunctionalScope] = useState<string>();
  const initialScope = initialFunctionalTest ?? initialBrowserTest;
  const [testTarget, setTestTarget] = useState(initialScope?.target ?? '');
  const initialWrites = initialFunctionalTest?.writes ?? [];
  const [testWrites, setTestWrites] = useState(
    initialFunctionalTest === undefined
      ? initialBrowserTest === undefined
        ? ''
        : browserWriteLines(initialBrowserTest)
      : browserWriteLines({
          ...initialFunctionalTest,
          writes: initialWrites.filter(({ serviceId }) => serviceId === undefined),
        }),
  );
  const [serviceWrites, setServiceWrites] = useState<Record<string, string>>(() => {
    const text: Record<string, string> = {};
    for (const { serviceId, method, path } of initialWrites) {
      if (serviceId !== undefined) text[serviceId] = [text[serviceId], `${method} ${path}`].filter(Boolean).join('\n');
    }
    return text;
  });
  const scopedWrites = Object.entries(serviceWrites).flatMap(([serviceId, lines]) =>
    parseBrowserWriteLines(lines).map((rule) => ({ ...rule, serviceId })),
  );
  const [testApproved, setTestApproved] = useState(false);
  const testScope = browserTestScopeSchema.safeParse({
    target: testTarget,
    writes: parseBrowserWriteLines(testWrites),
  });
  const functionalScope = functionalTestScopeSchema.safeParse({
    target: testTarget.trim(),
    ...functionalSource.selection,
    writes: [...parseBrowserWriteLines(testWrites), ...scopedWrites],
    caseAttachmentIds,
    onFailure,
  });
  const validModuleScope =
    functionalSource.valid &&
    (!functionalSource.bound || testTarget.trim().startsWith('/')) &&
    scopedWrites.every(({ serviceId }) => functionalSource.services.some(({ id }) => id === serviceId));
  const functionalApprovalKey = JSON.stringify([
    projectId,
    testTarget,
    testWrites,
    caseAttachmentIds,
    onFailure,
    functionalSource.selection,
    functionalSource.target?.id,
    functionalSource.config?.fingerprint,
    scopedWrites,
  ]);
  const functionalApproved = approvedFunctionalScope === functionalApprovalKey;
  const [taskMode, setTaskMode] = useState<PermissionMode>(PermissionMode.Ask);
  const workflow = workflows.data?.find((w) => w.key === workflowKey);
  // 创建请求发出后，用户可能在等待状态绘制前继续修改表单。记录主动编辑，不依赖按钮的等待状态。
  const [edit, markEdited] = useReducer((n: number) => n + 1, 0);
  const handoff = useTransferFields(transfer, projectId, workflow?.id, (addition) => {
    markEdited();
    setText([text, addition].filter(Boolean).join('\n\n'));
  });
  const overLimit = attachmentIds.length + (handoff.fileCount ?? 0) > ATTACHMENTS_PER_INPUT_MAX;
  const omitted = transfer?.attachments.filter((item) => !attachmentIds.includes(item.id));
  // 直接开始与问助手共用输入框。回执只处理已提交的附件，只有原表单仍在时才跟随任务。
  const navigate = useNavigate();
  const attachments = files.items.length ? files.items : undefined;
  const form = useMemo(
    () => ({ projectId, draftId, workflowKey, templateKey, breakdown, edit, attachments, prefillIds, checklist }),
    [projectId, draftId, workflowKey, templateKey, breakdown, edit, attachments, prefillIds, checklist],
  );
  const activeForm = useRef<typeof form | null>(form);
  useLayoutEffect(() => {
    activeForm.current = form;
    return () => {
      activeForm.current = null;
    };
  }, [form]);
  const task = useStartTask({
    transfer: handoff.selection,
    checkingTarget: !!transfer && !handoff.selection,
    permissionMode: taskMode,
    projectId,
    workflowId: workflow?.id,
    ...(comparing
      ? {
          comparison: {
            newRef: transfer ? (handoff.ref ?? '') : newRef.trim(),
            ...(replaySelection.some(({ oldId, newId }) => oldId === null && newId === null)
              ? { blocked: COMPARISON_REPLAY_COPY.missingTransaction }
              : {}),
            input:
              oldProject === undefined
                ? undefined
                : {
                    oldProjectId: oldProject.id,
                    ...(oldRef.trim() === '' ? {} : { oldRef: oldRef.trim() }),
                    ...(replaySelection.length ? { replay: replaySelection } : {}),
                  },
          },
        }
      : {}),
    requirement: text,
    attachmentIds,
    performanceInputMissing,
    performanceOptimization: optimizing ? optimization : undefined,
    optimizationBlocked: optimizing
      ? !hasPerformanceCommand
        ? PERFORMANCE_COPY.missingCommand
        : optimization === undefined
          ? PERFORMANCE_COPY.missingScope
          : undefined
      : undefined,
    attachmentsBlocked:
      files.blocked ||
      overLimit ||
      prefillAttachments.length !== prefillIds.length ||
      (knowledgeDraft !== undefined && material === undefined),
    requirements: functionalTesting ? [] : checklist,
    browserTest: browserTesting && testApproved && testScope.success ? testScope.data : undefined,
    functionalTest:
      functionalTesting && functionalApproved && validModuleScope && functionalScope.success
        ? functionalScope.data
        : undefined,
    browserTestBlocked:
      (browserTesting && (!testApproved || !testScope.success)) ||
      (functionalTesting && (!functionalApproved || !validModuleScope || !functionalScope.success)),
    onStarted: (task) => {
      files.accepted();
      if (activeForm.current !== form) return;
      if (transfer?.draftKey) clearDraft();
      if (transfer) transfer.started(task);
      else void navigate({ to: ROUTES.task, params: { taskId: task.id } });
      setChecklist([]);
      setOptimization(undefined);
      setReplay(undefined);
      setSelectedCaseIds([]);
      setPrefillIds([]);
      setApprovedFunctionalScope(undefined);
      setTestApproved(false);
    },
  });
  const initiative = useStartInitiative({
    projectId,
    templateKey,
    breakdown,
    allowedWorkflows,
    requirement: text,
    attachmentIds: files.ids,
    attachmentsBlocked: files.blocked,
    onStarted: (initiative) => {
      files.accepted();
      if (activeForm.current === form)
        void navigate({ to: ROUTES.initiative, params: { initiativeId: initiative.id } });
    },
  });
  const selectedAssistantId = conversation === undefined ? assistantProjectId : conversation.projectId;
  const attachmentProject =
    workflowKey !== undefined || templateKey !== undefined || breakdown
      ? project
      : projects.find((p) => p.id === selectedAssistantId);
  const pickers = useAttachmentPickers(
    files,
    attachmentProject === undefined || (workflowKey === undefined && conversation?.workspace)
      ? undefined
      : { projectId: attachmentProject.id, refName: 'HEAD' },
  );
  // A base branch belongs to the project it was picked in.
  const changeProject = (id: string) => {
    task.setOptions({ ...task.options, baseBranch: null });
    setOptimization(undefined);
    setNewRef('');
    if (id === oldProjectId) {
      setOldProjectId('');
      setOldRef('');
    }
    setTestApproved(false);
    setApprovedFunctionalScope(undefined);
    functionalSource.reset();
    setServiceWrites({});
    onProjectChange(id);
  };
  const shown = workflows.data;
  const template = templates.data?.find((t) => t.key === templateKey);
  // An initiative is started from a template or by the AI's breakdown.
  const initiativeMode = template !== undefined || breakdown;
  const startBlocked = files.submitting ? undefined : initiativeMode ? initiative.blocked : task.blocked;
  // What the box starts besides asking: a task with a workflow, or an initiative.
  const mode =
    workflow !== undefined
      ? { start: C.startTask(workflow.name), icon: workflowIcon(workflow.key), description: workflow.description }
      : breakdown
        ? {
            start: INITIATIVES_COPY.startBreakdown,
            icon: 'sparkle' as const,
            description: INITIATIVES_COPY.aiBreakdownDescription,
          }
        : template !== undefined
          ? {
              start: INITIATIVES_COPY.startTemplate(template.name),
              icon: 'split' as const,
              description: `${templateChain(template, workflows.data ?? [])} · ${template.description}`,
            }
          : undefined;
  const busy = conversation?.busy === true;
  const citations = useComposerReferences(input, conversation, files, mode === undefined && !knowledgeDraft);
  const message = text.trim() || citations.fallback;
  const submission = composerSubmission(input, files, skillIds, clearDraft, clearSkills);
  const addItems: AddMenuItem[] = [
    { label: ATTACHMENTS_COPY.menuUpload, icon: 'paperclip', onSelect: pickers.pickFile },
  ];
  if (pickers.pickProjectFile !== undefined)
    addItems.push({ label: ATTACHMENTS_COPY.menuProjectFile, icon: 'folder', onSelect: pickers.pickProjectFile });
  const toggleFlows = (opener: HTMLButtonElement) => {
    setExamples(undefined);
    flowsOpener.current = opener;
    setFlowsOpen((open) => !open);
  };

  // ⌘J and the top bar's assistant button bring the user here on the home page (D112).
  useEffect(() => {
    if (focusSeq > 0) input.current?.focus();
  }, [focusSeq]);

  const send = () => {
    if (workflow !== undefined) task.start();
    else if (initiativeMode) initiative.start();
    else if (
      workflowKey === undefined &&
      templateKey === undefined &&
      knowledgeDraft === undefined &&
      message &&
      !busy &&
      !ask.isPending &&
      !model.pending &&
      !files.blocked
    ) {
      ask.ask(message, submission);
    }
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    send();
  };
  const slash = useWorkspaceInput(
    input,
    text,
    setText,
    skillIds,
    setSkillIds,
    mode === undefined,
    conversation,
    selectedAssistantId,
    submission,
    model.ref,
    pickers.pickFile,
    development,
    files.addProjectFile,
  );
  const welcome = !docked && mode === undefined && !transfer && knowledgeDraft === undefined;
  const suggest = welcome || (conversation && !conversation.busy && !conversation.usage.latest && mode === undefined);
  if (mode === undefined) {
    addItems.push({ label: C.startNow, icon: 'flow', divider: true, onSelect: toggleFlows }, slash.workspace);
    if (suggest)
      addItems.push({
        label: C.tryAsking,
        icon: 'message',
        onSelect: (trigger) => {
          setFlowsOpen(false);
          setExamples(trigger);
        },
      });
    addItems.push(...context.items, ...slash.items);
  }
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (slash.keyDown(e)) return;
    if (e.key === 'Enter' && !e.shiftKey && !e.altKey && (mode === undefined || e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      send();
    }
  };

  const body = (
    <div className={styles.composerArea} data-docked={docked || undefined} data-welcome={welcome || undefined}>
      {welcome && (
        <HomeWelcome conversation={undefined} projectId={assistantProjectId} text={text}>
          <div className={styles.project}>
            <ConversationProjectSelect
              value={assistantProjectId}
              projects={projects}
              onChange={onAssistantProjectChange}
            />
          </div>
        </HomeWelcome>
      )}
      <form
        ref={model.formRef}
        className={styles.box}
        data-mode={mode === undefined ? 'ask' : 'task'}
        onSubmit={submit}
        onChangeCapture={mode ? markEdited : undefined}
        {...citations.drop}
      >
        {citations.feedback}
        <OpencodeRecoveryBanner />
        {mode !== undefined && (
          <div className={styles.modeHead}>
            <div className={styles.modeRow}>
              <span className={styles.modeTag}>
                <button
                  type="button"
                  className={styles.modeName}
                  aria-label={`${C.changeWorkflow} · ${mode.start}`}
                  aria-expanded={flowsOpen}
                  aria-controls={flowsId}
                  onClick={(e) => toggleFlows(e.currentTarget)}
                >
                  <Icon name={mode.icon} size="sm" />
                  {mode.start}
                  <span className={styles.flowsChevron} aria-hidden="true">
                    <Icon name="chevDown" size="sm" />
                  </span>
                </button>
                {knowledgeDraft === undefined && !transfer && (
                  <button
                    type="button"
                    className={styles.modeClear}
                    aria-label={C.askInstead}
                    onClick={() => {
                      setWorkflowKey(undefined);
                      setTemplateKey(undefined);
                      setBreakdown(false);
                    }}
                  >
                    <Icon name="x" size="sm" />
                  </button>
                )}
              </span>
              {/* The task's project, always shown: the base branch and the batch / schedule links depend on it. */}
              <ProjectPicker
                projects={projects}
                value={projectId}
                disabled={knowledgeDraft !== undefined || transfer?.conversation?.projectId != null}
                label={comparing ? COMPARISON_COPY.newSystem : undefined}
                onChange={changeProject}
              />
            </div>
            <span className={styles.modeDescription}>{mode.description}</span>
            {comparing && (
              <div className="col">
                {!transfer && (
                  <label className="col">
                    {COMPARISON_COPY.newRef}
                    <input
                      className="input mono"
                      value={newRef}
                      onChange={(event) => setNewRef(event.target.value)}
                      placeholder={project === undefined ? undefined : COMPARISON_COPY.refHint(project.defaultBranch)}
                    />
                  </label>
                )}
                <ProjectPicker
                  projects={projects.filter((p) => p.id !== projectId)}
                  value={oldProject?.id ?? ''}
                  label={COMPARISON_COPY.oldSystem}
                  onChange={(id) => {
                    setOldProjectId(id);
                    setOldRef('');
                  }}
                />
                {oldProject !== undefined && (
                  <label className="col">
                    {COMPARISON_COPY.oldRef}
                    <input
                      className="input mono"
                      value={oldRef}
                      onChange={(event) => setOldRef(event.target.value)}
                      placeholder={COMPARISON_COPY.refHint(oldProject.defaultBranch)}
                    />
                  </label>
                )}
              </div>
            )}
            {project !== undefined && workflow !== undefined && (
              <WorkflowSkillSummary projectId={project.id} workflowKey={workflow.key} />
            )}
          </div>
        )}
        {handoff.fields?.(task.create.reset)}
        {slash.panel}
        <div className={styles.actions}>{slash.controls}</div>
        {changeMode.isError && <ErrorState error={changeMode.error} />}
        {mode === undefined && model.notice}
        {mode === undefined && <WorkingEnvironment conversation={conversation} projects={projects} />}
        <textarea
          {...slash.props}
          ref={input}
          className={styles.input}
          rows={mode === undefined ? 2 : 3}
          aria-label={mode === undefined ? C.inputLabel : HOME_TASK_COPY.requirement}
          placeholder={
            mode !== undefined
              ? HOME_TASK_COPY.requirementPlaceholder
              : citations.fallback || (docked ? C.conversationPlaceholder : C.placeholder)
          }
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            slash.sync(e.currentTarget);
          }}
          onKeyDown={onKeyDown}
          onPaste={pasteFilesInto(files)}
        />
        {comparing &&
          project !== undefined &&
          (hasReplay ? (
            <ComparisonReplayFields
              key={project.id}
              projectId={project.id}
              picked={replayChoices}
              onChange={(choices) => setReplay({ projectId: project.id, choices })}
            />
          ) : (
            <p className="hint">{COMPARISON_REPLAY_COPY.configure}</p>
          ))}
        {optimizing && (
          <PerformanceOptimizationFields key={projectId} projectId={projectId} onChange={setOptimization} />
        )}
        {performanceDiagnosis && !performanceInputMissing && (
          <p className="hint">
            {attachmentIds.length > 0
              ? PERFORMANCE_COPY.attachmentSource
              : project !== undefined &&
                project.perfCommand !== null &&
                PERFORMANCE_COPY.commandSource(project.perfCommand)}
          </p>
        )}
        {knowledgeDraft !== undefined && (
          <div className="col">
            <div className="row wrap">
              <span className="label grow">{KNOWLEDGE_COPY.taskMaterial}</span>
              <Button size="sm" variant="ghost" onClick={knowledgeDraft.dismiss}>
                {KNOWLEDGE_COPY.removeMaterial}
              </Button>
            </div>
            {material !== undefined && <SentAttachments attachments={[material]} />}
            {material !== undefined && project === undefined && (
              <p className="hint">{KNOWLEDGE_COPY.materialProjectGone}</p>
            )}
            {knowledgeDraft.loading && <p className="hint">{COMMON_COPY.loading}</p>}
            {!knowledgeDraft.loading && material === undefined && (
              <p className="hint">{KNOWLEDGE_COPY.invalidMaterial}</p>
            )}
            {knowledgeDraft.error != null && <ErrorState error={knowledgeDraft.error} onRetry={knowledgeDraft.retry} />}
          </div>
        )}
        {conversation?.excelProgress && (
          <span className="hint" role="status">
            {EXCEL_COPY.progress(conversation.excelProgress)}
          </span>
        )}
        <AttachmentList draft={files} />
        {overLimit && <p role="alert">{ATTACHMENTS_COPY.tooMany}</p>}
        {omitted && omitted.length > 0 && (
          <details>
            <summary>
              {TRANSFER_COPY.files} · {omitted.length}
            </summary>
            {omitted.map(({ id, name }) => (
              <Button size="sm" key={id} onClick={() => setPrefillIds([...prefillIds, id])}>
                {TRANSFER_COPY.include(name)}
              </Button>
            ))}
          </details>
        )}
        {prefillIds.length > 0 && (
          <div className="col">
            <SentAttachments attachments={prefillAttachments} />
            {prefill.map((attachment, index) => {
              const id = prefillIds[index];
              return id === undefined ? null : (
                <div key={id} className="row wrap">
                  {attachment.isPending && <span className="hint">{COMMON_COPY.loading}</span>}
                  {attachment.isError && <ErrorState error={attachment.error} />}
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => setPrefillIds((items) => items.filter((item) => item !== id))}
                  >
                    {FUNCTIONAL_TEST_COPY.removeAttachment(attachment.data?.name ?? id)}
                  </Button>
                </div>
              );
            })}
          </div>
        )}
        {browserTesting && (
          <fieldset className="col">
            <legend>{workflow?.name}</legend>
            <label className="col">
              {BROWSER_TEST_COPY.target}
              <input
                className="input"
                value={testTarget}
                placeholder={BROWSER_TEST_COPY.targetPlaceholder}
                onChange={(event) => {
                  setTestTarget(event.target.value);
                  setTestApproved(false);
                }}
              />
            </label>
            <label className="col">
              {BROWSER_TEST_COPY.writes}
              <textarea
                className="input mono"
                rows={2}
                value={testWrites}
                placeholder={BROWSER_TEST_COPY.writesPlaceholder}
                onChange={(event) => {
                  setTestWrites(event.target.value);
                  setTestApproved(false);
                }}
              />
              <span className="hint">{BROWSER_TEST_COPY.writesHint}</span>
            </label>
            <label>
              <input
                type="checkbox"
                checked={testApproved}
                disabled={!testScope.success}
                onChange={(event) => setTestApproved(event.target.checked)}
              />
              {BROWSER_TEST_COPY.approved}
            </label>
          </fieldset>
        )}
        {functionalTesting && (
          <FunctionalTestSource
            source={{
              ...functionalSource,
              chooseTarget: (id) => {
                functionalSource.chooseTarget(id);
                setApprovedFunctionalScope(undefined);
              },
              choose: (key) => {
                functionalSource.choose(key);
                setServiceWrites({});
                setApprovedFunctionalScope(undefined);
                if (key !== '' && testTarget.trim() === '') setTestTarget('/');
              },
            }}
          />
        )}
        {functionalTesting && (
          <FunctionalTestFields
            target={testTarget}
            writes={testWrites}
            services={functionalSource.services}
            serviceWrites={serviceWrites}
            onServiceWritesChange={(id, value) => setServiceWrites((before) => ({ ...before, [id]: value }))}
            attachments={caseAttachments}
            caseIds={caseAttachmentIds}
            onFailure={onFailure}
            approved={functionalApproved}
            valid={validModuleScope && functionalScope.success}
            onTargetChange={(value) => {
              setTestTarget(value);
              setApprovedFunctionalScope(undefined);
            }}
            onWritesChange={(value) => {
              setTestWrites(value);
              setApprovedFunctionalScope(undefined);
            }}
            onCaseChange={(id, checked) => {
              setSelectedCaseIds((ids) => (checked ? [...ids, id] : ids.filter((item) => item !== id)));
              setApprovedFunctionalScope(undefined);
            }}
            onFailureChange={(value) => {
              setOnFailure(value);
              setApprovedFunctionalScope(undefined);
            }}
            onApprovalChange={(value) => setApprovedFunctionalScope(value ? functionalApprovalKey : undefined)}
          />
        )}
        {workflow !== undefined && (
          <div className={styles.taskTools}>
            {!functionalTesting && <ChecklistField drafts={checklist} onChange={setChecklist} />}
            {project !== undefined && (
              <button
                type="button"
                className={styles.optionsToggle}
                aria-expanded={moreOpen}
                aria-controls={moreOpen ? moreId : undefined}
                onClick={() => setMoreOpen((open) => !open)}
              >
                <Icon name="sliders" size="sm" />
                {HOME_TASK_COPY.moreOptions}
                <span className={styles.flowsChevron}>
                  <Icon name="chevDown" size="sm" />
                </span>
              </button>
            )}
          </div>
        )}
        {breakdown && (
          <AllowedWorkflowsField
            workflows={workflows.data ?? []}
            value={allowedWorkflows}
            onChange={setAllowedWorkflows}
          />
        )}
        {workflow !== undefined && project !== undefined && moreOpen && (
          <MoreOptionsFields
            id={moreId}
            project={project}
            showBranch={!comparing}
            branchLabel={transfer ? TRANSFER_COPY.destination : undefined}
            value={task.options}
            onChange={(options) => {
              if (options.baseBranch !== task.options.baseBranch) setApprovedFunctionalScope(undefined);
              task.setOptions(options);
            }}
            confirmPlan={task.confirmPlan}
            onConfirmPlanChange={task.setConfirmPlan}
          />
        )}
        {shown !== undefined && (
          <WorkflowPicker
            id={flowsId}
            open={flowsOpen}
            workflows={shown}
            allowInitiatives={knowledgeDraft === undefined && !transfer}
            templates={knowledgeDraft === undefined && !transfer ? (templates.data ?? []) : []}
            picked={workflowKey}
            pickedTemplate={templateKey}
            pickedBreakdown={breakdown}
            opener={flowsOpener}
            onPick={(key) => {
              if (key !== workflowKey) setOptimization(undefined);
              setWorkflowKey(key);
              setTestApproved(false);
              setApprovedFunctionalScope(undefined);
              setTemplateKey(undefined);
              setBreakdown(false);
              setFlowsOpen(false);
              input.current?.focus();
            }}
            onPickTemplate={(key) => {
              setTemplateKey(key);
              setWorkflowKey(undefined);
              setBreakdown(false);
              setFlowsOpen(false);
              input.current?.focus();
            }}
            onPickBreakdown={() => {
              setBreakdown(true);
              setTemplateKey(undefined);
              setWorkflowKey(undefined);
              setFlowsOpen(false);
              input.current?.focus();
            }}
            onClose={() => setFlowsOpen(false)}
          />
        )}
        {suggest && examples && (
          <fieldset
            className={styles.suggestions}
            aria-label={C.tryAsking}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.preventDefault();
                closeExamples();
              }
            }}
          >
            {C.suggestions.map((text, index) => (
              <button
                key={text}
                ref={index === 0 ? firstExample : undefined}
                type="button"
                className={styles.suggestion}
                disabled={ask.isPending}
                onClick={() => {
                  closeExamples();
                  ask.ask(text);
                }}
              >
                {text}
              </button>
            ))}
            <IconButton icon="x" label={COMMON_COPY.close} onClick={closeExamples} />
          </fieldset>
        )}
        <div className={styles.boxFoot}>
          <AddMenu items={addItems} onOpen={context.capture} />

          {!initiativeMode && (
            <PermissionPicker
              agentRole={mode === undefined ? conversation?.agent?.role : undefined}
              scope={mode !== undefined ? 'task' : 'conversation'}
              value={mode === undefined ? chatMode : taskMode}
              disabled={changeMode.isPending}
              onChange={(permissionMode) => {
                if (mode !== undefined) setTaskMode(permissionMode);
                else if (conversation) changeMode.mutate({ id: conversation.id, permissionMode });
                else setDraftMode(permissionMode);
              }}
            />
          )}
          {initiativeMode ? (
            <>
              <label className="check">
                <input
                  type="checkbox"
                  checked={initiative.confirmItemPlans}
                  onChange={(e) => initiative.setConfirmItemPlans(e.target.checked)}
                />
                <span>{INITIATIVES_COPY.confirmItemPlans}</span>
              </label>
              {template !== undefined && (
                <label className="check">
                  <input
                    type="checkbox"
                    checked={initiative.review}
                    onChange={(e) => initiative.setReview(e.target.checked)}
                  />
                  <span>{INITIATIVES_COPY.review}</span>
                </label>
              )}
              <span className="grow" />
              {startBlocked !== undefined && (
                <span id="start-blocked" className={styles.hint}>
                  {startBlocked}
                </span>
              )}
            </>
          ) : workflow === undefined ? (
            <>
              <span className="grow" />
              {conversation?.usage.latest && conversation.usage.recordedFrom !== null ? (
                <UsageButton conversationId={conversation.id} usage={conversation.usage} />
              ) : (
                <EmptyUsage />
              )}
              {model.picker}
            </>
          ) : (
            <>
              {/* Fixed workflows can run on several targets at once (20 §2) and on a schedule (22 §7). */}
              {!transfer && canRunInBatchOrSchedule(workflow) && knowledgeDraft === undefined && (
                <>
                  <Link
                    to={ROUTES.batchNew}
                    search={{ projectId, workflow: workflow.key }}
                    className={styles.modeLink}
                    aria-label={BATCHES_COPY.batchOf(workflow.name)}
                  >
                    {C.batch}
                  </Link>
                  <Link
                    to={ROUTES.scheduleNew}
                    search={{ projectId, workflow: workflow.key }}
                    className={styles.modeLink}
                    aria-label={SCHEDULES_COPY.scheduleOf(workflow.name)}
                  >
                    {C.schedule}
                  </Link>
                </>
              )}
              <span className="grow" />
              {startBlocked !== undefined && (
                <span id="start-blocked" className={styles.hint}>
                  {startBlocked}
                </span>
              )}
              <Button
                size="sm"
                pending={task.create.isPending}
                disabled={!task.canStart}
                onClick={() => task.start(true)}
              >
                {HOME_TASK_COPY.saveDraft}
              </Button>
            </>
          )}
          {initiativeMode ? (
            <Button
              type="submit"
              size="sm"
              variant="primary"
              icon="sparkle"
              pending={initiative.create.isPending}
              disabled={!initiative.canStart}
              aria-describedby={startBlocked === undefined ? undefined : 'start-blocked'}
            >
              {HOME_TASK_COPY.start}
              <span className="kbd">
                {MOD_KEY}
                {HOME_TASK_COPY.startShortcut}
              </span>
            </Button>
          ) : workflow !== undefined ? (
            <Button
              type="submit"
              size="sm"
              variant="primary"
              icon="sparkle"
              pending={task.create.isPending}
              disabled={!task.canStart}
              aria-describedby={startBlocked === undefined ? undefined : 'start-blocked'}
            >
              {HOME_TASK_COPY.start}
              <span className="kbd">
                {MOD_KEY}
                {HOME_TASK_COPY.startShortcut}
              </span>
            </Button>
          ) : busy && conversation !== undefined ? (
            <button
              type="button"
              className={styles.send}
              data-variant="stop"
              aria-label={ASSISTANT_COPY.stop}
              title={ASSISTANT_COPY.stop}
              disabled={abort.isPending}
              onClick={() => abort.mutate(conversation.id)}
            >
              <Icon name="stop" size="sm" />
            </button>
          ) : (
            <button
              type="submit"
              className={styles.send}
              aria-label={C.send}
              title={ASSISTANT_COPY.sendHint}
              disabled={!message || ask.isPending || model.pending || files.blocked || knowledgeDraft !== undefined}
            >
              {ask.isPending ? <span className="spin" aria-hidden="true" /> : <Icon name="arrowUp" size="sm" />}
            </button>
          )}
        </div>
        {task.create.isError && (
          <ErrorState error={task.create.error} message={transferChangeMessage(task.create.error)} />
        )}
        {initiative.create.isError && <ErrorState error={initiative.create.error} />}
        {ask.error !== null && <SendError error={ask.error} conversation={conversation} draft={text} />}
        {pickers.elements}
        {context.elements}
      </form>
      {workflows.isError && <ErrorState error={workflows.error} onRetry={() => void workflows.refetch()} />}
    </div>
  );
  return (
    <>
      {!docked && !transfer && (
        <section className={styles.header} data-window-bar aria-label={TABS_COPY.toolbar}>
          <SidebarToggle />
          <h1 className="grow">{C.newConversation}</h1>
          {welcome && (
            <Button icon="users" size="sm" variant="ghost" onClick={slash.start}>
              {TABS_COPY.collaboration}
            </Button>
          )}
          <Link
            to={ROUTES.browser}
            className="icon-btn"
            aria-label={WORKBENCH_COPY.browser}
            title={WORKBENCH_COPY.browser}
          >
            <Icon name="browser" />
          </Link>
        </section>
      )}
      {body}
    </>
  );
}
