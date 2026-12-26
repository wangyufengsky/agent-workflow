import { z } from 'zod';
import { FUNCTIONAL_TEST_WRITES_MAX } from '../../constants/limits.ts';
import { AssistantForm, AssistantPage } from '../../enums/assistant.ts';
import { deckExportFormatSchema } from '../../enums/deck.ts';
import { runtimeStatusSchema } from '../../enums/system.ts';
import { createBatchOp } from '../../operations/batches.ts';
import { createDbConnectionOp, updateDbConnectionOp } from '../../operations/databases.ts';
import { updateSlideOp } from '../../operations/decks.ts';
import { assistantInputSchema, type OperationContract } from '../../operations/define.ts';
import { createInitiativeOp, getInitiativeOp } from '../../operations/initiatives.ts';
import { createProjectOp, setProjectHostingOp } from '../../operations/projects.ts';
import { createScheduleOp } from '../../operations/schedules.ts';
import { createSkillOp } from '../../operations/skills.ts';
import { createTaskOp, getPlanOp } from '../../operations/tasks.ts';
import { saveWorkbenchReportDraftOp } from '../../operations/workbench.ts';
import { assistantPageRefSchema } from '../api/assistant.ts';
import { developmentDeliverySchema, openDevelopmentConversationSchema } from '../api/assistant-development.ts';
import { readWebsiteRequestSchema } from '../api/browser.ts';
import { deckSlideRefSchema } from '../api/decks.ts';
import { slideContentSchema, slideNotesSchema } from '../deck/slide.ts';
import { browserScreenshotInputSchema } from './browser.ts';

// 仅助手入口拒绝写错的目标字段，防止它们被当成缺省值而切到默认服务。HTTP 保留原有兼容行为。
const functionalTest = createTaskOp.input.shape.functionalTest.unwrap();
const { moduleSelection, compoundSelection, writes } = functionalTest.shape;

/** 主会话可由功能测试范围选择工作流，审批档位来自当前会话。 */
export const assistantTaskInputSchema = createTaskOp.input
  .omit({ permissionMode: true })
  .partial({ workflowId: true })
  .extend({
    functionalTest: functionalTest
      .extend({
        moduleSelection: moduleSelection.unwrap().strict().optional(),
        compoundSelection: compoundSelection.unwrap().strict().optional(),
        writes: z.array(writes.element.strict()).max(FUNCTIONAL_TEST_WRITES_MAX),
      })
      .strict()
      .optional(),
  })
  .strict();

/** 正式工作的默认项目在读取基准前补齐。没有工作树选择，HTTP 仍要显式传项目。 */
export const assistantProjectStarts = [createTaskOp, createBatchOp, createInitiativeOp, createScheduleOp] as const;

// 主助手提出整页措辞供确认，需同时给出全部内容与讲稿。
export const assistantSlideInputSchema = deckSlideRefSchema
  .extend({
    content: slideContentSchema,
    notes: slideNotesSchema,
  })
  .strict();

export function assistantOperationInput(contract: OperationContract) {
  if (contract.id === updateSlideOp.id) return assistantSlideInputSchema;
  if (contract.id === saveWorkbenchReportDraftOp.id)
    return assistantInputSchema(contract).required({ evidenceKeys: true });
  const input: z.ZodObject =
    contract.id === createTaskOp.id ? assistantTaskInputSchema : assistantInputSchema(contract);
  const start = assistantProjectStarts.find((op) => op.id === contract.id);
  if (!start) return input;
  return input.extend({
    projectId: start.input.shape.projectId
      .optional()
      .describe('Omit in a project conversation. Otherwise copy the exact AW project ID from projects_list.'),
  });
}

/** `get_current_time` (15 §3): the user's local time, so the model can answer「明天几号」without guessing. */
export const getCurrentTimeInputSchema = z.object({});

export const suggestDevelopmentInputSchema = z.object({
  requirement: z.string().trim().min(1),
  recommendation: z.enum(['direct', 'task']),
  projectId: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe('Only if the user named a project in an unbound chat. Exact project name or ID.'),
  workspace: openDevelopmentConversationSchema.shape.kind
    .optional()
    .describe('Omit for automatic choice. Direct means current directory, isolated means new worktree.'),
  branch: openDevelopmentConversationSchema.shape.branch.describe(
    'New branch name only if requested. Never the existing branch.',
  ),
  ref: openDevelopmentConversationSchema.shape.ref.describe('Explicit existing base ref for a new worktree.'),
  delivery: developmentDeliverySchema
    .optional()
    .describe(
      'Omit for local edits. Only include Git steps explicitly requested by the user. Merge requires a target.',
    ),
  reason: z.string().trim().min(1),
});
export type DevelopmentSuggestion = z.infer<typeof suggestDevelopmentInputSchema>;
export const developmentProposalSchema = openDevelopmentConversationSchema
  .pick({
    projectId: true,
    kind: true,
    branch: true,
    ref: true,
  })
  .extend({
    projectName: z.string(),
    directory: z.string(),
    currentBranch: z.string().nullable(),
    commit: z.string().nullable(),
    dirty: z.boolean(),
    requirement: z.string().min(1),
    delivery: developmentDeliverySchema,
  });
export type DevelopmentProposal = z.infer<typeof developmentProposalSchema>;

/** 历史回执可能被截断。界面展示与服务端确认只认完整的实际方案。 */
export function readDevelopmentProposal(output: string | undefined) {
  if (!output) return;
  try {
    return z.object({ proposal: developmentProposalSchema }).safeParse(JSON.parse(output)).data?.proposal;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return;
  }
}

