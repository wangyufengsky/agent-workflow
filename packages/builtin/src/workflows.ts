import {
  type Acceptance,
  AcceptanceCheckKind,
  ARTIFACT_WORKFLOW_KEY,
  BROWSER_TEST_WORKFLOW_KEY,
  CODE_REVIEW_WORKFLOW_KEY,
  COMPARISON_REPLAY_STEP,
  ComparisonStep,
  DESIGN_PROPOSAL_WORKFLOW_KEY,
  FRONTEND_WORKFLOW_KEY,
  FUNCTIONAL_TEST_WORKFLOW_KEY,
  PERF_BASELINE_NODE_KEY,
  PERF_DIAGNOSE_WORKFLOW_KEY,
  PERF_OPTIMIZE_WORKFLOW_KEY,
  PERF_VERIFY_NODE_KEY,
  PROJECT_CHECK_PLACEHOLDER,
  REPOSITORY_DOCUMENT_NODE_KEY,
  REPOSITORY_DOCUMENT_WORKFLOW,
  RequiredStepPosition,
  SECURITY_REVIEW_WORKFLOW_KEY,
  SYSTEM_COMPARE_WORKFLOW_KEY,
  TASK_CODE_REVIEW_NODE_KEY,
  VERSION_REVIEW_WORKFLOW_KEY,
  type WorkflowDefinition,
  WorkflowDeliverable,
  WorkflowPlanning,
} from '@aw/shared';
import { createFunctionalTestTemplate } from './functional-testing.ts';
import { BuiltinRoleKey } from './roles.ts';
import { SkillName } from './skills.ts';

/** Built-in workflow (13 §3); an AI-planned workflow's planner guidance is `prompts/workflows/<key>.md`. */
export type BuiltinWorkflow = {
  key: string;
  name: string;
  description: string;
  planning: WorkflowPlanning;
  deliverable: WorkflowDeliverable;
  definition: Omit<WorkflowDefinition, 'plannerGuidance'>;
};

export const BuiltinWorkflowKey = {
  Feature: 'feature',
  Frontend: FRONTEND_WORKFLOW_KEY,
  Artifact: ARTIFACT_WORKFLOW_KEY,
  Bugfix: 'bugfix',
  UnitTests: 'unit_tests',
  BrowserTest: BROWSER_TEST_WORKFLOW_KEY,
  FunctionalTest: FUNCTIONAL_TEST_WORKFLOW_KEY,
  CodeReview: CODE_REVIEW_WORKFLOW_KEY,
  SystemCompare: SYSTEM_COMPARE_WORKFLOW_KEY,
  PerformanceDiagnosis: PERF_DIAGNOSE_WORKFLOW_KEY,
  PerformanceOptimization: PERF_OPTIMIZE_WORKFLOW_KEY,
  Refactor: 'refactor',
  VersionReview: VERSION_REVIEW_WORKFLOW_KEY,
  SecurityReview: SECURITY_REVIEW_WORKFLOW_KEY,
  Cleanup: 'cleanup',
  DesignProposal: DESIGN_PROPOSAL_WORKFLOW_KEY,
  DetailedDesign: REPOSITORY_DOCUMENT_WORKFLOW.DetailedDesign,
  Breakdown: REPOSITORY_DOCUMENT_WORKFLOW.Breakdown,
} as const;

const projectCheck = { kind: AcceptanceCheckKind.Command, command: PROJECT_CHECK_PLACEHOLDER } as const;
const aiReview = (focus: string) => ({ kind: AcceptanceCheckKind.AiReview, focus }) as const;
/** The project's key pages at the default viewports; dropped when the project has no preview (29 §7.1). */
const pageCheck = { kind: AcceptanceCheckKind.Browser } as const;
const checked: Acceptance = { checks: [projectCheck], manual: false };
const unchecked: Acceptance = { checks: [], manual: false };
const noCheckpoints = { confirm_plan: false, accept_each_node: false };

const finalVerify = (instructions: string, focus: string) => ({
  key: 'final_verify',
  title: '整体验证',
  roleKey: BuiltinRoleKey.Developer,
  instructions,
  dependsOn: [],
  acceptance: { checks: [projectCheck, pageCheck, aiReview(focus)], manual: false },
  position: RequiredStepPosition.Last,
});

