# 18 · 知识问答（v1.1）

> 状态：**v1.1 已实现**（任务 K-01…K-11；流式回答与模型选择为 K-12…K-15，见 [05](05-dev-plan.md#v11--知识问答)）。用户已确认 D67（2026-10-22：范围按对话固定、研究员不提问维持，回答改为流式，新增模型选择）与 D69；D68 中研究不计入调度并发一项仍待确认。

## 1. 定位

用户针对一个项目提问（「退款金额在哪里四舍五入？」），只读的**知识研究员**去查项目资料，给出**带引用的回答**：每个结论后面有引用编号，点开就是原文。

- **资料来源**：代码、文档、项目设计、数据库（项目关联的连接），提问时可以勾选范围；**网络检索**单独一个开关，默认关闭。
- **全程只读**：研究员不能改文件、不能写 Git、数据库只走只读查询；它在项目主仓库里工作，不建 worktree。
- **研究过程可见**：理解问题 → 检索资料 → 读取原文 → 组织回答，默认折叠成一行。
- **对话记录**：每次提问及其续问组成一个对话，可以回到任意对话继续追问。
- **不是第二套执行机制**：一次提问 = 一次 `research` 类尝试（[12](12-mcp-tools.md)），会话、超时、提醒、中断、会话流、权限请求都复用尝试模块；答案经执行 MCP 的 `submit_answer` 提交，后端校验引用后才算完成。

首屏显示输入框、资料范围和示例问题。在当前问答页点「显示详细信息」可查看会话流、用量和模型。

## 2. 页面与交互

### 2.1 知识问答 `/knowledge`、`/knowledge/:conversationId`

设计参考 `originals/main/pages/knowledge.html`（REVIEW 第 14 节）。去掉设计稿中的角色证据、外观冻结、版本核对、相关度分数这类状态（D11 的精神：本地同步写，不核对）。

**首屏（没有对话时）**

- 研究员图标 + 标题「关于这个项目，你想了解什么？」+ 一句说明「从代码、文档、项目设计和数据库中查找依据。」
- 项目选择（只有一个项目时直接显示其名称）。
- 输入框：`Enter` 发送、`Shift+Enter` 换行。
- 输入框下方一行资料范围：「将从 代码 · 文档 · 项目设计（1） · 数据库（2）中查找依据 · 网络检索关闭」，点击打开**资料来源**弹层。项目设计显示当前项目已保存的设计数。没有关联数据库时「数据库」不可选并说明原因，另有独立的「网络检索」开关，说明「打开后研究员可以访问公开网页，问题内容会发给搜索服务」（离线环境下为「只能读内网网页（按完整地址打开），不能网络搜索」，D168）。四项均关闭时不能发送。代码、文档、项目设计默认开启，数据库有连接时开启，网络检索默认关闭。页面、助手和操作均采用服务端默认值。
- 提问框可选择本次新建对话的「权限」。默认「始终询问」，也可选「帮我批准」或「完全访问」。
- 三个示例问题（固定文案，点击填入输入框）。

**对话中**

- 顶栏：项目名（锁定图标，悬停说明「对话开始后项目与资料范围不可更换，新建对话后可以切换」）、「对话记录」、「新建对话」。提问框显示当前对话的权限档位，一轮结束后可单独调整，后续追问继续使用该对话保存的档位。换模型与权限档位独立。
- 每一轮：用户的问题气泡 → 研究过程卡 → 回答。
- **研究过程卡**：就是这一轮尝试的会话流盒子（25 §3，高 300px，内部滚动）：研究中展开，标题行显示四个阶段（当前阶段高亮，检索次数、「引用有误，正在修正」），盒子里是研究员的思考、检索与读取的动作；有了回答（或停止、失败）就收起为一行「研究过程 · 读取 N 份原文 · 用时 X 秒」，可再展开。阶段由会话流推导（前端纯函数 `researchSteps(entries)`，不需要模型额外报告）：
  | 阶段 | 依据（会话流中的工具调用） |
  | --- | --- |
  | 理解问题 | 第一个工具调用之前 |
  | 检索资料 | `grep` `glob` `list` `codesearch` `websearch`、bash 的 `rg` `grep` `find` `ls` `git grep` `git log`、`db_list_connections` `db_describe`：显示次数 |
  | 读取原文 | `read`、bash 的 `cat` `head` `tail` `git show`、`webfetch`、`db_query`：逐个列出文件 / 网址 / 查询 |
  | 组织回答 | 调用 `submit_answer` 之后；被拒绝时显示「引用有误，正在修正」 |
  `report_progress` 的最新一句（尝试的「当前进展」）显示在卡片标题旁。
- **回答（流式，D67 ②）**：研究员查完资料后先把回答作为普通正文写出，界面边写边显示这份**草稿**；草稿中的引用编号渲染为灰色的「待核对」，不可点击（§5.5）。`submit_answer` 通过引用校验后，以提交的正文替换草稿，编号变为可点击的上标，回答下方列出引用卡（编号、文件路径与行号 / 设计章节标题 / 连接与查询 / 网页标题，点击同样打开原文）。校验失败时草稿保持「待核对」，研究过程卡显示「引用有误，正在修正」，以修正后通过校验的版本为准；未经校验的编号永远不会变成可点击。
- **模型（D67 ④）**：输入框角落有一个小的模型选择，选项为 opencode 的 provider 列表（与角色页同源），默认 `ai.defaultModel`，未设置时为「默认模型」（opencode 自己的默认）。每一轮可以换模型，续问也可以；这一轮的模型显示在研究员一行与对话记录中。
- **停止**：研究中输入框右侧的按钮变为「停止」，停止后这一轮显示「已停止」；已写出的草稿保留，标为「已停止，引用未核对」，可以「重新提问」（同一问题作为新一轮）。
- **失败**（未提交、超时、会话出错、应用重启中断）：显示原因（按错误码的文案）与「重新提问」。
- **等待你允许**：需要人工处理的权限请求进入「需要你处理」（03 §2.5）；这一轮显示「等待你允许一条命令」与「去处理」链接。
- 一个对话同时只有一轮在研究；研究中输入框可以输入但不能发送。

**引用原文面板**

- 点击引用编号或引用卡，右侧推入原文面板（宽 520，主区域收窄，不遮住回答）；回答中对应编号同步高亮。
- 文件：路径、行号区间、原文窗口（引用区间前后各 `KNOWLEDGE_SOURCE_CONTEXT_LINES` 行，带行号），被引用的行高亮并滚动到可见；文件在回答之后被改过时显示「这段原文在回答之后有改动，以下为当前内容」。文件已删除或移出项目时显示错误态。
- 项目设计：显示章节标题和回答时保存的原摘录。内容更新或章节被移除时分别显示「原文已更新」「原文已删除」。现有章节可通过「打开设计章节」跳转。
- 数据库引用保留连接名、查询时指定的库名和 SQL。打开时按原选库以只读方式重新执行（`KNOWLEDGE_QUERY_ROWS` 行），显示列与行；连接失败按错误码显示。
- 网页：标题与网址，「在浏览器中打开」（`openExternal`）。
- 「上一处 / 下一处」在这一轮的引用之间切换；`Esc` 或关闭按钮收起，焦点回到原编号。

**详细信息**（「显示详细信息」`?details=true`）：研究过程卡的会话流显示原始记录（发给研究员的消息、动作的原始输入输出，25 §5），每一轮下方多一行模型与用量（tokens、成本；离线环境不显示成本，D181）。

### 2.2 对话记录 `/knowledge/history`

设计参考 `knowledge-history.html`（REVIEW 第 15 节），收敛为：

- 工具条：搜索框（搜问题与回答内容）+ 项目下拉。不设状态分段（研究中的对话很少，行内状态徽标足够）。
- 列表按「今天 / 昨天 / 更早」分组，每行：状态图标、标题（第一次提问）、最后一轮的回答摘要一行（研究中显示「研究中」，失败显示原因）、状态徽标 · 项目 · 轮数 · N 处引用、右侧时间。整行可点，回到该对话继续追问。
- 状态：加载中、空（「还没有对话」+「去提问」）、搜索无结果、加载失败（`ErrorState`）。游标分页「加载更多」（与任务列表相同）。
- 删除对话：行尾菜单，确认对话框（研究中的对话需先停止）。

### 2.3 导航

从侧栏「更多 → 知识问答」或命令面板进入。从问答页顶栏可打开历史记录（`/knowledge/history`）。

### 2.4 据此开始任务

已校验回答提供「据此开始任务」。用户选取原文与引用、修改需求并选择流程，再进入预填的主页任务表单。任务表单展示已保存的资料，可在来源项目内切换流程或移除资料。选择的引用按原编号保留。文件、设计和网页使用回答时已存的摘录，数据库保留连接名、指定的库名及 SQL 作为出处。

资料按已有附件机制绑定。任务页可以查看这份快照并打开来源问答的具体轮次。删除问答后，已经绑定的资料仍可查看。取消对话框时不会保存资料，进入表单后放弃的未绑定附件由现有清理任务回收。

### 2.5 在助手工作台提问

从「发起协作」选择「知识问答」，预填当前项目和选中的消息或输入草稿。可以改问题、换项目、核对资料范围、模型和问答权限。资料选项随所选项目读取，切回已编辑的项目时保留它自己的选择。无关联数据库时仍禁用数据库。取消后留存本次草稿，空白页此时还没有创建会话。

用户提交时，`POST /assistant/collaborations/knowledge` 将来源和问题交给原有知识问答流程。模型自行调用工具时仍按 §4a 处理。研究进度、权限请求、引用校验与停止均沿用 §2.1。在主页点协作项或消息卡会打开同一知识对话的工作台标签。右侧点编号可读原文，按 Esc 先回到答案。追问沿用原知识对话与资料范围，既有答案只按原调用关系回送一次。关标签不停止研究。

「打开完整问答」保留正在查看的引用。搜索和历史引用指定轮次时，等目标随最新详情载入后再定位。原文未展开时，后续手动滚动更新阅读位置，再点同一引用仍回到指定轮次。「返回原讨论」按来源会话与消息定位。来源删除后，仍可在完整页查阅和追问。原本独立发起的知识问答不因被浏览而归入某个助手会话。

## 3. 数据模型

迁移 `0009_knowledge`（编号接在助手的 `0008` 之后）。

### knowledge_conversations

| 列 | 类型 | 说明 |
| --- | --- | --- |
| id | TEXT PK | |
| project_id | TEXT → projects，CASCADE | 对话开始后不可更换 |
| workspace_id | TEXT NULL | 首问选定的项目工作区。释放后保留 ID，未选及旧问答为空 |
| title | TEXT | 第一次提问的首行（`KNOWLEDGE_TITLE_MAX_CHARS`） |
| sources | TEXT(JSON) | `KnowledgeSources`：`{ code, docs, database, web, design? }`，均为布尔；对话开始后固定（D67） |
| permission_mode | TEXT NOT NULL DEFAULT `ask` | `PermissionMode`。新建和升级旧记录均默认 `ask`，助手发起的新对话在创建时写入继承的档位。 |
| created_at / updated_at | INTEGER | `updated_at` 随每一轮的创建、结束及权限档位修改更新，列表按它倒序 |

索引：`(project_id)`、`(updated_at)`。

### knowledge_turns

| 列 | 类型 | 说明 |
| --- | --- | --- |
| id | TEXT PK | |
| conversation_id | TEXT → knowledge_conversations，CASCADE | |
| seq | INTEGER | 对话内序号，从 1 起 |
| question | TEXT | `KNOWLEDGE_QUESTION_MAX_CHARS` |
| code_location | TEXT(JSON) NULL | 检出复核后记录实际启动位置 `{branch, head}`。没有启动或旧轮次可空 |
| attempt_id | TEXT → attempts | 这一轮的 `research` 尝试；后端预先生成尝试 id，尝试行与本行在同一事务内写入（§5.3） |
| answer | TEXT NULL | `submit_answer` 通过后写入（Markdown，含 `[n]`） |
| citations | TEXT(JSON) NULL | `Citation[]`（§6），与 answer 同时写入 |
| created_at / answered_at | INTEGER | |

索引：`(conversation_id, seq)` 唯一、`(attempt_id)`。

- **这一轮的状态不单独存**，由尝试状态推导（`knowledgeTurnStatusOf(attemptStatus)`，`shared/enums/knowledge.ts`）：`starting` / `running` → `researching`；`succeeded` → `answered`；`aborted` → `stopped`；`failed` / `interrupted` → `failed`（原因为尝试的 `error`）。尝试状态只经尝试状态机改变，这里只是投影，不另设状态机。
- 会话流就是尝试的会话流：`<数据目录>/runs/knowledge/<attemptId>.jsonl`（10 §3；`task_id` 为空的尝试中 `research` 类放 `runs/knowledge/`，调试尝试仍在 `runs/debug/`）。
- 研究尝试的 `task_id`、`node_id`、`role_id` 为空，`directory` 为该问答选定的工作区或项目仓库路径；`model` 记录这一轮实际选用的模型。

旧库可能只保存了问答标题与资料范围。列表保留这条记录和原有排序，显示 0 轮及未启动原因（`latest.status = failed`，`latest.error.code = KNOWLEDGE_NOT_STARTED`），没有模型、答案或引用。详情的 `turns` 为空。用户可以在原问答中输入完整问题，发送后才有第 1 轮。启动应用、翻页和查看详情都不会重发问题。

**删除**：删除对话 = 删除其轮次，再删除这些轮次的尝试（尝试模块同时删除会话流文件；权限请求条目随尝试级联删除）。研究中的对话不能删除（`KNOWLEDGE_CONVERSATION_BUSY`）。删除项目时（`tasks.deleteProject`）同样先检查项目没有研究中的对话，再在同一事务里删除项目的全部对话与其尝试。

## 4. API（操作清单）

契约在 `shared/operations/knowledge.ts`、DTO 在 `shared/contracts/api/knowledge.ts`；全部 `palette: false`。权限档位修改和回答资料快照只由界面调用；其他操作向助手开放，助手工具的普通写入按 D65 处理，critical 每次确认。

| 操作 | HTTP | 风险 | 说明 |
| --- | --- | --- | --- |
| `knowledge.list` | `GET /knowledge/conversations?projectId&query&limit&cursor` | read | 对话列表（`KnowledgeConversationSummaryDTO`），按 `updated_at` 倒序，游标分页；`query` 匹配问题与回答 |
| `knowledge.get` | `GET /knowledge/conversations/:id` | read | 对话详情：项目、范围、权限档位、全部轮次（`KnowledgeTurnDTO`） |
| `knowledge.sourceOptions` | `GET /knowledge/projects/:projectId/sources` | read | 按项目返回 `{ defaults, databaseCount, designCount }`，用于首屏选择器 |
| `knowledge.ask` | `POST /knowledge/conversations` `{ projectId, workspaceId?, main?, question, sources?, model?, permissionMode? }` | read | 新建对话并开始第一轮，返回详情（201）。省略整个 `sources` 时按项目计算默认值。界面省略权限时使用 `ask` |
| `knowledge.followUp` | `POST /knowledge/conversations/:id/turns` `{ question, model? }` | read | 续问：同一会话的新一轮；上一轮还在研究 → `KNOWLEDGE_CONVERSATION_BUSY` |
| `knowledge.setPermissionMode` | `PATCH /knowledge/conversations/:id/permission-mode` `{ permissionMode }` | critical | 修改该知识对话的权限档位并返回详情；仅界面调用，之后的新权限请求采用新设置，已挂起的权限卡继续等待用户 |
| `knowledge.stop` | `POST /knowledge/conversations/:id/stop` | write | 中止研究中的一轮（尝试 `aborted`）；没有研究中的一轮 → `STATE_TRANSITION_INVALID` |
| `knowledge.delete` | `DELETE /knowledge/conversations/:id` | critical | 删除对话（§3） |
| `knowledge.citation` | `GET /knowledge/turns/:turnId/citations/:index` | read | 一处引用的原文（§6.3）；`index` 从 1 起 |

```ts
type KnowledgeSources = { code: boolean; docs: boolean; database: boolean; web: boolean; design?: boolean };   // code|docs|database|design 至少一项

type KnowledgeTurnDTO = {
  id: string; seq: number; question: string;
  status: KnowledgeTurnStatus;                 // researching | answered | stopped | failed
  model: string | null;                         // 这一轮的模型（研究尝试的 model 列）；null = opencode 默认
  attempt: AttemptSummaryDTO;                   // 进展、错误、用时；会话流按 attempt.id 读取
  awaitingInput: boolean;                       // 有待处理的权限请求
  answer: string | null;
  citations: CitationDTO[];                     // §6.1，回答前为空
  createdAt: number; answeredAt: number | null;
};

type KnowledgeConversationDTO = {
  id: string; title: string; sources: KnowledgeSources; permissionMode: PermissionMode;
  project: { id: string; name: string; repoPath: string; databaseCount: number; designCount: number };   // 研究过程中的文件路径相对 repoPath 显示
  turns: KnowledgeTurnDTO[];
  createdAt: number; updatedAt: number;
};

type KnowledgeConversationSummaryDTO = {
  id: string; title: string; project: { id: string; name: string };
  turnCount: number;
  permissionMode: PermissionMode;
  latest: { status: KnowledgeTurnStatus; model: string | null; answerExcerpt: string | null; citationCount: number; error: ErrorInfo | null };
  updatedAt: number;
};
```

- `model`：`provider/model`、`null`（opencode 默认）或省略（`ai.defaultModel`）；格式不对 → `VALIDATION_FAILED`。
- 发起时 opencode 未就绪 → `OPENCODE_NOT_READY`（503），什么都不写。
- 项目没有关联数据库却勾选了 `database` → `VALIDATION_FAILED`（`details.issues` 指向 `sources.database`）。
- SSE：`knowledge.updated { conversationId }`（新一轮、提交答案、尝试结束、修改权限或删除时发出），界面据此刷新对话与列表；研究过程的实时片段沿用 `attempt.transcript` 与 `attempt.updated`。

### 4a. 应用助手调用知识问答

用户要求助手能直接提问（D68）。`knowledge.ask` 与 `knowledge.followUp` 为 read：只读项目，不需要确认卡片；契约声明 `produces: knowledge_conversation`（D66）。研究可能要几分钟，助手的工具调用不阻塞，沿用确认流程「结果作为下一条消息」的模式（15 §4）：

1. 助手调用 `knowledge_ask`（或 `knowledge_followUp`）。助手发起的新知识对话由后端继承当前助手对话已保存的权限档位，模型工具参数不接受 `permissionMode`。助手追问现有知识对话时继续使用该知识对话的档位。若超出发起会话的当前上限或属于另一绑定项目，拒绝追问，允许在原知识页继续。新提问和追问均在领取模型名额和原生会话恢复后复核权限。操作照常执行；工具不返回对话 DTO，而是立即返回 `{ status: 'researching', knowledge_conversation_id, instruction }`，`instruction` 让模型告诉用户正在查资料并结束本轮。助手模块记下「这一轮由哪个助手对话等待」（内存中；应用重启会中断研究本身，结果仍可在知识问答页看到）。
   从助手表单或工具新建问答时，事务外预读原讨论的消息序号。写入时复查原讨论，知识对话、首轮、研究尝试和来源位置在同一事务保存。最后向原讨论的 JSONL 追加一条导航卡片（`entity_ref`）。追加失败时回滚数据库写入，撤回排队，返回 `ASSISTANT_SOURCE_WRITE_FAILED`。若追加后数据库提交失败，撤回本次卡片并恢复序号，保留此前历史。事务提交后才推送卡片、启动研究。研究启动期间删除原讨论，新建请求仍返回已创建的知识对话 ID，回答可在问答页查看，不再向已删除的讨论回送。
2. 这一轮结束时（知识模块 `onTurnEnded`），后端把消息发回原助手会话（会话忙时等本轮结束，`deliver`）：
   - 回答（`assistant-knowledge-answered.md`）：问题、带 `[n]` 的回答、引用列表（`[n] 路径 第 a–b 行 — link: /knowledge/<id>?turn=<turnId>&cite=<n>`），以及对话页面链接 `/knowledge/<id>`（即 `open_page` 的 `knowledge_conversation` 页面）；要求模型把提到的引用写成 `[[n]](link)` 形式的 Markdown 链接，并在结尾附上对话页面链接。
   - 失败、停止（`assistant-knowledge-failed.md`）：状态、错误码与原因、对话页面链接。
3. 助手面板中以 `/` 开头的链接在应用内导航（面板保持打开）：点引用即打开知识问答页并推入该处原文；当前讨论产生的问答卡片点「打开」进入原讨论的「知识问答」标签，再点「打开完整问答」可到业务页。链接地址由 `knowledgeLink()`（`shared/knowledge/citations.ts`）生成，与前端路由一致。
4. `AssistantPage` 增加 `knowledge`、`knowledge_conversation`（参数 `knowledgeConversationId`）、`knowledge_history`：助手知道用户正在看哪个知识对话，也能用 `open_page` 打开它。

## 5. 研究员 agent 与 MCP 工具

### 5.1 agent `aw-researcher`

注入到 opencode 配置（12 §2）：

```jsonc
"aw-researcher": { "mode": "primary", "description": "agent-workflow researcher", "prompt": "<protocol-research.md>",
  "permission": { "edit": "deny", "question": "deny", "webfetch": "deny", "websearch": "deny", "task": "deny",
                  "external_directory": "deny", "agent-workflow-app_*": "deny" } }
```

- `edit: deny`（opencode 的 write / patch 也归 edit 管）；原生 `question` deny（研究员不提问，见 §5.4）；`task` deny：子 agent 用自己的权限，可能可以写文件（「全程只读」）；助手 MCP 的工具 deny（D25）。
- 会话级规则（`session.create`）：bash 用 `readonlyBashRules()`（研究员不跑检查命令，也不继承项目额外的 Bash 放行）；网络开关打开时追加 `webfetch *` 与 `websearch *` 的 allow（离线环境只追加 `webfetch *`，首条消息的资料说明写明只能读内网网页、没有网络搜索，D168）。opencode 把 agent 规则与会话规则合并后取最后匹配（被整体 deny 的工具从工具列表中去掉，1.19 实测见 12 §8），所以开关关闭时模型看不到这两个工具。
- [代码来源选择器](../apps/web/src/features/projects/code-source.tsx)把同一选择用于显示和请求。当前项目直接开发会话保留绑定的主目录 `workspaceId`，隔离目录传所选登记 ID。同项目明确改选主目录和独立页面默认主目录均传 `main: true`。目录列表失败时可重试，失效时重新选择。同一项目的显式选择优先于会话默认值。
- 会话 `directory` 为首问选定的代码工作区，未选择时使用项目仓库。`external_directory: deny` 挡住仓库外的读取。追问会重新核对同一登记和先前尝试的目录，模型出队时还会复核本次请求的分支。
- 文件摘录、引用窗口和 `project.repoPath` 使用这份问答的来源。工作区失效时仍可查看答案与摘录，重读文件或继续提问会报告来源不可用。数据库、网页和已保存的设计章节仍按原来的项目与资料授权读取。
- 网络开关打开时，研究员还能用执行 MCP 的浏览器工具读需要登录或需要浏览器渲染的网页（v1.3，29 §2.8、12 §6.17）：只能打开网站（按设置的网站规则，默认只读），不能打开预览；开关关闭时这些工具返回 `MCP_TOOL_NOT_ALLOWED`。
- 尝试模块的 `agent` 参数从 `RoleBaseAgent` 扩为 `SessionAgent`（`planner | executor | reviewer | researcher`，`OPENCODE_AGENT_NAME` 随之扩展）；角色的基础类型仍只有前三个。
- 知识问答使用内置角色 `knowledge_manager`（「知识管理员」，仅配置模型、思考强度与提示词，不可分配工作流步骤或绑定执行技能）。单轮未显式指定模型时优先使用该角色的模型与思考强度，角色未配置模型时回退到 `ai.defaultModel`；单轮显式指定其他模型时覆盖角色模型。

### 研究员权限范围

权限档位只决定允许范围内的原生请求怎样进入审批。研究员的只读角色规则、资料来源和对话归属决定可用工具和引用范围。角色直接禁用的原生工具维持禁用；完全访问可以通过已启用的 Bash 运行任意本机命令。数据库须在本对话资料范围内并绑定到当前项目，数据库工具按只读方式使用；网页访问继续受网络开关、离线设置及网站规则约束。代码与文档的资料选择用于研究提示、「帮我批准」的 Bash 范围核验和引用校验。两者都未选时，原生读取、检索、命令和 Office 文件工具关闭，设计与数据库继续按选择的范围访问。若选择项目代码，原生读取使用 OpenCode 的实际工作目录限制。

原有只读白名单仍直接放行。收到新的 Bash 权限请求时按该对话当前档位处理。

| 档位 | 研究中的权限请求 |
| --- | --- |
| 始终询问 `ask` | 进入「需要你处理」，用户可批准本次或拒绝 |
| 帮我批准 `assisted` | 后端核对真实工具调用身份、完整命令与仓库内的实际工作目录。确认属于支持的仓库内只读查询后才交审批员；审批员使用自己的角色模型，只能批准本次，无法核实则由用户处理 |
| 完全访问 `full` | 自动批准每个新权限请求，包括 Bash 和 Python 脚本；脚本可读取和修改文件 |

「帮我批准」处理已核实的 Git 仓库信息查询，以及读取项目普通文件、查看文件信息和计算校验值的命令。后端仅接受支持的命令及参数形式，并验证权限事件、实际工具调用、工作目录和文件的真实路径。对话至少选中代码或文档才能使用这条自动审批路径。文件参数必须是相对路径，原路径及符号链接解析后的真实路径都须位于项目内、避开 `.git` 并符合勾选的来源。无法核实的请求交给用户处理。知识问答的人工 Bash 确认可批准本次，无法保存会话、任务或项目授权。接口允许研究期间更新档位；新请求采用新值，已显示的人工审批保持待处理。

项目内的源码搜索和文本比对也按上述来源核验。后端读取完整 Bash 调用，逐段识别对具体文件的 `grep` 搜索、标准输出过滤和 `comm` 比对，并检查比对用的第二份文件。整条管道通过后才可自动批准本次。

### 5.2 尝试类型 `research`

- `AttemptKind.Research`；提交工具 `ATTEMPT_SUBMIT_TOOL.research = submit_answer`；`nudge.md` 照常提醒；超时用 `attempt.timeoutMinutes`。
- 模型：这一轮的 `model`（请求给出的，或 `ai.defaultModel`）记录在研究尝试上并随每条消息发送；续问可以换模型（`continueSession` 带新模型），同一 opencode 会话里前后轮可以是不同模型。
- 保存的来源启用 design 时，研究员可用 search_designs 与 read_design_section 查询当前项目。问答会话传入 `side: old` 返回 `MCP_TOOL_NOT_ALLOWED`。项目有就绪设计时，首轮附架构、交易链路、数据模型与 SQL 各类最近一份的标题和基线，以及同类其余已完成份数。旧会话缺少 design 时视为未授权。展开文件原文仍须选择代码或文档。选择设计且同时关闭代码和文档时，会话禁用原生仓库读取、搜索与 Bash，并由后端拒绝 read_office_file。
- 首条消息 `start-research.md`：项目名、问题、本对话的资料范围（勾选项、关联数据库名称、网络开关）、引用规则（§6）；续问 `research-followup.md`：新问题，提醒仍需 `submit_answer`。
- 不计入调度器的并发上限（D68：研究是用户当场发起、等着看的）。

### 5.3 一轮的生命周期

1. `ask` / `followUp`：校验 → 生成尝试 id → `attempts.start({ id, kind: research, agent: researcher, … })`（第一轮）或 `attempts.continueSession(previousAttemptId, { id, … })`（续问：沿用上一轮的 opencode 会话并重设研究员的只读及网络规则，模型保留此前上下文；上一轮没有会话时新开）。两者先在同一事务内写入尝试行和轮次行，提交后才会请求模型，保证会话里最早的 MCP 调用也能找到这一轮。
2. 模型用原生 read / grep / glob / 只读 bash、`db_*` 工具（数据库在范围内时）、网络工具（打开时）研究，最后调用 `submit_answer`。
3. `submit_answer` 校验引用（§6.2）：不通过 → `KNOWLEDGE_CITATION_INVALID` + 每处问题的 hint，模型修正后重提；通过 → 在一个事务里写入 answer / citations 并 `attempts.markSubmitted`，发 `knowledge.updated`。
4. 尝试结束（任何终态）时知识模块经 `attempts.onSignal('ended')` 更新对话的 `updated_at` 并发 `knowledge.updated`。

### 5.4 MCP 工具

| 工具 | `research` 中的行为 |
| --- | --- |
| `submit_answer` | **新增，仅 research**：提交回答与引用（§6） |
| `report_progress` | 允许；最新一句显示在研究过程卡上 |
| `db_list_connections` / `db_describe` / `db_query` | 允许；连接来自对话的项目。范围不含数据库时 `db_list_connections` 返回空列表，其他两个返回 `DB_CONNECTION_NOT_FOUND`（与调试尝试相同） |
| `get_task_context` `get_node_output` `get_task_diff` `submit_*` `ask_user` | 不允许（`MCP_TOOL_NOT_ALLOWED`）。研究员不向用户提问：问题有歧义时在回答里写明理解与假设 |

### 5.5 流式回答（D67 ②）

- **研究员怎么写**：协议提示词要求研究期间不在工具调用之间写说明；查完后先把完整回答作为正文写出（Markdown，`[n]` 标注），**然后**调用 `submit_answer` 提交同样的正文与引用。`submit_answer` 的契约不变，回答以提交的正文为准。
- **草稿怎么来**：研究尝试的会话流照常记录模型正文（`text` 条目，同一 `partId` 多行），流式正文每增长 `TRANSCRIPT_TEXT_FLUSH_CHARS`（32）个字符就写一行增量并经 SSE `attempt.transcript` 推送（D104；原先研究尝试单独用 24 个字符的全文行），所以草稿持久化、刷新页面后还在、与工具调用保持先后顺序。草稿 = 最后一个（非 `submit_answer` 的）工具调用之后的 `text` 条目（`answerDraft(entries)`，`shared/knowledge/draft.ts`，前端与测试共用）：研究员在工具调用之间写的零星说明，随后的工具调用一到就不再算草稿。
- **显示规则**：研究中（含校验失败后修正中）显示草稿，编号灰色「待核对」；`answered` 显示提交的正文与可点击的引用；`stopped` / `failed` 有草稿时显示草稿与「已停止，引用未核对」。
- **tokens**：正文输出两遍（正文 + `submit_answer` 参数），多出的输出 tokens 约等于回答长度（数百到一千多）；研究阶段读文件的输入 tokens 通常是它的几十倍，影响很小。另一种做法是 `submit_answer` 只提交引用、回答取模型最后一段正文，省掉这部分 tokens，但模型的最后一段正文常夹带别的话，回答与校验对象可能不一致，所以不采用。
- 应用助手的异步调用（§4a）不变：助手收到的仍是通过校验后的最终回答。
- 模型不先写正文、直接提交时没有草稿，界面在提交通过后直接显示回答（不会出现未经校验的可点击引用）。live 中 `deepseek-v4.1-flash` 起初就这样做，首条消息与协议提示词随后写明「先写正文、再提交」的两步顺序，此后三次 live 都先流式写出正文（草稿与提交的回答一致）。

## 6. 引用

### 6.1 数据结构

`submit_answer` 输入（`shared/contracts/mcp/submit-answer.ts`）：

```ts
{
  answer: string;                 // Markdown，1…KNOWLEDGE_ANSWER_MAX_CHARS；用 [1] [2] 标注引用，编号 = citations 中的位置（从 1 起）
  citations: Array<               // 0…KNOWLEDGE_MAX_CITATIONS
    | { type: 'file'; path: string; start_line: number; end_line: number }   // 代码与文档：相对仓库根的路径 + 行号区间（含两端，从 1 起）
    | { type: 'design'; designId: string; sectionId: string; contentVersion: string; excerpt: string }
    | { type: 'database'; connection: string; database?: string; sql: string }                 // 数据库：连接名称 + 只读查询
    | { type: 'web'; url: string; title?: string }                          // 网页（仅网络开关打开时）
  >;
}
// 成功返回 { accepted: true }
```

存储与 DTO（`CitationDTO`）：`file` 另存 `excerpt`（校验时读出的被引用行，截断到 `KNOWLEDGE_EXCERPT_MAX_CHARS`）与 `source: 'code' | 'docs'`（`classifySource(path)`：扩展名为 `.md .mdx .markdown .txt .rst .adoc`，或任一级目录名为 `docs` / `doc` 时为文档，其余为代码；`KNOWLEDGE_DOC_EXTENSIONS`、`KNOWLEDGE_DOC_DIRS`，不分大小写）；`database` 原样；`web` 另存 `excerpt`（v1.3 B3，29 §2.8）：研究员在这次尝试里用浏览器工具读过这个地址（忽略 `#` 片段；请求的地址与跳转后的最终地址都算）时为它最后读到的页面正文（页面结构文本，去掉表头行），截断到 `KNOWLEDGE_EXCERPT_MAX_CHARS`；只用 `webfetch` 读的、以及 v1.3 之前的为 `null`。

设计引用保存项目、设计、章节、所读内容版本、章标题和原摘录。原摘录来自模型提交，须通过已读证据的逐字校验。

引用标注 `[n]` 的识别（`citationMarkers(answer)`，`shared/knowledge/citations.ts`，后端校验与前端渲染共用）：`[` 数字 `]` 且后面不是 `(`（不是 Markdown 链接），跳过代码块与行内代码。

### 6.2 校验（`KNOWLEDGE_CITATION_INVALID`，`details.problems[]`）

一次返回全部问题，每项 `{ code, citation?, message, hint, details? }`（`citation` 为从 1 起的编号）；子码 `CitationProblemCode` 与给模型的 hint `CITATION_PROBLEM_HINT` 在 `shared/errors/citation-problems.ts`：

| 子码 | 含义 | 给模型的 hint |
| --- | --- | --- |
| `OUTSIDE_PROJECT` | 路径是绝对路径、含 `..` 越出仓库、经符号链接指向仓库外，或位于 `.git/` 内 | 用相对仓库根的路径，只引用仓库内的文件 |
| `FILE_NOT_FOUND` | 文件不存在或不是普通文件 | 用 glob / ls 确认路径后再引用 |
| `LINE_OUT_OF_RANGE` | `start_line > end_line`，或 `end_line` 超过文件行数；`details.lineCount` | 按 read 工具显示的行号引用，不超过文件行数 |
| `RANGE_TOO_LONG` | 区间超过 `KNOWLEDGE_CITATION_MAX_LINES` 行 | 只引用支撑结论的那几行 |
| `SOURCE_NOT_SELECTED` | 引用的来源类别（代码 / 文档 / 项目设计 / 数据库 / 网页）不在这次提问的范围内 | 只引用范围内的资料 |
| `DESIGN_EXCERPT_UNREAD` | 本问答会话未读取所引章节及版本的连续原文 | 用 `read_design_section` 读取该章节，并逐字引用返回的原文 |
| `UNKNOWN_CONNECTION` | 连接名称不是项目关联的连接 | 用 `db_list_connections` 返回的名称 |
| `QUERY_NOT_READONLY` | SQL 不是单条只读语句（与 `db_query` 同一套检查，D58） | 只引用 SELECT / SHOW / DESCRIBE / EXPLAIN |
| `UNKNOWN_MARKER` | 回答中的 `[n]` 没有对应的引用 | 编号从 1 起，对应 citations 的位置 |
| `UNUSED_CITATION` | 某条引用在回答中没有被标注 | 在回答中标注它，或从 citations 中去掉 |

- 路径检查：`realpath(join(repo, path))` 必须位于 `realpath(repo)` 之内（06 §11），不在 `.git` 下；在后端读取，不信任模型给出的内容。
- `read_design_section` 在成功返回给研究会话前，将章节、内容版本和实际返回页同步写入该轮尝试的会话流。续问和重启后仍可核对同一问答会话的已读页。搜索结果、其他会话及未读页不能作为凭证，跨页摘录要求已读范围连续。
- 数据库引用不在提交时执行查询（打开原文时才执行，§6.3），只检查连接与只读。
- 无效引用从不静默丢弃：整次提交被拒绝，模型按 hint 修正后重提；同一尝试已成功提交后再调用 → `MCP_RESULT_ALREADY_SUBMITTED`。
- 没有引用的回答是允许的（例如「项目中没有找到相关实现」）。

### 6.3 读取原文 `knowledge.citation`

```ts
type CitationSourceDTO =
  | { type: 'file'; path: string; startLine: number; endLine: number;
      firstLine: number; lines: string[]; lineCount: number; changed: boolean }   // 窗口：区间前后各 KNOWLEDGE_SOURCE_CONTEXT_LINES 行
  | { type: 'design'; projectId: string; designId: string; sectionId: string; contentVersion: string;
      title: string; excerpt: string; state: 'current' | 'updated' | 'deleted' }
  | { type: 'database'; connection: string; database?: string; sql: string; result: DbQueryOutput }   // 只读重新执行，KNOWLEDGE_QUERY_ROWS 行
  | { type: 'web'; url: string; title: string | null; excerpt: string | null };   // excerpt 为回答时存下的正文摘录（v1.3）
```

- 只能读取**被引用过**的原文：路径来自已存的引用，读取时再做一次 §6.2 的路径检查（文件可能已被替换为指向仓库外的符号链接）；文件已不存在 → `KNOWLEDGE_SOURCE_UNAVAILABLE`（404）。`changed` = 当前区间内容与存下的 `excerpt` 不同。
- 设计引用始终展示回答时保存的摘录。当前内容版本不同时显示「原文已更新」，设计或章节移除时显示「原文已删除」。当前章节存在时可从引用原文跳转。
- 编号超出这一轮的引用数，或轮次不存在 → `KNOWLEDGE_CITATION_NOT_FOUND`（404）。
- 数据库连接已被取消关联或删除 → `DB_CONNECTION_NOT_FOUND`；查询失败按数据库错误码返回。

## 7. 枚举、常量、错误码（08）

- 枚举（`shared/enums/knowledge.ts`）：`KnowledgeTurnStatus`（`researching` `answered` `stopped` `failed`，`STATUS_TONE`：accent / ok / idle / fail）、`CitationType`（`file` `design` `database` `web`）、`DesignCitationState`、`KnowledgeSourceKind`（`code` `docs` `design` `database` `web`）、`CitationProblemCode`；`AttemptKind` 加 `research`；`SessionAgent`；`McpToolName.SubmitAnswer`；`ServerEventType.KnowledgeUpdated`。
- 常量：`OPENCODE_AGENT_NAME.researcher = 'aw-researcher'`、`KNOWLEDGE_DOC_DIRS`、`KNOWLEDGE_DOC_EXTENSIONS`；限制值 `KNOWLEDGE_QUESTION_MAX_CHARS`（4000）、`KNOWLEDGE_TITLE_MAX_CHARS`（80）、`KNOWLEDGE_ANSWER_MAX_CHARS`（20000）、`KNOWLEDGE_MAX_CITATIONS`（20）、`KNOWLEDGE_CITATION_MAX_LINES`（200）、`KNOWLEDGE_EXCERPT_MAX_CHARS`（4000）、`KNOWLEDGE_SOURCE_CONTEXT_LINES`（40）、`KNOWLEDGE_QUERY_ROWS`（50）、`KNOWLEDGE_ANSWER_EXCERPT_CHARS`（160）；列表分页沿用 `LIST_PAGE_DEFAULT` / `LIST_PAGE_MAX`。详见 08。
- 错误码：`KNOWLEDGE_CONVERSATION_NOT_FOUND`（404）、`KNOWLEDGE_NOT_STARTED`（409，停止没有轮次的旧问答）、`KNOWLEDGE_CONVERSATION_BUSY`（409，研究中又发起续问 / 删除对话 / 删除项目）、`KNOWLEDGE_CITATION_INVALID`（MCP，`details.problems[]`）、`KNOWLEDGE_CITATION_NOT_FOUND`（404）、`KNOWLEDGE_SOURCE_UNAVAILABLE`（404）。
- 没有新设置项。

## 8. 实现结构

```
packages/shared/src/
├─ enums/knowledge.ts                  §7 枚举、knowledgeTurnStatusOf
├─ knowledge/citations.ts              citationMarkers、classifySource（前后端共用）
├─ errors/citation-problems.ts         子码与 hint
├─ contracts/api/knowledge.ts          DTO
├─ contracts/mcp/submit-answer.ts
└─ operations/knowledge.ts
packages/server/src/modules/knowledge/
├─ knowledge.table.ts / .repo.ts       两张表
├─ knowledge.service.ts                提问、续问、停止、删除、列表、详情；尝试结束的反应
├─ knowledge.citations.ts              引用校验（路径、行号、来源、连接、只读、标注）与原文读取
├─ knowledge.operations.ts / index.ts
packages/server/src/modules/mcp/tools/submit-answer.tool.ts
packages/builtin/prompts/protocol-research.md、start-research.md、research-followup.md
apps/web/src/features/knowledge/       页面、研究过程卡、回答与引用、原文面板、资料来源弹层、对话记录
```

依赖方向：`knowledge` → `attempts`、`projects`、`databases`、`inbox`；`tasks`（删除项目）与 `mcp` → `knowledge`。

## 9. 测试

`collaboration-materials.browser.spec.ts` 覆盖取消与重新填写、修改资料范围、工作台原文定位和原对话追问。`collaboration-journey.electron.spec.ts` 从助手工具发起真实研究，核对两个问答轮次、来源及重启后的可用性。

| 层 | 覆盖 |
| --- | --- |
| 单元 | `citationMarkers`（链接、代码块、行内代码不算）、`classifySource`、`knowledgeTurnStatusOf`、`researchSteps`（前端阶段推导）、配置快照（`aw-researcher` 权限）、会话规则（网络开关、项目 Bash 放行与研究隔离） |
| 集成 | `knowledge.int.test.ts`（FakeOpencode）：提问 → 会话的目录 / agent / 规则正确 → `submit_answer` 通过后轮次 `answered`、引用与 excerpt 正确；引用校验每个子码（不存在的文件、越界行号、`..` 与符号链接越界、`.git`、范围外来源、未知标注、未用引用、未知连接）且返回 hint，修正后重提成功；只读：研究会话的规则无 edit、bash 写命令 ask、`task` deny、网络默认 deny；续问沿用同一 opencode 会话且上一轮研究中时 `KNOWLEDGE_CONVERSATION_BUSY`；停止 → `stopped`；未提交 → 提醒 → `failed`；读取原文（窗口、`changed`、文件删除后 404、编号越界 404）；删除对话清理尝试与会话流；删除项目时研究中拒绝、结束后级联；`research` 尝试不能调用 `submit_result` / `ask_user`；数据库引用（Docker MySQL）：原文重新执行只读查询 |
| 权限回归 | 默认和旧对话为 `ask`，详情与列表返回权限档；续问或换模型保留档位。自动审批只处理已核实的仓库内只读查询。助手新建问答从真实会话继承，追问保留知识对话自己的档位，持续校验只读工具和资料范围 |
| `@opencode` | 注入后 `aw-researcher` 在 opencode 配置中可见 |
| 集成（来源故障） | `assistant.collaboration-sources.recovery.int.test.ts` 让已有讨论无法追加消息，验证创建失败后没有问答、轮次或执行。旧库含正常与未启动的问答，验证分页、详情、重启及在原记录中首次提问。 |
| 集成（助手） | `assistant.knowledge.int.test.ts`：`knowledge_ask` 不需确认、立即返回 `researching`；研究完成后助手会话收到带引用与链接的回答消息、对话中有导航卡片；研究失败时收到错误码与原因 |
| 集成（流式与模型） | `knowledge.int.test.ts`：草稿在提交前写进会话流、提交后回答为提交的正文；校验失败时仍在研究、没有回答、草稿保留；停止后草稿保留；四轮分别用请求的模型、换模型、`ai.defaultModel`、opencode 默认，记录在轮次上并随首条消息发送 |
| E2E | J14：草稿与「待核对」编号 → 提交通过后可点击；换模型续问后对话与对话记录显示模型。J13：对助手提问 → 「正在查资料」→ 导航卡片与带引用的回答 → 点引用看到原文 → 卡片「打开」在工作台继续，再进入完整问答。J12（FakeOpencode）：首屏 → 提问 → 研究过程（检索、读取）→ 带引用的回答 → 点击引用看原文（高亮、下一处）→ 续问 → 对话记录中出现并可回到对话；J9 走查加入知识问答三个状态 |
| live | `live/knowledge.live.test.ts`（K-15 起另断言回答先以正文流式写出）：对 `ts-stats` 提一个有确定答案的问题，断言回答带有效引用且引用指向正确的文件，报告写到 `live/reports/knowledge-*.json` |

### 只读资料和检出绑定

未选代码与文档、也未指定工作区的问答使用项目获准的数据源。隔离子会话可以在同项目内追问这种线程，仍要核对研究员权限，不获得原生文件读取或 Office 访问。显式绑定过工作区的线程继续使用原登记。