export const getCurrentTimeOutputSchema = z.object({
  /** ISO 8601 with the local offset, e.g. `2026-10-21T14:03:00+08:00`. */
  now: z.string(),
  /** Local calendar date `YYYY-MM-DD`. */
  date: z.string(),
  /** English weekday name. */
  weekday: z.string(),
  /** IANA time zone, e.g. `Asia/Shanghai`. */
  timeZone: z.string(),
  /** `+08:00` */
  utcOffset: z.string(),
});
export type GetCurrentTimeOutput = z.infer<typeof getCurrentTimeOutputSchema>;

/** `get_app_status` (15 §3). */
export const getAppStatusInputSchema = z.object({});
export const getAppStatusOutputSchema = z.object({
  runtime: runtimeStatusSchema,
  projects: z.number(),
  /** Tasks not in a final state. */
  activeTasks: z.number(),
  /** Open「需要你处理」items that hold something up; results waiting to be merged are not counted (D119). */
  blockingInbox: z.number(),
});
export type GetAppStatusOutput = z.infer<typeof getAppStatusOutputSchema>;

/** 在内置浏览器中打开、新建或切换 http(s) 页签；拒绝 URL 内嵌凭据。 */
export const openBrowserInputSchema = z
  .strictObject({
    url: readWebsiteRequestSchema.shape.url.optional().describe('http(s) URL to open or navigate to'),
    tabId: z.string().min(1).optional().describe('Existing built-in browser tabId from browser_tabs to switch to'),
    newTab: z.boolean().optional().describe('Open a new tab instead of reusing the current tab'),
  })
  .refine((input) => input.url !== undefined || input.tabId !== undefined, {
    message: 'Provide url or tabId',
  });

/** 当前用户预览或内置浏览器页签由后端自动解析，模型不能用参数自行挑选页签。 */
export const readBrowserInputSchema = z.strictObject({});

/** 截取当前预览或内置浏览器画面（支持整页或单元素），以 MCP 图像返回供视觉模型直接查看。 */
export const screenshotBrowserInputSchema = browserScreenshotInputSchema;

/** 列出当前已打开的内置浏览器页签及当前会话连接状态。 */
export const browserTabsInputSchema = z.strictObject({});

/** desktop 只是消息来源，主窗口不能导航成桌宠窗口。 */
export const openPageInputSchema = assistantPageRefSchema.safeExtend({
  page: z.enum(Object.values(AssistantPage).filter((page) => page !== AssistantPage.Desktop)),
});
export const openedOutputSchema = z.object({ opened: z.literal(true) });

/** The operation each form submits; its credential fields are typed by the user, never prefilled (D28). */
export const ASSISTANT_FORM_OPERATION = {
  [AssistantForm.CreateSkill]: createSkillOp,
  [AssistantForm.StartTask]: createTaskOp,
  [AssistantForm.WorkflowFromPlan]: getPlanOp,
  [AssistantForm.TemplateFromInitiative]: getInitiativeOp,
  [AssistantForm.AddProject]: createProjectOp,
  [AssistantForm.ProjectHosting]: setProjectHostingOp,
  [AssistantForm.AddDbConnection]: createDbConnectionOp,
  [AssistantForm.EditDbConnection]: updateDbConnectionOp,
} as const satisfies Record<AssistantForm, OperationContract>;

const formInput = <F extends AssistantForm>(form: F) =>
  z.object({ form: z.literal(form), values: assistantInputSchema(ASSISTANT_FORM_OPERATION[form]).partial() });

/** `open_form`: any non-secret field may be prefilled; a credential field is rejected as unknown. */
export const openFormInputSchema = z.discriminatedUnion('form', [
  formInput(AssistantForm.StartTask),
  z.object({ form: z.literal(AssistantForm.CreateSkill), values: createSkillOp.input.strict() }),
  z.object({ form: z.literal(AssistantForm.WorkflowFromPlan), values: getPlanOp.input }),
  z.object({ form: z.literal(AssistantForm.TemplateFromInitiative), values: getInitiativeOp.input }),
  formInput(AssistantForm.AddProject),
  formInput(AssistantForm.ProjectHosting),
  formInput(AssistantForm.AddDbConnection),
  formInput(AssistantForm.EditDbConnection),
]);
export type OpenFormInput = { form: AssistantForm; values: Record<string, unknown> };

/** `list_files`: what the assistant wrote in this conversation's files directory. */
export const listFilesInputSchema = z.object({});
export const listFilesOutputSchema = z.object({
  files: z.array(z.object({ path: z.string(), size: z.number(), modifiedAt: z.number() })),
});

/** `reveal_file`: `path` relative to the conversation's files directory. */
export const revealFileInputSchema = z.object({ path: z.string().min(1) });
export const revealedOutputSchema = z.object({ revealed: z.literal(true) });

/** `export_deck`: a finished PPT, saved where the user chooses. */
export const exportDeckInputSchema = z.object({ deckId: z.string().min(1), format: deckExportFormatSchema });
export const exportingOutputSchema = z.object({ exporting: z.literal(true) });

/**
 * What a write or critical operation tool returns while its call waits for the user (15 §4); the panel shows the
 * confirmation card in place of the call.
 */
export const needsConfirmationOutputSchema = z.object({
  status: z.literal('needs_confirmation'),
  confirmation_id: z.string(),
  instruction: z.string(),
});
export type NeedsConfirmationOutput = z.infer<typeof needsConfirmationOutputSchema>;