const reviewReading = `读取任务上下文后，用 skill 工具加载 ${SkillName.CodeReview}，按本步范围审查。用 read（filePath、offset、limit）核对具体代码段。按本步 agent-workflow_get_submission_guide 的约定交付。未开放 code_review 时只提交 summary，写明完整结论。允许 code_review 时，每确认一处问题用 agent-workflow_report_progress 提交完整 scope 和截至当前的 findings（含行号），最后用 agent-workflow_submit_result 提交完整 code_review 和 summary。`;

/** A read-only workflow of one reviewer step whose report is the task's result. */
const reportOnly = (key: string, title: string, instructions: string) => ({
  allowedRoles: [BuiltinRoleKey.Reviewer],
  template: {
    nodes: [{ key, title, roleKey: BuiltinRoleKey.Reviewer, instructions, dependsOn: [], acceptance: unchecked }],
  },
  checkpoints: noCheckpoints,
  defaultAcceptance: unchecked,
});

export const BUILTIN_WORKFLOWS: readonly BuiltinWorkflow[] = [
  {
    key: BuiltinWorkflowKey.Artifact,
    name: '文档与表格',
    description: '生成 Word、Excel、Markdown 或纯文本，在任务里标注并多轮修改',
    planning: WorkflowPlanning.Fixed,
    deliverable: WorkflowDeliverable.Report,
    definition: {
      allowedRoles: [BuiltinRoleKey.DocumentProcessor],
      template: {
        nodes: [
          {
            key: 'write_artifact',
            title: '生成首版产物',
            roleKey: BuiltinRoleKey.DocumentProcessor,
            instructions: [
              `先读取任务上下文，用 skill 工具加载 ${SkillName.ArtifactRevision} 以了解产物版本流程。`,
              '根据需求与资料生成一份主要产物。按用户指定格式交付；未指定时，表格用 Excel，正文用 Word。',
              'Excel 的逐行逻辑、跨表关联、结构受限文件和批量 Skill 转换使用 agent-workflow_run_excel_script。先检查范围和依赖，再执行并发布，汇报写入和异常数量。',
              '其余情况使用 agent-workflow_write_task_docx、agent-workflow_write_task_xlsx 或 agent-workflow_write_task_text 发布首个可审阅版本。文本工具接受 .md 或 .txt。',
              '结构受限的 Excel 依据本机回读报告核验。其余产物用 agent-workflow_read_task_artifact 确认正文、数据及格式符合要求。发布后用 submit_result 总结产物和剩余问题。等待用户在同一任务提出标注。项目工作区仅作资料来源。',
            ].join('\n'),
            dependsOn: [],
            acceptance: unchecked,
          },
        ],
      },
      checkpoints: noCheckpoints,
      defaultAcceptance: unchecked,
    },
  },
  {
    key: BuiltinWorkflowKey.Feature,
    name: '新功能开发',
    description: 'AI 读代码后拆分步骤，实现并测试一个新功能',
    planning: WorkflowPlanning.Ai,
    deliverable: WorkflowDeliverable.CodeChanges,
    definition: {
      allowedRoles: [BuiltinRoleKey.Developer, BuiltinRoleKey.Tester, BuiltinRoleKey.DatabaseAnalyst],
      plannerRole: BuiltinRoleKey.Planner,
      requiredSteps: [
        finalVerify(
          '运行完整检查，修复本任务引入的失败，并逐条确认需求都已实现；发现遗漏时补上实现与测试。',
          '需求完整性与正确性',
        ),
      ],
      checkpoints: noCheckpoints,
      defaultAcceptance: checked,
    },
  },
  {
    key: BuiltinWorkflowKey.Frontend,
    name: '前端开发',
    description: '先打开可操作的页面，再在预览里标注并多轮修改',
    planning: WorkflowPlanning.Fixed,
    deliverable: WorkflowDeliverable.CodeChanges,
    definition: {
      allowedRoles: [BuiltinRoleKey.Developer],
      template: {
        nodes: [
          {
            key: 'build_page',
            title: '开发首版页面',
            roleKey: BuiltinRoleKey.Developer,
            instructions: [
              `读取任务上下文后，用 skill 工具加载 ${SkillName.FrontendDevelopment}。`,
              '先做出可操作的首屏，在步骤仍执行时用 agent-workflow_browser_open 打开任务预览，再完善页面。',
              '提交前核验主要交互与窄视口布局，记录入口路径和检查结果，供用户在同一任务查看。',
            ].join('\n'),
            dependsOn: [],
            acceptance: unchecked,
          },
        ],
      },
      checkpoints: noCheckpoints,
      defaultAcceptance: unchecked,
    },
  },
  {
    key: BuiltinWorkflowKey.Bugfix,
    name: '修 Bug',
    description: '先写失败的测试复现问题并找到根因，再修复根因',
    planning: WorkflowPlanning.Fixed,
    deliverable: WorkflowDeliverable.CodeChanges,
    definition: {
      allowedRoles: [BuiltinRoleKey.Developer],
      template: {
        nodes: [
          {
            key: 'locate',
            title: '定位根因',
            roleKey: BuiltinRoleKey.Developer,
            instructions:
              '复现问题：写一个能稳定复现该问题的失败测试，并在 notes 中写明根因与证据（相关代码位置、触发条件）。这一步不修复问题。',
            dependsOn: [],
            acceptance: unchecked,
          },
          {
            key: 'fix',
            title: '修复',
            roleKey: BuiltinRoleKey.Developer,
            instructions:
              '按上一步找到的根因修复问题（修根因，不是掩盖症状，不加兜底逻辑），让复现测试通过，且不破坏其他测试。',
            dependsOn: ['locate'],
            acceptance: {
              checks: [projectCheck, pageCheck, aiReview('是否修复了根因而非绕过症状，是否引入了兜底逻辑')],
              manual: false,
            },
          },
        ],
      },
      checkpoints: noCheckpoints,
      defaultAcceptance: checked,
    },
  },
  {
    key: BuiltinWorkflowKey.FunctionalTest,
    name: '功能测试',
    description: '按模块编写或导入用例，执行接口和页面测试并交付证据报告',
    planning: WorkflowPlanning.Fixed,
    deliverable: WorkflowDeliverable.Report,
    definition: {
      allowedRoles: [BuiltinRoleKey.Tester, BuiltinRoleKey.DocumentProcessor],
      template: createFunctionalTestTemplate(false),
      checkpoints: noCheckpoints,
      defaultAcceptance: unchecked,
    },
  },
  {
    key: BuiltinWorkflowKey.BrowserTest,
    name: '浏览器测试',
    description: '在内置浏览器逐项执行测试步骤，记录预期、实际结果及证据',
    planning: WorkflowPlanning.Fixed,
    deliverable: WorkflowDeliverable.Report,
    definition: reportOnly(
      'browser_test',
      '执行浏览器测试',
      [
        '先读取任务上下文，以 task.browserTest.target 为入口。只用 agent-workflow_browser_* 工具执行网页操作。',
        '按需求依次执行步骤并核对预期。每个用例记录步骤、预期、实际、通过／失败／阻塞和证据。用 browser_logs 检查请求和错误。需要视觉证据时，再用 browser_screenshot 保存截图。',
        '授权外的请求被阻止时，把相关用例记为阻塞。不得换地址、用其他工具绕过或自动重试提交。遇到登录、验证码或密码步骤时，等待用户在同一个测试页签完成验证，再从当前页面继续。',
        '用 agent-workflow_browser_submit_report 提交报告，在 summary 先汇总结果，再用 Markdown 逐项列出详情和实际获得的截图文件名。',
      ].join('\n'),
    ),
  },
  {
    key: BuiltinWorkflowKey.UnitTests,
    name: '补单元测试',
    description: '找出缺少测试的关键行为，补上验证行为的测试',
    planning: WorkflowPlanning.Fixed,
    deliverable: WorkflowDeliverable.CodeChanges,
    definition: {
      allowedRoles: [BuiltinRoleKey.Tester],
      template: {
        nodes: [
          {
            key: 'analyze',
            title: '分析测试缺口',
            roleKey: BuiltinRoleKey.Tester,
            instructions:
              '按需求描述的范围找出缺少测试的关键行为，在 summary 中列出清单（行为、所在位置、建议的测试层次）。这一步不写代码。',
            dependsOn: [],
            acceptance: unchecked,
          },
          {
            key: 'write_tests',
            title: '编写测试',
            roleKey: BuiltinRoleKey.Tester,
            instructions:
              '按上一步的清单编写测试：断言外部可观察的行为，不测实现细节，不写冗余测试。发现被测代码的缺陷时不要修改其行为，写进 notes。',
            dependsOn: ['analyze'],
            acceptance: {
              checks: [projectCheck, aiReview('测试是否断言了真实行为，是否有冗余或脆弱的测试')],
              manual: false,
            },
          },
        ],
      },
      checkpoints: noCheckpoints,
      defaultAcceptance: checked,
    },
  },
  {
    key: BuiltinWorkflowKey.CodeReview,
    name: '代码审查',
    description: '只读审查指定范围的代码，产出问题清单，不改代码',
    planning: WorkflowPlanning.Fixed,
    deliverable: WorkflowDeliverable.Report,
    definition: reportOnly(
      TASK_CODE_REVIEW_NODE_KEY,
      '代码审查',
      [
        reviewReading,
        '按需求描述的范围审查代码。先解析并记录实际读取的完整 Git 提交 SHA，基于这些提交读取文件和差异。',
        'summary 写审查结论。如本步允许 code_review，给出 scope 和 findings。审查分支或提交区间用 diff，填写比较的 from 和 to；目录或全仓库审查用 files，填写 commit 及仓库相对 directory（全仓库传空串）。',
        '每条问题给出严重程度、类别、仓库相对路径、行号或范围、影响及建议。差异中的删除行用 old 侧，其余用 new 侧。只报告能在审查版本中验证的问题；没有发现时提交空数组。',
      ].join('\n'),
    ),
  },
  {
    key: BuiltinWorkflowKey.SystemCompare,
    name: '新老系统业务比对',
    description: '根据两侧固定版本的源码梳理交易入口和映射',
    planning: WorkflowPlanning.Fixed,
    deliverable: WorkflowDeliverable.Report,
    definition: {
      allowedRoles: [BuiltinRoleKey.Reviewer, BuiltinRoleKey.Tester, BuiltinRoleKey.DocumentProcessor],
      checkpoints: noCheckpoints,
      defaultAcceptance: unchecked,
      template: {
        nodes: [
          {
            key: ComparisonStep.Inventory,
            title: '交易清单',
            roleKey: BuiltinRoleKey.Reviewer,
            instructions:
              '调用 get_task_context 查看两侧固定工作区，按路由、消息、代码和交易目录梳理映射。排查老侧设计时 search_designs 可传 side: old。用 submit_result 的 comparison 提交 stage `transaction_inventory`，每行填写 oldId、newId、status 和 evidence（side、path、line）。一对多拆行，新增或退役将缺席的 ID 写成 null。用 gaps 记录动态注册等导致的清点缺口，无缺口填空数组。',
            dependsOn: [],
            acceptance: { checks: [], manual: true },
          },
          {
            key: ComparisonStep.Rules,
            title: '规则对照',
            roleKey: BuiltinRoleKey.Reviewer,
            instructions:
              '按 get_task_context.comparisonInput.transactions 中用户确认的行号，逐笔对照校验、路由、转换、内部转发、应答和落库。核对迁移后的 AOP 或注册机制、事务和异常边界。用 submit_result 的 comparison 提交 stage `rule_compare`，每行填写 row、comparison 和两侧代码的 evidence（side、path、line）。',
            dependsOn: [ComparisonStep.Inventory],
            acceptance: unchecked,
          },
          {
            key: COMPARISON_REPLAY_STEP,
            title: '场景回放',
            roleKey: BuiltinRoleKey.Tester,
            instructions: '对确认范围的已选场景运行两侧回放命令，交付原始结果和差异。',
            dependsOn: [ComparisonStep.Rules],
            acceptance: unchecked,
          },
          {
            key: ComparisonStep.Report,
            title: '比对报告',
            roleKey: BuiltinRoleKey.DocumentProcessor,
            instructions:
              '根据 get_task_context.comparisonInput 的交易表和规则对照撰写报告。用 submit_result 的 comparison 提交 stage `compare_report`，每行填写 row、verdict、evidenceType、reason 和 evidence（side、path、line）。仅有可定位的实际协议条款或明确的业务确认人时，才能标 expected_change 并填写 expectedBy（kind 为 clause 或 approver，reference 写明条款或确认人）。普通任务描述与双方静态代码不能充当业务确认。发现差异又缺少确认依据时，有可见回归线索标 suspected_regression，其余标 insufficient_evidence。读取 get_task_context.replayEvidence 时逐笔核对实际输出；复测沿用的静态对照必须注明 comparisonStaticCommit，禁止当作在本次提交重新核对的材料。回放失败为证据不足，不算业务差异。交易有规则未忽略的实测字段差异或有未完成的场景，就不能判为实测一致。replayed 仅用于真实两侧回放，historical 用于老侧历史报文及新侧实测，只有代码证据用 static。',
            dependsOn: [ComparisonStep.Inventory, ComparisonStep.Rules, COMPARISON_REPLAY_STEP],
            acceptance: unchecked,
          },
        ],
      },
    },
  },
  {
    key: BuiltinWorkflowKey.Refactor,
    name: '重构',
    description: '保持外部行为不变，分小步改善代码结构',
    planning: WorkflowPlanning.Ai,
    deliverable: WorkflowDeliverable.CodeChanges,
    definition: {
      allowedRoles: [BuiltinRoleKey.Developer, BuiltinRoleKey.Tester, BuiltinRoleKey.DatabaseAnalyst],
      plannerRole: BuiltinRoleKey.Planner,
      requiredSteps: [
        {
          key: 'baseline',
          title: '建立基线',
          roleKey: BuiltinRoleKey.Tester,
          instructions:
            '运行现有测试并在 summary 中记录结果；若重构范围缺少测试覆盖，先补特征测试（固定当前外部行为的测试），确保它们在重构前通过。',
          dependsOn: [],
          acceptance: unchecked,
          position: RequiredStepPosition.First,
        },
        finalVerify('运行完整检查，确认所有测试通过、外部行为没有改变；修复本任务引入的失败。', '外部行为是否保持不变'),
      ],
      checkpoints: noCheckpoints,
      defaultAcceptance: checked,
    },
  },
  {
    key: BuiltinWorkflowKey.VersionReview,
    name: '版本比对审查',
    description: '对比当前版本与指定日期或提交时的版本，只审查这段时间新增与修改的代码',
    planning: WorkflowPlanning.Fixed,
    deliverable: WorkflowDeliverable.Report,
    definition: {
      reviewScope: 'diff',
      ...reportOnly(
        TASK_CODE_REVIEW_NODE_KEY,
        '版本比对审查',
        [
          reviewReading,
          '终点固定为 get_task_context 返回的 workspace.baseCommit，只审查需求指定的起点到该终点之间的改动。',
          '1. 需求写的是日期时，用 `git log --first-parent --before="<日期> 00:00" -1 --format=%H <终点>` 找到那天开始前的最后一个提交。写的是提交、标签或分支时，用 `git log -1 --format=%H <指定版本>` 核实起点。无法确定时向用户确认，不能猜测。',
          '2. 用 `git diff --stat <起点> <终点>` 与 `git diff <起点> <终点>` 阅读改动，用 `git log --first-parent --format="%h %ad %s" --date=short <起点>..<终点>` 了解每次改动的目的并统计提交数。需要时读改动周围的代码。',
          '只用 `git log`、`git diff`、`git show` 与读文件，一次运行一条命令，不用管道串联。其他 git 命令会打断用户请求许可。',
          '3. 在 summary 开头写明起点（提交、日期、标题）、终点、提交数与改动文件数。问题清单每条写明严重程度（blocker / major / minor）、位置（文件与行）、说明与修改建议。',
          '本步允许 code_review 时，草稿和终稿的 code_review.scope 均用 diff，from 和 to 分别填起点与终点的完整 SHA。只报告这段差异引入的问题，优先定位到改动行。未修改的文件只能作佐证，不报既有问题或风格偏好。',
        ].join('\n'),
      ),
    },
  },
  {
    key: BuiltinWorkflowKey.SecurityReview,
    name: '安全审查',
    description: '只读检查代码中的安全隐患，产出有依据的问题清单，不改代码',
    planning: WorkflowPlanning.Fixed,
    deliverable: WorkflowDeliverable.Report,
    definition: reportOnly(
      'review',
      '安全审查',
      [
        reviewReading,
        '按需求描述的范围（没写时为整个仓库）审查安全问题：',
        '- 注入：SQL、命令、路径穿越、模板与 HTML（XSS）；',
        '- 认证与授权：缺少登录校验、越权访问他人数据、会话与令牌处理不当；',
        '- 敏感信息：硬编码的密码与密钥、写进日志或返回给前端的敏感数据、提交进仓库的配置；',
        '- 输入与数据：缺少校验、不安全的反序列化与文件上传、加密与随机数用法不当；',
        '- 依赖与配置：依赖清单与锁文件中明显过时且有已知漏洞的版本、不安全的默认配置（如调试模式、宽松的跨域）。',
        '在 summary 中产出问题清单，每条写明严重程度（blocker / major / minor）、位置（文件与行）、可被利用的方式与修改建议。只报有代码依据的真实问题，不报纯理论风险；不联网，不安装或运行扫描工具。',
      ].join('\n'),
    ),
  },
  {
    key: BuiltinWorkflowKey.Cleanup,
    name: '清理告警',
    description: '修掉 lint 与编译告警、删除未使用的代码，外部行为不变',
    planning: WorkflowPlanning.Fixed,
    deliverable: WorkflowDeliverable.CodeChanges,
    definition: {
      allowedRoles: [BuiltinRoleKey.Developer],
      template: {
        nodes: [
          {
            key: 'inventory',
            title: '列出告警',
            roleKey: BuiltinRoleKey.Developer,
            instructions:
              '按需求描述的范围（没写时为整个仓库），运行项目已有的 lint、类型检查与构建，并查找未使用的代码（没有引用的函数、文件与依赖）。导出的函数、类与接口可能在仓库外使用（库的公开接口、入口、插件、配置或反射），不能确认只在仓库内使用时一律保留。在 summary 中列出清单：位置、类别、打算怎么处理（修改 / 删除 / 保留并说明原因）。这一步不改文件。',
            dependsOn: [],
            acceptance: unchecked,
          },
          {
            key: 'fix',
            title: '清理',
            roleKey: BuiltinRoleKey.Developer,
            instructions:
              '按上一步的清单修掉告警、删除确认未使用的代码。只通过改代码消除告警：不关闭规则、不加忽略注释、不调低检查级别；确属误报的保留并在 notes 中说明。不改变外部行为，最后重新运行 lint 与检查确认告警已消除。',
            dependsOn: ['inventory'],
            acceptance: {
              checks: [
                projectCheck,
                pageCheck,
                aiReview('是否只做了清理而没有改变外部行为，是否用关闭规则或忽略注释掩盖告警'),
              ],
              manual: false,
            },
          },
        ],
      },
      checkpoints: noCheckpoints,
      defaultAcceptance: checked,
    },
  },
  {
    key: BuiltinWorkflowKey.PerformanceDiagnosis,
    name: '性能诊断',
    description: '用附件或一次压测的结果分析瓶颈并提交诊断报告',
    planning: WorkflowPlanning.Fixed,
    deliverable: WorkflowDeliverable.Report,
    definition: reportOnly(
      PERF_DIAGNOSE_WORKFLOW_KEY,
      '诊断性能瓶颈',
      '只读分析用户附带的材料或已采集的压测指标。不得执行压测或修改文件。使用 submit_result 的 performanceDiagnosis 提交候选原因、支持证据、替代解释、需要补采的数据和可选的单项实验。资料不足时说明缺少的证据。',
    ),
  },
  {
    key: BuiltinWorkflowKey.PerformanceOptimization,
    name: '性能优化',
    description: '建立性能基线，实施单项实验并验证行为与性能',
    planning: WorkflowPlanning.Fixed,
    deliverable: WorkflowDeliverable.CodeChanges,
    definition: {
      allowedRoles: [BuiltinRoleKey.Developer, BuiltinRoleKey.Reviewer],
      template: {
        nodes: [
          {
            key: PERF_BASELINE_NODE_KEY,
            title: '建立性能基线',
            roleKey: BuiltinRoleKey.Reviewer,
            instructions: '采集起始提交的指标，验证行为用例。',
            dependsOn: [],
            acceptance: unchecked,
          },
          {
            key: 'perf_implement',
            title: '实施优化实验',
            roleKey: BuiltinRoleKey.Developer,
            instructions: '根据需求实施所选单项实验，保持业务行为，限制在用户授权路径内。',
            dependsOn: [PERF_BASELINE_NODE_KEY],
            acceptance: unchecked,
          },
          {
            key: PERF_VERIFY_NODE_KEY,
            title: '整体验证',
            roleKey: BuiltinRoleKey.Reviewer,
            instructions: '在候选提交重新采集同样的轮次并核对行为用例。',
            dependsOn: ['perf_implement'],
            acceptance: {
              checks: [
                aiReview(
                  '核对哪些请求可并行，同一个键是否保序；原协议何时认定成功，是否等下游成功才应答；谁负责重试，队满、重启后的行为；吞吐是否按实际完成量计算，压测结束有无积压。',
                ),
              ],
              manual: false,
            },
          },
        ],
      },
      checkpoints: noCheckpoints,
      defaultAcceptance: unchecked,
    },
  },
  {
    key: BuiltinWorkflowKey.DesignProposal,
    name: '方案设计',
    description: '读代码后给出几种可行方案与取舍，推荐一种并列出实施步骤，不改代码',
    planning: WorkflowPlanning.Fixed,
    deliverable: WorkflowDeliverable.Report,
    definition: reportOnly(
      'design',
      '方案设计',
      [
        '先读与需求相关的代码，弄清现状与约束，然后在 summary 中写出方案设计：',
        '1. 现状：涉及的模块与文件、现有的做法与限制；',
        '2. 两到三个可行方案：每个写明做法、要改的模块、优点、代价与风险、大致工作量（只有一种合理做法时说明原因）；',
        '3. 推荐方案与理由；',
        '4. 按推荐方案实施的步骤，每步写明改什么、怎么验证。',
        '每写好一节就用 agent-workflow_report_progress 汇报，proposal 传截至当前的 Markdown 正文（含已有章节），供用户边写边看。完成后 submit_result.summary 提交完整正文。',
        '方案要基于代码现状，不编造不存在的模块与接口。这一步不改文件。',
      ].join('\n'),
    ),
  },
  {
    key: BuiltinWorkflowKey.DetailedDesign,
    name: '详细设计',
    description: '梳理现有代码后写一份能照着开发的详细设计文档，提交到仓库',
    planning: WorkflowPlanning.Fixed,
    deliverable: WorkflowDeliverable.CodeChanges,
    definition: {
      allowedRoles: [BuiltinRoleKey.Developer],
      template: {
        nodes: [
          {
            key: 'survey',
            title: '梳理现状',
            roleKey: BuiltinRoleKey.Developer,
            instructions:
              '读与需求相关的代码、文档与数据结构，在 summary 中整理：涉及的模块与文件、现有的接口与数据结构、关键调用链、约束与风险，以及仓库里设计文档放在哪个目录、用什么格式。这一步不改文件。',
            dependsOn: [],
            acceptance: unchecked,
          },
          {
            key: REPOSITORY_DOCUMENT_NODE_KEY,
            title: '编写详细设计',
            roleKey: BuiltinRoleKey.Developer,
            instructions: [
              '按需求与上一步的梳理编写详细设计文档，以 Markdown 提交，沿用仓库现有的设计文档目录和章节约定（没有时放在 docs/design/，文件名用主题），内容包括：',
              '背景与目标；范围与不做的事；总体方案；模块划分与职责；接口定义（签名或请求与响应、错误）；数据结构与表结构的变更；关键流程；异常与边界情况；兼容与迁移；测试方案；实施步骤。',
              '写到开发者能直接照着实现的程度，与代码现状一致，不编造不存在的模块；用需求的语言书写。只写文档，不改代码。默认集中在一份文档中；需求指定多个文件时按要求拆分，提交结果时在 changes 中逐项填写各文档的仓库相对路径。',
            ].join('\n'),
            dependsOn: ['survey'],
            acceptance: {
              checks: [
                aiReview('设计是否与代码现状一致、是否覆盖了需求的每一点、接口与数据结构是否具体到可以直接实施'),
              ],
              manual: false,
            },
          },
        ],
      },
      checkpoints: noCheckpoints,
      defaultAcceptance: unchecked,
    },
  },
  {
    key: BuiltinWorkflowKey.Breakdown,
    name: '需求拆解',
    description: '把一份大需求拆成分阶段的工作包，写一份拆解文档提交到仓库，之后照着逐个开任务',
    planning: WorkflowPlanning.Fixed,
    deliverable: WorkflowDeliverable.CodeChanges,
    definition: {
      allowedRoles: [BuiltinRoleKey.Developer],
      template: {
        nodes: [
          {
            key: 'survey',
            title: '梳理需求与现状',
            roleKey: BuiltinRoleKey.Developer,
            instructions:
              '通读需求与附件（附件只显示了一部分时读完全文），按需求涉及的范围读代码，在 notes 中整理：需求的要点清单（逐条编号，后面的覆盖表按这些编号对应）、涉及的现有模块与文件、接口与数据结构、约束与风险，以及仓库里设计文档放在哪个目录、用什么格式。summary 只写简要结论（要点有几条、主要涉及哪些模块、文档放在哪里），不超过 4000 字；清单与细节都放在 notes。这一步不改文件。',
            dependsOn: [],
            acceptance: unchecked,
          },
          {
            key: REPOSITORY_DOCUMENT_NODE_KEY,
            title: '编写拆解文档',
            roleKey: BuiltinRoleKey.Developer,
            instructions: [
              '先用 agent-workflow_get_node_output 读取上一步（survey）的完整产出，需求要点清单与梳理在其中的 notes 里。然后按需求与这份梳理，把需求拆成可以分阶段实施的工作包，编写拆解文档，以 Markdown 提交，沿用仓库现有的设计文档目录和章节约定（没有时放在 docs/plans/，文件名用需求主题），内容依次为：',
              '1. 概述：目标、范围、不做的内容、假设、风险。',
              '2. 阶段：按先后列出，每个阶段写目标与完成标志；后一阶段建立在前一阶段的工作包合并之后的代码上。阶段是人工把关点，每个阶段结束都要人合并一次：最多 6 个阶段，互不需要对方结果的工作包放在同一阶段，不要一个阶段只放一个工作包，只在后面的工作确实要建立在前面合并后的代码上时才分阶段。',
              '3. 工作包：每个一节，写明编号与标题、所属阶段、建议流程（新功能开发、修 Bug、重构、补单元测试、详细设计等）、依赖的工作包、需求切片（可以直接作为一个任务的需求的完整文字：写清要做什么、改哪些模块与接口、怎么验证，不写「见上文」；不规定每个函数名与测试文件名，后面阶段的工作包在前面合并后会按真实代码再细化）、对应原需求的哪几点、验收要求（每条写要求、预期结果与核验方式：AI 核验、项目的测试命令或人工确认；命令只用项目已有的测试命令，不写 node -e 这类内联脚本）。',
              '4. 需求覆盖表：原需求的每一点由哪个工作包负责；不做的点写明原因。',
              '粒度：一个工作包是一个任务能完成并验证的改动，实施时不超过 8 个步骤；太小的合并，太大的再拆，确实拆不开的写明原因。依赖不能成环，只能依赖同一阶段或更早阶段的工作包；互不需要对方结果的工作包不要互相依赖，以便并行。不要单独列「全量回归」或「验收」工作包：每个开发任务自带整体验证，验收要求由各工作包的验收清单核验。',
              '拆解要与代码现状一致，不编造不存在的模块；用需求的语言书写。只写文档，不改代码。默认集中在一份文档中；需求指定多个文件时按要求拆分，提交结果时在 changes 中逐项填写各文档的仓库相对路径。',
            ].join('\n'),
            dependsOn: ['survey'],
            acceptance: {
              checks: [
                aiReview(
                  '是否覆盖了需求的每一点；每个工作包是否能在一个任务里完成并验证；依赖是否无环且与阶段顺序一致；需求切片是否具体到可以直接开任务',
                ),
              ],
              manual: false,
            },
          },
        ],
      },
      checkpoints: noCheckpoints,
      defaultAcceptance: unchecked,
    },
  },
];
