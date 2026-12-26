# 59 · 可用性与工作连续性

**实施与验收**　｜　基线 [`6732b82e`](https://github.com/wangyufengsky/agent-workflow/commit/6732b82e55168cd093cacc256d2e5cc03006ccf8)　｜　6 个 PR，4 项 P1，8 项 P2

[56 会话协作](56-session-collaboration.md) · [57 统一主 Agent](57-unified-main-agent.md) · [58 个人工作台](58-personal-workbench.md) · [开发规范](06-coding-standards.md) · [测试规范](07-testing-standards.md)

> 分屏改标题，去完整页让 AI 改要点，再回来保存，两处修改都还在。晚上写进日报的「未上线，请勿发群」，定时整理也不能改掉。

## 1. 实施顺序

按表中顺序合入。每个 PR 负责对应问题的复现、修改、旧路径删除和验收。问题编号与审查报告一致。58 定义工作台业务规则，本文说明改动位置与验收方法。

| PR | 独立交付结果 | 主要验收 |
| --- | --- | --- |
| [1 · 发送与草稿](#pr1) | 上一条消息的回执只处理那次提交 | 07 |
| [2 · 编辑与保存](#pr2) | 页面往返不丢输入，PPT 只保存改过的字段 | 02、03、04 |
| [3 · 日报周报](#pr3) | 保护人工稿，失败不生成报告，成功定位生成结果 | 01、05、11 |
| [4 · 工作台交接](#pr4) | 待办交给正确会话，明日计划沿用原事项 | 06、08 |
| [5 · 原处打开](#pr5) | 代码来源、目标会话和实际面板一致 | 09、10，回归 11 |
| [6 · 反馈与联合验收](#pr6) | 复制按结果反馈，完成三段短旅程 | 12，复验 01–11 |

## 2. 三条共用规则

1. **按对象继续工作。** 已保存数据由服务端和 TanStack Query 管理。界面只保留定位、未提交的输入和本次提交。SSE 可以刷新数据，不能清空输入或抢回焦点。
2. **按实际结果反馈。** 发送看受理，保存看写入回执，复制等剪贴板完成。失败留在原处，保留可编辑内容，明确说明原因。用户决定何时重试。
3. **在已有模块内改。** 普通对话、项目对话和 Build 共用现有发送与导航逻辑。各编辑器管理自己的保存。每个 PR 同步删除被取代的实现及无用契约、注入、文案和夹具，不能留开关、异常分支或旧入口再执行一遍。

<a id="pr1"></a>

## 3. PR 1 · 发送与草稿

[主页](../apps/web/src/features/home/home-composer.tsx)和[侧栏](../apps/web/src/features/assistant/composer.tsx)共用 [useAsk](../apps/web/src/features/assistant/use-ask.ts) 的受理逻辑。

- 点发送或排队时，固定接收目标和本次文字、附件、Skill、文件选区及工作引用。新对话在创建会话前就取好输入，按原项目绑定返回的会话 ID。
- 沿用[文字草稿和选择列表](../apps/web/src/state/use-text-draft.ts)的提交快照。文字和 Skill 列表仍是提交时那一份才清空，附件及引用只移除已受理项。后续编辑、重选和上传继续保留，无需给每次勾选分配 ID。
- 未受理时保留输入。已受理后模型失败，由原消息显示失败。旧响应不改变后来选中的项目或光标。
- 主页「直接开始」与「问助手」共用输入框。任务或组合计划创建期间，提交中的附件在原卡片显示状态，避免下一条重复夹带。主动移除只撤下卡片，保留已提交的原件。改为问助手、切换项目、离开页面或继续修改表单后，旧回执只移除已受理的附件，不带走新输入和焦点。首次从空会话转交时，表单保留打开时的草稿归属，新增历史不会重置输入。
- 欢迎页、消息和加号菜单打开协作表单后，取消或按 Esc 回到最初的入口。经过「发起协作」选择时保留外层入口。已开始工作或已选中其他控件时不移回焦点。

**删除**两个输入框成功回调中无条件清空文字、`files.clear()`、`setSkillIds([])` 的路径。保留主动移除附件和技能的操作。

| 编号 | 操作与通过条件 |
| --- | --- |
| 07 · P2 | 用 [holdReply](../e2e/collaboration-samples.ts) 延迟第一条 POST，先显示回复。第二条输入文字、添加附件、选技能后释放旧响应。新输入完整，真正发送后两次请求的内容与附件 ID 各自正确。 |
| 1A | 侧栏创建项目对话期间切到其他项目。原消息送到原项目，另一项目的草稿与焦点不变。受理失败后可修改再发。排队、重选技能和上传中的文件不被旧回执清除。[欢迎入口](../e2e/assistant-welcome.browser.spec.ts)和[二次选择](../e2e/task-transfer.browser.spec.ts)取消后核对焦点与原稿。 |

扩展[环境与草稿](../e2e/assistant-environment-drafts.browser.spec.ts)和[统一会话](../e2e/unified-conversation.browser.spec.ts)，保留中文输入法及角色切换回归。

<a id="pr2"></a>

## 4. PR 2 · 编辑与保存

### 4.1 PPT 只提交改过的字段

[分屏](../apps/web/src/features/ppt/workspace-deck.tsx)和完整页共用 [SlideFields](../apps/web/src/features/ppt/slide-fields.tsx)。用文稿 ID 和稳定页 ID 保存未提交的字段值。预览与表单都把这些值叠加在最新页上，列表或表格按整项编辑。

只改标题时只传目标页、当前版式和新标题，不传旧要点、旧讲稿或逐字段原值。[文稿服务](../packages/server/src/modules/decks/decks.service.ts)沿用空闲检查，读取当前页，合入修改并按既有版式校验后写入。主 Agent 明确提交整页和「恢复上一版」保留原来的作者与撤回语义，复用实际写入逻辑。

编辑期间该页的 `updatedAt` 变化时，在保存按钮旁显示最新页中待写字段的值，保留本地输入，暂停失焦自动提交。长内容可在提示内滚动，核对时保留更新说明和操作按钮。用户看过后可直接保存。版式已不适用就停止本次写入。其他页的更新不打断编辑。

### 4.2 工作台由编辑器自己完成保存

| 对象 | 行为 |
| --- | --- |
| 工作志 | 按日期保存。手工编辑、排除活动和随手记追加各自只改对应内容。两次明确追加相同文字应保留两次 |
| 笔记 | 按 ID 保存。允许空标题，列表用正文首个非空行作显示名，全空显示「未命名笔记」。标题留空不影响正文、检索、标签和导出。新建时若用户已回到笔记继续操作，回执不切换编辑对象。列表加载时默认选中旧稿不算用户改选。删除只清理对应的记录和草稿 |
| 报告 | 按 ID 自动保存。编辑与预览只切换显示，预览和复制读当前可见稿。定稿后先退回草稿才能编辑 |

- 复用[现有防抖](../apps/web/src/features/workbench/debounced-save.ts)。失焦、切日或离开时立即提交。请求在途仍能输入，只在确认后清除那次修改，保留后来编辑。失败稿切回后可继续，重启只承诺恢复已确认的数据。
- 保存正文时用已有 `updatedAt` 判断编辑期间是否发生外部写入。服务端在同一事务核对并更新，同一记录连续写入须能区分先后。若已变化，保留本地输入并提示「外部已更新」，允许查看最新正文后继续编辑。助手和随手记直接追加到服务端当前正文，不猜测、拼接两份编辑稿。
- `flush()` 只发起请求。定稿、重排报告或转交刚改的笔记前，当前编辑器只等待这条记录保存成功。失败就停下，聊天和普通导航不等待。
- [报告详情](../apps/web/src/features/workbench/reports-view.tsx)与本地输入在同一次渲染读取单份报告的保存回执。列表尚未刷新时，正文、下一次编辑和定稿沿用刚确认的版本。别人又改过时仍按提交版本检查，不自动重试。
- [编辑器](../apps/web/src/features/workbench/use-workbench-editor.ts)按记录保留输入，按本次打开判断是否继续页面操作。保存时从 A 切到 B 再回 A，原稿仍保存，先前勾选的明日事项不自动安排，笔记转交也不再打开助手。用户明确选择定稿后切页，仍按原版本提交定稿。
- 人工修改报告与 `manuallyEdited` 标记同事务保存。此 PR 即在服务端阻止后台替换人工稿，PR 3 复用这个判断。

**删除** PPT 旧整页草稿、空标题跳过正文及重填旧标题、查询刷新重置 `bodyDraft` 的 effect、预览时提交和立即提示成功、用 `submittedContentsRef` 与 `reconcileRemoteText` 猜测回执或去重的逻辑。

| 编号 | 操作与通过条件 |
| --- | --- |
| 02 · P1 | 分屏只改第 2 页标题，完整页让 AI 更新要点和讲稿。返回时表单与预览一致，保存后按页 ID 读回三处修改，其他页不变。同字段或版式变化时不静默覆盖，输入可取回。 |
| 03 · P1 | 新建笔记，清空标题，写正文后立即切到今日再返回。正文可读回、可搜索。纯空格标题、只改标签、慢保存中继续输入也不丢内容。 |
| 04 · P1 | 报告输入短句后切走再回来。用 100,001 个字符触发拒绝，保留输入，不提示已保存，不能完成定稿。改短后保存并读回一致。列表更新前直接定稿、切页回来继续输入，都不退回旧正文或旧版本。 |
| 2A | 工作志编辑期间排除一条活动、连续追加相同一句两次。排除项和两次追加都在，旧输入不覆盖新正文，切回来仍能继续。延迟笔记保存时，交接只读到新值，失败不发起交接。等待时离开再返回，输入焦点保留，需再次主动转交。 |

扩展[分屏结果](../e2e/workspace-results.browser.spec.ts)、[文稿集成](../packages/server/src/modules/decks/decks.int.test.ts)和[工作台集成](../packages/server/src/modules/workbench/workbench.int.test.ts)，界面检查往返，SQLite 检查写入结果。

<a id="pr3"></a>

## 5. PR 3 · 日报和周报

### 5.1 复用两种调用，共用业务规则

[58 §7](58-personal-workbench.md#reports) 定义报告规则。[工作台服务](../packages/server/src/modules/workbench/workbench.service.ts)统一取证、模板、目标和保存。取证时带上用户明确选择的范围、排除项、工作志及真实待办 ID。证据来自实际记录，不由程序编写进展或风险结论。

| 发起方式 | 执行路径 |
| --- | --- |
| 页面「整理」、[工作台定时器](../packages/server/src/modules/workbench/workbench.scheduler.ts) | 保留 [workbench.ai-runner.ts](../packages/server/src/modules/workbench/workbench.ai-runner.ts) 的 `SessionPurpose.Document` 和 `promptDocument`。输入已备齐的事实和模板，进行一次无工具归纳。不开主会话、不加载工具目录 |
| 自然语言 | 用户主会话按需加载 [aw-workbench](../packages/builtin/skills/aw-workbench/SKILL.md)，取证后通过 `workbench_saveReportDraft` 提交本回合归纳的内容，沿用原确认，不再调用文档模型 |

**删除两处假成功。** 移除旧报告构造器 `workbench.report-builder.ts` 的规则正文和默认结论，把仍有用的事实提取并入[取证](../packages/server/src/modules/workbench/workbench.report-evidence.ts)。删除 `baseline` 润色输入、`useAi` 分支、未使用的 `setAiRunner` 和失败后继续落库的逻辑。模型返回必须符合[结构化契约](../packages/shared/src/contracts/api/workbench.ts)，移除解析失败时的 `return { content: trimmed }`。断开、超时、错误对象、残缺 JSON、空正文或无效引用均明确失败，原稿、时间和待办不动，不发草稿成功事件。

### 5.2 保护手改稿并打开正确结果

1. 有 ID 就更新那一份。定时只处理当期跨项目报告，已定稿、已手改、无新事实或目标不唯一时跳过。人工稿有新进展时只在原处提示。用户主动重新整理或换模板，覆盖人工稿前确认一次，聊天里已有明确确认时不重复问。
2. 跨项目取证开始时记录 `evidenceAt`，仅成功写报告时一起落库。下次按它检查新增活动和待办、工作志更新。写入事务内重读原目标，检查状态、人工标记和开始时的 `updatedAt`。生成中被编辑、定稿或删除，就放弃过时结果。首次生成也要避免与同时创建的当期报告重复。
3. 成功只返回已保存报告。今日卡与报告页按同一 ID 读取。用户还在原处时，一次选中返回的报告类型和 ID，正文、模板、证据与复制按钮跟随目标。用户已经离开或由后台完成时只刷新，不抢焦点。

**删除** `draftReportsByDate` 中的完整报告副本、无调用的前端 `useSaveReportDraft`、固定成功提示、筛选变化时回选旧日报的 effect。保留助手仍使用的写草稿操作。

| 编号 | 操作与通过条件 |
| --- | --- |
| 01 · P1 | 开启工作日 18:30 定时整理。18:28 生成日报，手动保存「未上线，请勿发群」，追加工作志后推进到 18:30。原 ID、修订和报告数量不变，有新进展提示。另在未改稿生成期间编辑、定稿或删除，旧结果都不能写回。 |
| 05 · P2 | 工作志写「发布阻塞，退款接口联调失败」。覆盖断开、超时、空内容、`{"error":"文档整理失败"}` 和残缺 JSON。不能生成替代稿或「无显著阻塞」结论，不能提示成功。恢复后主动整理，核对原始证据和结果。 |
| 11 · P2 | 筛选日报后整理周报，分别覆盖有旧日报和没有日报。选中的 ID、周区间、模板、正文和复制内容都属于新周报。期间切走不跳回。 |
| 3A | 未手改的日报、周报按原 ID 更新。取证开始后补入且未被本次采集的记录，下次仍可发现。重启后无新事实不重复生成。按钮和定时不创建普通聊天，自然语言更新不丢人工限定语。 |

使用[调度测试](../packages/server/src/modules/workbench/workbench.scheduler.test.ts)、受控文档响应和真实 SQLite。原先用 `useAi: false` 的测试改为返回明确样本，保留模板、定稿和导出断言。

<a id="pr4"></a>

## 6. PR 4 · 把原事项交给主 Agent

### 6.1 转交时带引用，发送时读原记录

- [今日页](../apps/web/src/features/workbench/today-view.tsx)传待办 ID。优先打开同项目可用的关联主会话，未关联则准备所属项目的新对话草稿，无项目则准备普通对话。已有目标归档、不匹配或为受限子会话时说明原因，用户可选新对话。不能转到碰巧打开的其他项目。
- 复用定向接收和 [workRefs](../packages/shared/src/contracts/api/assistant-collaboration.ts)。输入框显示可移除的待办或笔记引用，保留文字和附件。打开或取消不创建空会话、不发消息。发送时由[引用读取器](../packages/server/src/modules/assistant/assistant.work-reader.ts)按类型读取最新记录，沿用 57 主会话权限。个人记录不加入协作树，引用失效时保留输入。
- 消息受理后按原关联回挂真实 `linkedConversationId`。正式任务创建成功后，按发言来源回挂唯一待办的 `linkedTaskId`，不用后续回合猜测来源，不覆盖已有任务。取消和失败不改变关联。笔记提炼记忆、模板定制使用原输入区与原确认流程。[历史引用](../apps/web/src/features/assistant/work-links.tsx)能按 ID 回原记录。

### 6.2 只安排用户勾选的明日事项

[58 §7.3](58-personal-workbench.md#tomorrow) 只定义一种建议格式 `{ text, todoId? }`。从取证、模型输入、结构化输出到保存都传递已有待办 ID。明日计划只在点「安排到明天」时执行，保存、复制、定稿均无此副作用。

- 页面通过 `POST /workbench/reports/:id/arrange` 一次提交日报 ID、当前报告的 `updatedAt` 和从 0 开始的勾选位置 `positions`。位置只对应眼前这版建议。报告已更新时返回最新结果，不把旧选择套到另一版。
- 已关联项按实际日期和状态决定是否可顺延，复用 `carryOverTodos`。未关联项才创建待办，并把返回的 ID 写回原建议。批量动作和关联更新同事务完成。再次打开直接看关联结果，无需建议表、独立建议 ID 或采纳状态机。
- [仓库读取处](../packages/server/src/modules/workbench/workbench.repo.ts)仅将合法的历史字符串转为 `{ text }`。原文可读，未勾选不会创建待办。新写入只用对象格式，其他非法数据按契约报错。无需重写历史 JSON，不按同名归并或清理用户数据。

**删除** [工作台页面](../apps/web/src/features/workbench/workbench-page.tsx)的 `openAssistantWithPrompt`、只传标题的转交、要求用户粘贴的提示、`syncTomorrow` 默认勾选、「保存为日报」和前端按标题循环创建待办的逻辑。

| 编号 | 操作与通过条件 |
| --- | --- |
| 06 · P2 | A 的待办关联会话 A，B 有未发草稿。从 B 进入工作台转交，显示 A 与正确引用，剪贴板不变。取消无消息，发送收到实际 ID、最新备注和项目。返回 B，草稿完整。 |
| 08 · P2 | 选一条原待办和一条新建议，安排后重开报告再操作，重排后次日再顺延。原 ID 和关联保留，新项只建一次，两个项目同名待办仍独立。等待保存时改看其他报告再回来，[原勾选不再提交](../e2e/workbench-tomorrow.browser.spec.ts)。 |
| 4A | 原引用被删、关联归档、受限子会话、正式任务取消或成功分别核对。无效选择不产生部分写入。历史字符串可读，不自动建项。 |

[交接与权限](../packages/server/src/modules/assistant/assistant.workbench-handoff.int.test.ts)、[明日计划](../packages/server/src/modules/workbench/workbench.tomorrow.int.test.ts)与[转交](../e2e/workbench-handoff.browser.spec.ts)、[勾选安排](../e2e/workbench-tomorrow.browser.spec.ts)互相对照。保持[进入普通会话](../e2e/personal-workbench-badge.browser.spec.ts)只加载今日计数所需的待办。

<a id="pr5"></a>

## 7. PR 5 · 打开原目标，显示实际代码来源

| 意图 | 实现 |
| --- | --- |
| 打开工作或在旁边看 | 复用 [useOpenWork](../apps/web/src/features/assistant/work-navigation.ts) 和 `openCollaboration`，指定的 PPT 页、问答轮次和任务节点优先于上次阅读位置。主动删除仍在看的 PPT 页后回到该文稿，已改选其他页时保留新选择。重新打开已删除页的历史引用时保留失效提示。返回讨论时若已在分屏继续输入，迟到的消息只定位，不夺走编辑焦点 |
| 看子工作区变更或终端 | [工作区对话框](../apps/web/src/features/assistant/development-workspaces.tsx)复用[工作区活动](../apps/web/src/features/assistant/workspace-activity.tsx)的 [originalSession](../apps/web/src/features/assistant/reading-position.ts) 处理，路由和面板指向同一持有者。旧委派链接仍回父会话看过程 |
| 打开个人记录 | 复用 PR 3、4 的定位方法，在已有 `/workbench` 上按 ID 打开笔记、报告或待办。顺延后读实际日期，工作志按日期。目标已删时明确提示，保留返回路径 |

[工作区列表](../packages/server/src/modules/assistant/assistant.workspaces.ts)顶层描述主目录，`items` 只列隔离目录。[代码来源选择器](../apps/web/src/features/projects/code-source.tsx)统一计算显示与请求。用户在同项目的明确选择优先。当前直接开发会话显示主目录和分支，保留绑定的 `workspaceId`。独立页面选择主目录传 `main: true`。隔离目录传原 ID，失效时明确改选。加载失败与目录失效分别显示。

[统一搜索](../packages/server/src/modules/search/search.service.ts)按标题返回 PPT 页和任务节点，问答保留具体轮次。工作台历史只记录所选对象，打开待办时重新读取实际日期。搜索有多个异步来源时，保持高亮项可见。新增命中和位置变化不能替换回车目标。指定项目的独立 PPT 页等项目和关联资料核对完成，失效后可改选，不清空用户输入。

**删除**对话框自行拼接的子会话地址、面板重复定位、把隔离目录列表当成全部来源的判断，以及目标不明确时自动改选首项的路径。保留原工作区校验和历史链接语义。

| 编号 | 操作与通过条件 |
| --- | --- |
| 09 · P2 | 主目录 Build 发起知识问答，核对可用标签、分支、实际工作区 ID 和答案证据。两目录放不同样本，改选后读对内容，隔离目录释放后不静默转到主目录。 |
| 10 · P2 | 在隔离子目录单独改一个文件。两个入口都直达该文件差异，终端到实际持有者。点击目录中的终端数时重读当前列表，仅对唯一运行项直达。普通新标签保留选择和新建入口，先前的目录请求不能代替后来的选择。普通委派链接仍回父会话。 |
| 5A | 从搜索与历史引用打开具体页、节点、已顺延待办与周报。后退、返回原讨论及目标已删除时均不误选其他记录。主动删除与后台刷新交错、等待删除期间改选下一页时，核对实际页 ID 和返回位置。 |

扩展[协作资料](../e2e/collaboration-materials.browser.spec.ts)、[工作区活动](../e2e/assistant-workspace-activity.browser.spec.ts)与[统一导航](../e2e/unified-navigation.browser.spec.ts)，用真实临时 Git 目录核对内容。

<a id="pr6"></a>

## 8. PR 6 · 操作反馈与联合验收

[今日卡](../apps/web/src/features/workbench/today-view.tsx)、[报告页](../apps/web/src/features/workbench/reports-view.tsx)和[导出预览](../apps/web/src/features/workbench/export-markdown-dialog.tsx)共用[工作台复制方法](../apps/web/src/features/workbench/workbench-copy.tsx)，在同一窗口按点击顺序写入，保留各自的纯文本或 Markdown 格式。等写入成功后再提示。被拒绝或接口不可用时说明失败，正文仍可选取。编辑失败在原处显示，生成进度留在发起处，后台结果不抢焦点。

**删除**忽略剪贴板 Promise 的路径、点击即成功的提示、重复通知及不用的[文案](../apps/web/src/copy/personal-workbench.ts)。不另建通知中心，不接备用剪贴板实现。

| 编号 | 操作与通过条件 |
| --- | --- |
| 12 · P2 | 模拟写入延迟、成功、拒绝及接口缺失。等待中不提示成功，成功后内容与目标和格式一致。失败时原剪贴板不变、原文可选、没有未处理的 Promise 拒绝。 |
| 6A | 亮暗主题、窄窗及键盘操作下，保存错误可见，后台完成不改变输入焦点，不遮挡正文和附件。项目和模板长名不挤掉操作按钮，长菜单首尾可用，滚走的待办不会被回车误删。键盘保存 PPT 时能核对同一字段的最新值。会话初次读取期间新增的等待能查看和取消，不影响后续草稿。 |

[随手记](../apps/web/src/features/workbench/quick-capture-dialog.tsx)和[模板与定时](../apps/web/src/features/workbench/templates-schedule-dialog.tsx)打开时直接出现在视口内。取消回到原入口，交给助手后焦点留在助手输入框。菜单与快捷键共用一份随手记，移除重复挂载和失效的弹窗样式名。模板列表刷新不再重填正在编辑的字段。保存时继续输入，旧回执保留后续修改。[定时设置](../apps/web/src/features/workbench/report-schedule.tsx)按输入顺序写入，失败后核对原值与提示。

[开发弹窗](../e2e/unified-workbench.browser.spec.ts)在入场和按钮颜色过渡结束后检查文字对比度，确认目录占用和实施按钮确实参与检查。

主会话与侧栏沿用[消息跟随规则](25-conversation-stream.md#41-固定大小的盒子)。在[回看和跟随](../e2e/shell-assistant-scroll.browser.spec.ts)间切换，保持消息可见范围与滚动终点不变。操作刚滚到下边缘时，「回到最新」出现后仍能在[原处答复](../e2e/assistant-permission-history.browser.spec.ts)。

主页和工作台的[待处理提醒](../apps/web/src/features/companion/companion-notice.tsx)在窗口底部占用独立空间，保留详情与关闭操作。无需先关闭提醒即可点击关联任务、编辑原稿或添加附件。[协作布局回归](../e2e/collaboration-layout.browser.spec.ts)检查主区、侧栏、输入焦点和页面往返。

[会话定时](../e2e/shell-assistant-timers.browser.spec.ts)收到更新事件时使用已有的首读刷新逻辑，避免旧列表漏掉刚建立的等待。[操作反馈回归](../e2e/workbench-feedback.browser.spec.ts)核对连续点击、切页与延迟写入后的剪贴板、原文和焦点。[界面记录](review/work-continuity-59/README.md)使用临时项目及测试数据。

## 9. 删除与升级检查

- 每个 PR 先用原问题写出失败断言，再修正实现。在 PR 说明中给出根因、保留的唯一写入位置、已删除的调用方和验证结果。沿界面、助手工具、后台入口检查到实际落库。已替换的实现及无用导出、参数、样式、夹具同 PR 清理，不推迟到 PR 6。
- 报告只补 [58 §3.1](58-personal-workbench.md#report-fields) 中的人工标记和取证起点。沿用 drizzle-kit 增量迁移，不改 [0088](../packages/server/migrations/0088_personal_workbench.sql)。在旧库夹具上升级一次，检查旧报告正文、定稿状态、建议、搜索、导出和首次定时行为。原有发布回退流程不变。
- 按实际改动同步 [08](08-enums-and-errors.md)、[09](09-state-machines.md)、[10](10-data-model.md)、[11](11-api.md)、[12](12-mcp-tools.md) 与 [57D](design/unified-main-agent/tool-scopes.md)。改动 UI 附亮暗主题截图。每个 PR 运行相关测试并通过既有 `PR checks`。

## 10. 整批验收

按 [07](07-testing-standards.md) 选择最合适的测试层，时序用可控时钟、延迟响应和可观察结果。各 PR 已覆盖的边界不在 Electron 重跑一遍。沿用[日常桌面旅程](../e2e/daily-workbench.electron.spec.ts)与[协作桌面旅程](../e2e/collaboration-journey.electron.spec.ts)的夹具，拆为三段可独立启动的短旅程。

| 旅程 | 连续操作 | 终点证据 |
| --- | --- | --- |
| [会话与开发](../e2e/continuity-development.electron.spec.ts) | B 留草稿 → 转交 A 的待办 → 连续发送 → 查看子目录变更 | 真正接收的会话、附件和文件差异正确，B 草稿仍在 |
| [编辑与返回](../e2e/continuity-editing.electron.spec.ts) | 分屏改标题 → AI 改要点 → 返回保存 → 笔记和报告切页 | 重读同一页与原笔记、报告，修改完整 |
| [收工和次日](../e2e/continuity-evening.electron.spec.ts) | 生成日报 → 手工修订 → 安排明日事项 → 定时触发 → 重启并顺延 | 人工结论仍在，原待办保持 ID，新建议只建一次 |

在同一整合提交运行 `pnpm verify`、`pnpm e2e`、`pnpm test:oc`、`pnpm e2e:electron`。用真实模型分别核对一次页面整理和一次主会话更新，读回报告、证据和人工限定语。跨工作日的完整故事留作人工体验，不串成单条自动化测试。

交付时逐项登记 01–12 对应的 PR、回归用例和结果，附旧逻辑清理及旧库检查结论。区分浏览器、Electron、真实模型和未验证部分。所有编号的验收目标和三段衔接都通过才算完成。
