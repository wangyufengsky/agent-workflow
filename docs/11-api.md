# 11 · 后端 REST API 与 SSE 事件

## 1. 约定

- 基址：相对路径 `/api/v1`。前端页面由后端同源托管（开发时 Vite 代理到 `DEV_API_PORT`，D31）；令牌由 preload 提供（`window.aw.apiToken`），浏览器开发/E2E 模式用 `VITE_AW_API_TOKEN`。
- 认证：`Authorization: Bearer <apiToken>`；缺失或错误 → 401 `UNAUTHORIZED`。
- 请求与响应均为 JSON，字段 `camelCase`；枚举值为 `snake_case` 字符串；时间为毫秒时间戳。
- 除 SSE、会话流、diff 文件内容等少数流式接口外，端点都由**操作清单**挂载（[03 §5](03-architecture.md#5-操作清单operation-registry)）：每个端点对应一个操作 id，schema 位于 `shared/operations/<domain>.ts`，路由、前端客户端、命令面板、v1.1 助手共用，**本文与清单不一致以清单为准并修正本文**。
- 成功：`200` 返回资源或 `{ items, nextCursor }`；创建返回 `201`；无内容返回 `204`。
- 失败：`{ "error": { "code", "message", "details"? } }`，状态码见 [08 §5](08-enums-and-errors.md#5-错误码)。
- 命令型操作（start / cancel / deliver…）用 `POST /资源/:id/<动词>`，返回操作后的完整资源 DTO，前端直接用它更新缓存。
- 分页：`?limit=<1..LIST_PAGE_MAX，默认 LIST_PAGE_DEFAULT>&cursor=<不透明字符串>`，响应 `{ items, nextCursor }`（`nextCursor` 为空即最后一页）；任务与「需要你处理」列表用上一页最后一项的排序键做游标（keyset），列表在两页之间变化时不重复也不跳过未变的项。
- 不做幂等键与回执：本地同步事务，重复点击由状态机拒绝（`STATE_TRANSITION_INVALID`），前端按钮在请求期间禁用。

操作清单按 `expose` 指定的入口及风险筛选。助手调用仍受角色、项目、工作区和原授权范围约束。

## 2. 系统与设置

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/system/health` | `{ status: 'ok', appVersion, node }`：后台存活、应用版本（`AW_APP_VERSION`，桌面包的版本号）与 Node.js 版本；「设置 → 关于」显示 |
| GET | `/system/environment` | 环境检测结果 `EnvironmentDTO` |
| POST | `/system/environment/recheck` | 重新检测（安装 opencode 后用） |
| POST | `/credentials/master-password` | `credentials.setupMasterPassword`（write）：`{ password }`（凭据字段，8–1024 个字符）→ `CredentialStatusDTO`，设置后即为已解锁；已设置 409 `MASTER_PASSWORD_EXISTS`（D167） |
| POST | `/credentials/master-password/unlock` | `credentials.unlock`（write）：`{ password }`（凭据字段）→ `CredentialStatusDTO`；主密码不对 400 `MASTER_PASSWORD_INCORRECT`，没设置 409 `MASTER_PASSWORD_NOT_SET` |
| PUT | `/credentials/master-password` | `credentials.changeMasterPassword`（write）：`{ currentPassword, newPassword }`（凭据字段）→ `CredentialStatusDTO`；已存的凭据不变；错误码同解锁 |
| DELETE | `/credentials/master-password` | `credentials.resetMasterPassword`（critical）：忘记主密码时重置，用它保存的凭据被清除（之后使用为 409 `CREDENTIAL_LOST`）→ `CredentialStatusDTO`。主密码的四个操作不暴露给助手与命令面板 |
| GET | `/system/opencode-connection` | `system.getOpencodeConnection` 返回 `OpencodeConnectionInfo`，无密码和凭据 ID。 |
| PUT | `/system/opencode-connection` | `system.setOpencodeConnection` 接受 `OpencodeConnectionInput`，返回保存结果。连接目标、模式或密码变化会中断 AW 在途任务并重新连接。只修改跟随开关不会重连。 |
| GET | `/system/runtime` | `RuntimeDTO` 提供状态、可执行文件路径或本机服务地址、版本。复用时 `external: true`，已知接入失败原因见 `issue`。 |
| GET | `/system/model-slots` | `ModelSlotsDTO = { inUse, limit, queued }`：正在使用模型的会话数、共享上限（`scheduler.maxConcurrentAttempts`）、排队等额度的请求数（D186） |
| POST | `/system/runtime/restart` | 重新检测连接目标并启动或重新连接，返回 `RuntimeDTO`。外部进程由宿主管理，AW 只释放自己的资源。活动尝试进入 `interrupted`。不可启动的状态返回 409 `STATE_TRANSITION_INVALID`。 |
| GET | `/system/runtime/logs?tail=500` | 最新一天 opencode 日志（`<数据目录>/logs/opencode-YYYYMMDD.log`）的末尾 `tail` 行（默认 `RUNTIME_LOG_TAIL_DEFAULT`，至多 `RUNTIME_LOG_TAIL_MAX`）：`{ file, lines }`；还没有日志时 `{ file: null, lines: [] }` |
| GET | `/system/storage` | 占用空间（37 §2）：`{ dataDir, worktreeRoot, items: [{ kind: StorageKind, bytes }], totalBytes, cleanable: [{ target: StorageCleanTarget, count, bytes }] }`；`items` 按 `StorageKind` 顺序每类一项 |
| POST | `/system/storage/clean` | `{ target: StorageCleanTarget }`（critical）：删除该目标的旧数据（37 §3），返回 `{ freedBytes, storage }` |
| GET | `/settings` | 全部设置 `Record<SettingKey, value>` |
| PATCH | `/settings` | 部分更新；按 key 的 schema 校验 |

```ts
type OpencodeConnection = {
  mode: 'auto' | 'external' | 'managed'
  port: number        // 1–65535，只连接 127.0.0.1
  username: string    // 去首尾空白后 1–256 字符，不含冒号、换行和 NUL
  autoLaunch: boolean
}
type OpencodeConnectionInfo = OpencodeConnection & { hasPassword: boolean, allowDefaultPassword?: true, pluginIssue?: OpencodeIssue }
type OpencodeConnectionInput = OpencodeConnection & { password?: string | null }
type Located = { path: string, version: string, external?: true, issue?: OpencodeIssue }
type RuntimeDTO =
  | { status: 'not_installed'; path?: string }      // path：找到但无法执行时
  | (Located & { status: 'version_mismatch' | 'stopped' | 'starting' | 'crashed' })
  | (Located & { status: 'ready', url: string, startedAt: number, offline: boolean })

type EnvironmentDTO = {
  platform: 'darwin' | 'win32' | 'linux';   // 后端的操作系统，引导页据此显示安装命令（D75）
  git: { installed: true; version: string; supported: boolean } | { installed: false };   // supported：版本不低于 GIT_MIN_VERSION（2.30，D225），否则 ready 为 false   // Windows 上还要求 Git for Windows 的 Git Bash（D72）
  opencode: RuntimeDTO;
  models: {
    available: Array<{
      providerId: string; modelId: string; name: string;
      supportsImage: boolean;       // 模型声明支持图片输入
      contextLimit: number | null;   // 上下文长度；provider 没写 limit.context 时为 null（D162）
      projectIds: string[];          // 只在这些项目自己的 opencode 配置里；全局配置里的为空（D162）
    }>;
    defaultModel?: string;
  };
  credentials: CredentialStatusDTO;      // 能否保存令牌与密码（D74、D167），不计入 ready
  ready: boolean;              // git、opencode、模型三项都满足
};

type CredentialStatusDTO = {
  available: boolean;          // 现在能保存：系统密钥服务可用，或主密码已解锁
  system: boolean;             // 系统密钥服务可用（safeStorage；Linux 上要 Secret Service 或 KWallet）
  masterPassword: 'none' | 'locked' | 'unlocked';   // MasterPasswordState（D167）
};
```

`models` 来自 opencode `/config/providers`：先取全局配置（不带目录），再按每个项目的仓库目录各取一次，合并去重（D162）；用于引导页判断「是否已登录至少一个模型提供方」，`defaultModel` 是全局配置的。

opencode 检测：设置 `opencode.binaryPath` 非空时只用该路径，否则依次查找 `PATH` 中的 `opencode` 与主目录下的 `.opencode/bin/opencode`（Windows：`opencode.exe` 或 npm 的 `opencode.cmd`，主目录为 `%USERPROFILE%`，17 §3.2）；能执行 `--version` 且输出等于 `OPENCODE_VERSION` → `stopped`（M2 起由运行时启动），版本不同 → `version_mismatch`，找不到或无法执行 → `not_installed`。`recheck` 只在 `not_installed` / `version_mismatch` 时重新检测 opencode（运行时状态机 `recheck`），git 每次都重新检测；之后启动 `stopped` 或 `crashed` 的运行时（`crashed` 可能是环境问题已修好，如 Windows 上补装了 Git Bash，D72），并重新允许一次自动重启。

## 3. 项目

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/projects` | `{ items: ProjectDTO[] }`（按添加时间） |
| POST | `/projects` | `{ repoPath, name? }` → 201 `ProjectDetailDTO`；`repoPath` 须为仓库根目录的绝对路径（仓库的子目录、不存在 → 400 `PROJECT_PATH_NOT_GIT_REPO`；不在任何 Git 仓库里 → 400 `PROJECT_PATH_NO_GIT`，界面据此提出初始化 Git，D153），读取默认分支（`origin/HEAD`，否则当前分支；HEAD 游离且无 `origin/HEAD` → 400 `GIT_BASE_BRANCH_NOT_FOUND`），推断检查命令（13 §1） |
| POST | `/projects/git-init/preview` | `projects.previewGitInit`（read，D153；助手可用）：`{ repoPath }` → `GitInitPreviewDTO { files, bytes, largeFiles: { path, bytes }[], largeFileCount, gitignore: string \| null }`：首次提交将纳入的文件数与总大小（不被忽略的文件，含将写入的 `.gitignore`；用系统临时目录里的临时裸仓库 `ls-files --others --exclude-standard` 统计，所选目录不变）、不小于 `GIT_INIT_LARGE_FILE_BYTES` 的文件（从大到小最多 `GIT_INIT_LARGE_FILES_SHOWN` 个）、将写入的 `.gitignore`（目录里已有时为 null）。目录须不在任何仓库里：是仓库根目录 400 `VALIDATION_FAILED`，在仓库里、不存在或带 git 读不了的 `.git` → 400 `PROJECT_PATH_NOT_GIT_REPO` |
| POST | `/projects/git-init` | `projects.initGit`（write，D153；助手可用，确认卡显示首次提交将纳入的内容，15 §4）：`{ repoPath, name? }` → 201 `ProjectDetailDTO`；目录要求同上。`git init -b main`，没有 `.gitignore` 时写入按根目录文件推断的规则（`package.json` / `node_modules` → `node_modules/`；`pom.xml` → `target/`；Gradle → `build/` `.gradle/`；Python → `__pycache__/` `.venv/`；总有 `.DS_Store`），`git add --all` 后以 `GIT_INIT_COMMIT_MESSAGE` 提交（git 配置了 `user.name` 与 `user.email` 时用它，否则 `GIT_COMMIT_IDENTITY`；文件全被忽略时为空提交，任务仍有起点），再同 `POST /projects` 添加。整个过程持有该目录的仓库锁（D37），同一目录的并发请求在锁内重新检查，后到的报 400 `VALIDATION_FAILED`、不会删掉先到的仓库。任一步失败时删除刚建的 `.git` 与写入的 `.gitignore`、目录恢复原样，再报原错误（如提交钩子拒绝 500 `GIT_COMMAND_FAILED`） |
| GET | `/projects/:id` | `ProjectDetailDTO`：`ProjectDTO`（含远端绑定摘要 `hosting: { provider, baseUrl, repo, hasToken } \| null`）+ `inferredHosting` + 实际生效的远端 `effectiveHosting: { provider, baseUrl, repo, source: HostingSource } \| null`（项目绑定且有令牌 → `project`；否则绑定或推断的仓库所在平台地址有全局令牌 → `global`；都没有为 null，D155）+ 关联的数据库连接 `dbConnectionIds`（M5-07）+ 总是允许的 bash 模式 `allowedBash: string[]`（按记下的时间，D101）+ 精确授权 `exactBash: { id, command, directory }[]` + 仓库检出的分支 `currentBranch: string \| null`（每次读取，游离为 null；与默认分支不同时项目页说明，D216） |
| PATCH | `/projects/:id` | `{ name?, defaultBranch?, acceptanceMode?: "auto" \| "command", checkCommand?: string \| null, preview?: ProjectPreview \| null }`；分支不存在 → 400 `GIT_BASE_BRANCH_NOT_FOUND`；`preview` 为页面预览设置（29 §4.1：`command`、`setupCommand`、`readyPath`、`pages`、`extraOrigins`），`extraOrigins` 每项须为来源（`http(s)://主机[:端口]`），否则 400 |
| GET | `/projects/:id/runtime-check` | 最近一次项目运行检查及配置快照；没有记录时为 null |
| POST | `/projects/:id/runtime-check` | `{ branch, configVersion, runCommand, runPreview }`：核对配置版本后在临时 worktree 异步检查；结果区分仓库、检查命令和预览；命令失败原因区分无法启动、超时、非零退出与执行错误，清理等基础设施错误单独返回诊断 |
| POST | `/projects/:id/runtime-check/stop` | 中止正在运行的检查，清理进程及临时 worktree |
| DELETE | `/projects/:id` | 有非终态任务或仍被用作比对任务的老系统来源时，返回 409 `PROJECT_HAS_ACTIVE_TASKS` |
| GET | `/projects/:id/agents-md` | `projects.agentsMd`（read，助手可用，40 §6）→ `AgentsMdDTO { branch, file: GitFileDTO \| null, rules, task: TaskSummaryDTO \| null }`：默认分支名；该分支上已提交的根目录 `AGENTS.md`（没有为 null，过大或二进制同 Git 工作台，D203）；按项目检查命令渲染的「在 Agent Workflow 中工作」一节（D204）；本项目最近一个未结束的 `system.agents_md` 任务。默认分支不存在 → 400 `GIT_BASE_BRANCH_NOT_FOUND` |
| POST | `/projects/:id/agents-md/task` | `projects.startAgentsMdTask`（write，助手可用，确认卡片）：`{ guidance?: string（补充说明，≤ AGENTS_MD_NOTES_MAX_CHARS）, includeRules: boolean, evidenceAttachmentId?: string }` → 201 `TaskDetailDTO`：开出系统流程 `system.agents_md` 的任务（13 §4a），默认分支上没有 `AGENTS.md` 时「生成 AGENTS.md」、有时「补充 AGENTS.md」（D202、D205）；需求按 40 §4 由后端写成；默认分支不存在 → 400 `GIT_BASE_BRANCH_NOT_FOUND`；证据附件必须为本项目的约定快照，且该字段对助手隐藏；所有附件绑定入口均禁止将该快照绑定到其他项目或通用会话 |
| POST | `/projects/:id/convention-evidence` | `projects.previewConventionEvidence`（write，不暴露助手）：`{ failures: [{ taskId, eventId }], reviews: [{ taskId, commentId }] }` → `{ attachmentId, text, suggestions }`。至少选择一项，每类最多 30 条；后端验证来源任务属于目标项目，按事件 ID 读取失败并实时读取所选审查意见，生成项目归属的临时附件。每条资料最多 8000 字并隐藏常见凭据格式，预览即最终快照；旧事件未记录详情时明确说明。附件未绑定可删除或由孤儿清理机制移除。 |
| PUT | `/projects/:id/hosting` | `{ provider, baseUrl?, repo, token }`（`token` 为凭据字段）→ `ProjectDetailDTO`；保存前调用平台 API 读取该仓库验证令牌（令牌无效或看不到仓库 401 `HOSTING_AUTH_FAILED`，其他失败 502 `HOSTING_API_ERROR`），通过后加密保存（再次绑定替换原令牌）。GitHub 忽略 `baseUrl`；GitLab 不填即 gitlab.com |
| DELETE | `/projects/:id/hosting` | 解除绑定并删除凭据 → `ProjectDetailDTO`；删除项目时同样删除其凭据 |
| GET | `/hosting-accounts` | `hostingAccounts.list`（read，D155）：`{ items: HostingAccountDTO[] }`，`HostingAccountDTO { id, provider, baseUrl, account, createdAt, updatedAt }`（按平台、地址），不含令牌 |
| PUT | `/hosting-accounts` | `hostingAccounts.set`（write）：`{ provider, baseUrl?, token }`（`token` 为凭据字段）→ `HostingAccountDTO`；保存前读取令牌的当前用户验证（被拒 401 `HOSTING_AUTH_FAILED`，其他失败 502 `HOSTING_API_ERROR`）；`baseUrl` 去掉末尾斜杠，`https://gitlab.com` 视为空；同一平台地址已有令牌时替换 |
| DELETE | `/hosting-accounts/:id` | `hostingAccounts.remove`（write）：删除全局令牌与其凭据；不存在 404 `NOT_FOUND`。全局令牌的三个操作不暴露给助手 |
| DELETE | `/projects/:id/allowed-bash` | `?pattern=` 撤销一条总是允许的 bash 模式 → `ProjectDetailDTO`；传 `exact:<id>` 撤销同项目的精确授权，下一次调用重新判断。旧模式继续按原字符串撤销，新建会话生效（D101） |
| PUT | `/projects/:id/db-connections` | `{ connectionIds: string[] }` 覆盖关联 → `ProjectDetailDTO`；不存在的连接 404 `DB_CONNECTION_NOT_FOUND`。项目的 AI 会话只能用关联的连接（12 §6.9） |

项目列表和详情返回 `acceptanceMode`。新建和升级后的项目默认使用 `auto`。修改验收方式可保留现有检查命令，未提交的设置字段沿用存储值。任务的步骤详情及结果卡会返回自动验收的可选字段 `autoSelection`，包含来源（`idea` 或 `fallback`）、配置名称列表和选择原因。

`ProjectDTO.preview` 为页面预览设置，添加项目时按 `package.json` 推断（29 §4.1），没有可推断的脚本时为 null。

远端 `repo` 默认从 `git remote get-url origin` 推断（`inferredHosting`：`github.com` → GitHub，其他主机 → GitLab，非 `gitlab.com` 时 `baseUrl` 为 HTTP(S) origin 自己的协议、主机与端口，SSH origin 只知道主机名：已保存的 GitLab 全局令牌里恰好有一个地址在这个主机上就用它（内网 GitLab 的 Web 地址常是 `http://` 或非标准端口，D169），没有或有多个时为 `https://<host>`；全局令牌按这个地址匹配，D155），前端预填。

项目 DTO 的 `perfCommand` 返回已保存命令或 `null`。`PATCH /projects/:id` 接受同名字段，省略沿用原值，传 `null` 清除。诊断流程创建任务使用现有 `attachmentIds`，至少需要一份附件或所选项目的压测命令。`GET /tasks/:id` 从已保存的任务结果返回可选 `result.performanceDiagnosis`。

## 4. 流程与角色

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/workflows` | 最新版本列表（按流程首次加入的顺序；内置流程在前） |
| GET | `/workflows/:id` | 某版本详情（含 `definition`） |
| GET | `/workflows/by-key/:key/versions` | 版本历史（新的在前，含已删除流程被任务保留的版本）；没有该 key 404 `WORKFLOW_NOT_FOUND` |
| POST | `/workflows` | 新建自定义流程 `{ key, name, description?, planning, deliverable, definition }`；或 `{ copyFrom: workflowId, key, name, description? }`（可复制内置流程）→ 201 `WorkflowDTO`（`kind=custom`）。`key` 为 `DEFINITION_KEY_PATTERN`（`[a-z][a-z0-9_]{0,39}`），已被列出的流程使用 409 `WORKFLOW_ALREADY_EXISTS`；定义按 08 §5.4 校验，失败 400 `WORKFLOW_DEFINITION_INVALID`。版本号接在该 key 已有版本之后 |
| PUT | `/workflows/:id` | `{ name?, description?, definition? }`；校验后产生新版本，返回新版本；运行中的任务继续用旧版本；内置流程 409 `WORKFLOW_READONLY` |
| DELETE | `/workflows/by-key/:key` | 仅自定义（内置 409 `WORKFLOW_READONLY`）→ 204；已被任务引用的版本保留但不再列出（`is_latest` 全部置否），其余版本删除 |
| POST | `/workflows/validate` | `{ planning, definition }` → `{ problems[] }`（08 §5.4；编辑器保存前校验） |
| GET | `/roles` | 列表 |
| POST | `/roles` | 新建 `{ key, name, description?, baseAgent, prompt, model? }` 或复制 `{ copyFrom: roleId, key, name, ... }`（可复制内置角色）→ 201 `RoleDTO`；key 已存在 409 `ROLE_ALREADY_EXISTS` |
| PUT | `/roles/:id` | `{ name?, description?, prompt?, model? }`；内置 409 `ROLE_READONLY` |
| DELETE | `/roles/:id` | 内置 409 `ROLE_READONLY`；被列出的流程（最新版本的允许角色、规划者、必经步骤、模板）引用，或被任务的步骤与会话使用过 → 409 `ROLE_IN_USE`；成功 204 |

内置版本比对的流程详情可以返回 `definition.reviewScope: "diff"`。该声明随任务引用的版本固定，创建、复制和编辑自定义流程均不保存它。对应任务详情的 `codeReview.requireDiff` 为 `true`，其他任务省略此字段。保存和确认调整后的计划须保留主审查与历次返工的标识、类型及相对顺序。破坏此约束或跳过上述步骤返回 409 `NODE_NOT_EDITABLE`。

删除流程与角色需要知道任务的使用情况，由 tasks 模块实现（同删除项目）。

## 5. 任务

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/tasks?projectId&status&displayGroup&archived&limit&cursor` | `{ items: TaskSummaryDTO[], nextCursor, activeCount?: number }`。未按项目、状态或显示组筛选的未归档任务首页包含 `activeCount`，统计跨项目尚未结束的任务，独立于分页和待处理数。`archived`（默认 false）只列未归档的任务，true 只列已归档的（D219）；按 `updatedAt`（同时按编号）倒序分页（§1，`LIST_PAGE_DEFAULT` / `LIST_PAGE_MAX`）；`displayGroup` 在查询中过滤（由 `resolveTaskDisplayGroup` 推出每个状态与是否有打开的提问 / 权限 / 验收条目的组合），每页都是满的；游标为上一页最后一个任务的 `<updatedAt>.<seq>`，格式不对 400 `VALIDATION_FAILED` |
| POST | `/tasks` | 创建，见下 |
| GET | `/tasks/:id` | `TaskDetailDTO` |
| GET | `/tasks/:id/preview/sessions` | `{ attempts: [{ attemptId, nodeId, kind, status, frames }], checks: [{ nodeId, passed }] }`：任务预览页签可看的会话（v1.3 B2，29 §8.1）。浏览器测试额外返回运行中的 `testTab`，各尝试列出操作记录数量与按需截图 |
| GET | `/tasks/:id/timeline?afterId` | `{ items: TaskEventDTO[] }`：`id > afterId` 的 `task_events`，按 id 升序 |
| POST | `/tasks/:id/start` | `draft → preparing` |
| POST | `/tasks/:id/pause` | `running → paused`：不再派发新步骤，进行中的步骤继续 |
| POST | `/tasks/:id/resume` | `paused → running`；未确认的调整草稿被取代 |
| POST | `/tasks/:id/retry` | `{ feedback? }`：`failed → <failedPhase>`；`feedback`（D118）作为重试的失败步骤下一次尝试的说明（同 `nodes/:nodeId/retry`），其他阶段的失败忽略它；重试准备阶段会保留已有分支和工作区，遇到同名冲突仍返回准备失败；检查命令无法运行而失败的步骤 `recheck`（用已提交的结果重新检查，不重跑 AI，D116），其余失败步骤 `retry` |
| POST | `/tasks/:id/check-command` | `{ command, updateProject, expectedCommand? }`（D116、UX-01）：提交原检查命令时校验它仍是失败原因；工作区须可用。只限在执行阶段因命令检查失败的任务（`CHECK_COMMAND_UNRUNNABLE`，或 `NODE_ATTEMPTS_EXHAUSTED` 且最近一次已提交的结果未通过命令检查），否则 409 `STATE_TRANSITION_INVALID`；任务未完成的步骤（`pending` / `ready` / `failed`）中与失败命令相同的命令检查换成 `command`，`updateProject` 时同时设为项目的检查命令；然后重试：已提交结果的失败步骤 `recheck`（预算重置），其余 `retry` |
| POST | `/tasks/:id/skip-check` | （D116）只限因 `CHECK_COMMAND_UNRUNNABLE` 或 `BROWSER_CHECK_UNRUNNABLE` 失败的任务，否则 409 `STATE_TRANSITION_INVALID`；未完成步骤中这条命令检查（或所有页面体检）标 `skipped`，然后重试（失败步骤 `recheck`）；结果卡与 PR 说明写明未验证 |
| POST | `/tasks/:id/cancel` | `{ keepBranch?: boolean }` |
| POST | `/tasks/:id/archive` | （`tasks.archive`，write，42）归档：任务未结束 409 `TASK_NOT_FINISHED`；已归档时原样返回 `TaskDetailDTO` |
| POST | `/tasks/:id/unarchive` | （`tasks.unarchive`，write）取消归档；未归档时原样返回 |
| POST | `/tasks/archive-finished` | （`tasks.archiveFinished`，write，D220）`{ projectId? }`：该项目（不传为全部项目）已结束且未归档的任务全部归档，返回 `{ archived }` 数量 |
| DELETE | `/tasks/:id` | （`tasks.delete`，critical，D221）删除已结束的任务：未结束、或取消与交付还在收尾（有活动的尝试，工作区为 creating / ready / removing）409 `TASK_NOT_FINISHED`（收尾时 `details.cleaning: true`）；属于批次或需求计划 409 `TASK_IN_USE`（`details` 为 `{ batchId }` 或 `{ initiativeId }`，D222）。删除记录、附件、`runs/<taskId>/` 与移除失败残留的工作区，分支、提交与 PR 保留；成功 204 并发 `task.deleted` |
| POST | `/tasks/:id/request-changes` | `{ reason: 'user' \| 'conflict', feedback?, page?: { tabId } }`（`page`：用户预览标签页的当前页面随意见交给 AI，后端自己读取路径、视口、控制台错误与失败请求，29 §2.3；v1.3 B2，助手不能设置）；`review → running`，追加「按反馈修改」或「解决合并冲突」节点（13 §4）。`user` 必须带 `feedback`；`conflict` 要求最近一次交付为 `conflict`；否则 400 `VALIDATION_FAILED` |
| POST | `/tasks/:id/deliver` | `{ strategy, targetBranch?, pr?: { title, body } }`；见 §5.3 |
| GET | `/tasks/:id/review-comments` | `ReviewCommentsDTO`：任务的 PR/MR 上的审查意见，实时取自平台；见 §5.4 |
| POST | `/tasks/:id/review-feedback` | `{ commentIds: string[], note? }`；`completed → running`，按勾选的审查意见追加「按审查意见修改」节点；见 §5.4 |
| GET | `/tasks/:id/check-evidence/:evidenceId` | `tasks.checkEvidence`（read）：按结果中该检查的 `evidenceId` 延迟读取当次检查的 `CheckResult`；标识不属于当前任务结果或证据不可用时返回 404 `NOT_FOUND`（UX-03） |
| POST | `/tasks/:id/delivery-status` | 刷新当前 PR / MR 状态并保存最近成功结果；失败保存错误，保留旧快照。仅查询配置仓库下的已记录 URL。 |
| GET | `/initiatives/:id/items/:key/merge-readiness` | 对照平台合入提交与需求计划本地基础分支，返回远端、等待本地、证据不足或可确认状态；旧交付缺少 head 时不推测；GitLab 缺合入提交时仅在原交付 head 确实是本地基础分支祖先时确认；不自动确认。用户可在页面重新检查本地分支，Git 错误显示后可重试。 |
| GET | `/tasks/:id/diff` | `DiffDTO { base, files }`：worktree（含未提交改动）相对任务分支与目标分支的 merge-base（起初即基线提交；解决冲突合入目标分支后为目标分支的提交）的文件列表与增删统计。运行中可返回最近修改的文件名 `latestPath`，用于跟随工作区编辑。已交付且 worktree 不再可用时对比该次交付的 `diffBase` 与 `diffHead`；范围或提交不可用时返回 404 `NOT_FOUND`（UX-03） |
| GET | `/tasks/:id/design-impact` | `tasks.designImpact`（read）。从当前任务 Diff（含重命名前的路径）初筛静态影响；无就绪设计返回 `null`。有设计时返回快照、覆盖、候选及截断信息，附相对 Diff 基线的 `match`（exact/reference）、命中模块数和交易数。查询在本地完成 |
| GET | `/tasks/:id/diff/file?path=` | 单文件 unified diff `FileDiffDTO`（超过 `DIFF_FILE_MAX_BYTES` 返回 `{ tooLarge: true, size }`） |

### 5.1 创建

```ts
type CreateTaskRequest = {
  projectId: string;
  workflowId: string;           // 具体版本 id
  requirement: string;          // 1..REQUIREMENT_MAX_CHARS
  title?: string;
  baseBranch?: string;          // 默认项目 defaultBranch
  comparison?: { oldProjectId: string; oldRef?: string }; // 仅用于 system_compare
  checkpoints?: Partial<{ confirm_plan: boolean; accept_each_node: boolean; ask_on_uncertainty: boolean }>;
  start?: boolean;              // 默认 true；false 保存为 draft
};
```

浏览器测试流程（`browser_test`）须携带 `browserTest: { target, writes: [{ method, path }] }`。`target` 是项目预览路径或不带凭据的 HTTP(S) 地址。写入方法为 POST、PUT、PATCH 或 DELETE，按完整路径匹配。任务详情返回同一份创建时冻结的授权。浏览器会话列表的 `attempts[].screenshots` 列出实际保存的截图文件。

结构化比对在任务详情的 `comparison.structured` 标记固定步骤。项目可保存 `replayCommand`。创建比对时用 `comparison.replay` 选本项目功能用例 `taskId`、`caseId`、`version` 及至少一侧交易标识；根据交易确认表确定场景范围。歧义时在确认请求的 `comparison.replayBindings` 中指定该场景对应的行号或 `null`，保留原交易集合。任务详情的 `comparisonReplayReport` 提供场景证据和差异处置，复测另有 `comparisonSourceReport`。跳过或调整任何一个固定步骤返回 409 `NODE_NOT_EDITABLE`。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/tasks/:taskId/comparison/disposition` | 以已完成报告节点 `nodeId`、场景 ID、差异路径、处置及理由保存。 |
| POST | `/tasks/:taskId/comparison/repair` | 将所选差异交给新系统修复任务。 |
| POST | `/tasks/:taskId/comparison/retest` | 解析新系统修复后的 `ref`，沿用老侧提交及所选用例版本，创建关联复测任务。 |

比对流程（`system_compare`）须指定不同于新系统的 `comparison.oldProjectId`。新侧使用 `baseBranch`，老侧使用 `oldRef`，两处均接受分支、标签或提交。省略时使用各自项目的默认分支，启动时冻结两侧实际提交。其他流程提交 `comparison` 返回 400 `VALIDATION_FAILED`。任务详情在清单待确认时提供 `comparisonReview`（节点、尝试号和行）；完成报告后提供 `comparisonReport`（清单总行数、缺口和所选交易的确认内容、规则、结论与证据）。

检查点解析：请求值 > 流程 `definition.checkpoints` > 设置 `ai.askOnUncertainty`（仅 ask_on_uncertainty）。解析结果写入 `tasks.checkpoints`，之后不再变。

### 浏览器测试用例

| 方法 | 路径 | 输入和结果 |
| --- | --- | --- |
| GET | `/projects/:projectId/browser-cases` | 项目用例列表 `{ items }` |
| POST | `/projects/:projectId/browser-cases` | `{ definition }`，创建用例并返回版本 1 |
| PUT | `/projects/:projectId/browser-cases/:caseId` | `{ revision, definition }`，只更新该版本并递增；过期版本返回 409 |
| POST | `/projects/:projectId/browser-cases/:caseId/run` | `{ revision, approved: true }`，冻结已确认的版本并创建任务；过期版本返回 409 |
| POST | `/tasks/:id/browser-case/rerun` | `{ approved: true }`，用原任务保存的用例版本和基础分支创建新任务 |
| POST | `/tasks/:id/browser-case/handoff/take` | `{ handoffId }`，接管当前暂停的测试页签，204 |
| POST | `/tasks/:id/browser-case/handoff/resume` | `{ handoffId }`，交还测试页签并继续，204。表单仍需登录或验证时 409 |

定义包含 `name`、`scope` 和 `steps`。任务详情在等待接管时带 `browserCaseHandoff: { id, tabId, step, reason, active }`，`browserCase` 返回本次用例快照，`result.browserCaseReport` 返回每一步实际值、结果、截图文件与 HTTP 请求证据。

### 5.2 TaskDetailDTO

TaskSummaryDTO：`{ id, key, title, status, displayGroup, project: { id, name }, workflow: { id, key, name }, currentStep, progress, createdAt, updatedAt, startedAt, finishedAt, archivedAt }`（`archivedAt` 为归档时间，未归档为 null，D218；`currentStep` 为工作中的步骤标题，`progress` 为活动尝试最近一次 `report_progress`）。DTO 中可空字段用 `null` 表示（下式中的 `?`）。

```ts
type TaskDetailDTO = {
  id: string; key: string; title: string; requirement: string;
  status: TaskStatus; displayGroup: TaskDisplayGroup; failedPhase?: TaskFailedPhase; failure?: ErrorInfo;
  comparison?: { oldProject: { id: string; name: string }; oldRef: string; oldCommit: string | null };
  project: { id: string; name: string };
  workflow: { id: string; key: string; name: string; version: number; deliverable: WorkflowDeliverable };
  checkpoints: Checkpoints;
  git: { baseBranch: string; baseCommit?: string; branch?: string; worktreePath?: string; worktreeStatus?: WorktreeStatus };
  plan?: PlanDTO;                 // 当前生效版本；plan_review 时为待确认草稿
  draftPlan?: PlanDTO;            // 暂停调整中的草稿（M5-02）
  nodes: NodeSummaryDTO[];        // 含 status、roleName、attemptCount、resultSummary、position
  activeAttempts: AttemptSummaryDTO[];
  openInbox: InboxItemDTO[];
  result?: TaskResultDTO;         // review 及之后
  lastDelivery?: DeliveryDTO;     // 本轮（最近一次进入 review 以来）最近的交付；「再改改」/「解决冲突」后回到 review 即为空：{ id, strategy, targetBranch, status, commitSha?, prUrl?, conflictFiles?, error?, createdAt, finishedAt? }
  pullRequest?: { url: string; pushedAt: number };  // 最近一次成功的 PR 交付（跨轮次；pushedAt 为其完成时间，21 §5）
  createdAt: number; updatedAt: number; startedAt?: number; finishedAt?: number;
};
```

文档与表格、详细设计、需求拆解的任务详情通过 `artifact` 提供可预览版本及标注历史。仓库文档版本按文件独立编号，记录 `repository.path` 与 `repository.commit`，重命名时用 `repository.originalPath` 关联历史。标注绑定所选文档的最新版本，交付使用任务整体的最新快照 ID 并核对每份文档。修订提交删除的文档保留历史快照，交付时核对该路径仍为删除状态。代码审查、版本比对审查和安全审查通过 `codeReview` 提供总结和结构化报告。编写中 `draft` 只取当前执行尝试最近一次通过定位校验的报告。自动检查或等待人工验收时，`draft` 展示本次提交的完整报告。驳回后不重用它。验收完成前 `report` 和 `summary` 仍是最近完成的结果。方案设计通过 `proposal.text` 提供当前正文，初始为 null，提交后使用步骤提交的正文。审查报告的每条发现带验证后的文件路径与提交；历史文字报告的 `report` 为 null。预览用 `GET /tasks/:id/artifacts/:versionId?sheet=`，原件用同路径的 `/raw`，下轮修改用 `POST /tasks/:id/revise-artifact`（`versionId` 和 `notes`），见 [39 §8.4](39-office-files.md#84-文档与表格任务工作台)。

详细设计和需求拆解的文档预览在编写或修订步骤运行期间读取 `GET /tasks/:id/nodes/:nodeId/document-draft`。返回 `{ draft: null }` 或 `{ draft: { path, text, truncated } }`。可选查询参数 `path` 定位到已改动的指定文件，省略时选最近编辑的文档。草稿来自任务工作区中已写入的 Markdown 或纯文本，正式版本仍由步骤提交产生。

### 5.3 交付

- `strategy ∈ { squash, merge, rebase }`：本地合并到 `targetBranch`（默认 `baseBranch`），见 09 §7。交付目标与任务分支相同时返回 `VALIDATION_FAILED`。合并前的检查失败直接返回错误、不改状态：`DELIVERY_TARGET_NOT_FOUND`、`WORKTREE_DIRTY`、`DELIVERY_TARGET_DIRTY`（目标分支检出在有未提交改动的工作区）。成功 → 任务 `completed`。冲突 → 任务回 `review`，`lastDelivery.status = conflict`，`conflictFiles` 列出文件；前端提供「交给 AI 解决」（= `request-changes` with `reason: 'conflict'`）。其他 git 失败 → 任务回 `review`，`lastDelivery.status = failed`，`error` 为原因。以上都返回操作后的 `TaskDetailDTO`。
- `pull_request`：项目没有可用令牌（自己的或全局的，D155）→ 400 `HOSTING_NOT_CONFIGURED`（不改状态）。在仓库锁内把任务分支推送到 `origin`（HTTPS 远端经环境变量 `http.extraHeader` 带上令牌，不出现在命令参数中；SSH 远端用用户自己的密钥）→ 创建 PR/MR（`targetBranch` 为目标，标题与说明默认为任务标题与结果摘要，可用 `pr` 指定）→ 任务 `completed`，`prUrl` 记录在 delivery；worktree 删除，分支保留。推送或平台失败 → `lastDelivery.status = failed`，任务回 `review`。推送后先按任务分支和交付目标分支一起查找打开的 PR/MR：已有（按审查意见修改后再次交付）就沿用它、不改标题与说明，`prUrl` 为同一个地址（21 §5）。
- `report_only`：仅 `deliverable = report` 的任务可用，直接 `completed`。
- `deliverable = report` 的任务使用其他策略 → 400 `VALIDATION_FAILED`。
- 仓库文档工作台提交当前 `artifactVersionId`。版本变化时返回 `STATE_TRANSITION_INVALID`；交付在仓库锁内核对任务分支文件。目标分支改过同一文件且内容会变时进入现有冲突处理流程，解决后再查看文档的新版本。

### 5.4 PR 审查意见（v1.2，21）

- `GET /tasks/:id/review-comments`（`tasks.reviewComments`，read）：任务的最近一次成功交付必须是 PR，且该分支上的 PR/MR 仍打开，否则 409 `PULL_REQUEST_NOT_OPEN`；项目没有可用令牌 400 `HOSTING_NOT_CONFIGURED`；平台错误 `HOSTING_AUTH_FAILED` / `HOSTING_API_ERROR`。返回：

```ts
type ReviewCommentsDTO = {
  pullRequest: { url: string; number: number };
  items: Array<{
    id: string;                      // 平台上的讨论 / 评论 / 审查 id
    kind: ReviewCommentKind;         // thread | general
    path?: string; line?: number;    // thread 所在的文件与行
    url: string;
    messages: Array<{ author: string; body: string; createdAt: number }>;  // 按时间
    selectedByDefault: boolean;      // 未解决的讨论；上次推送之后的一般评论（D87）
  }>;
};
```

  已解决的讨论、系统笔记与空正文不列出；每类最多 100 条（`REVIEW_COMMENTS_MAX`）。
- `POST /tasks/:id/review-feedback`（`tasks.reviseFromReview`，write）：`{ commentIds: string[]（至少一条）, note?: string }`。顺序：状态机检查 `completed --review_feedback--> running`（否则 409 `STATE_TRANSITION_INVALID`）→ 同上检查 PR → 重新取回意见，`commentIds` 有不在其中的 → 400 `VALIDATION_FAILED`（`issues[].path = ['commentIds']`）→ 抓取远端分支并快进本地任务分支（两边分叉 409 `BRANCH_DIVERGED`，不做改动）→ 重建 worktree（失败 `WORKTREE_CREATE_FAILED`）→ 一个事务内建计划新版本、追加 `review_fix_<n>` 节点、任务 `running`。返回 `TaskDetailDTO`。完成后任务回到 `review`，用户以 `deliver`（`pull_request`）推送回同一个 PR。

## 6. 计划与节点

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/tasks/:id/plans` | 版本列表（`PlanDTO` 不含 graph） |
| GET | `/tasks/:id/plans/:version` | 某版本完整内容 |
| POST | `/tasks/:id/plan/confirm` | `{ version }`；`plan_review → running`，或暂停调整中确认草稿（重新物化，见 09 §2；任务保持 `paused`，已开始的节点期间被改动 409 `NODE_NOT_EDITABLE`）。`version` 不是当前草稿 → 409 `PLAN_VERSION_CONFLICT` |
| POST | `/tasks/:id/plan/replan` | `{ feedback }`；`plan_review → planning`（AI 在原规划会话中按反馈修改） |
| PUT | `/tasks/:id/plan/draft` | `{ baseVersion, graph }`；用户编辑产生新草稿版本（`source=user`，沿用基础版本的说明与假设，取代原草稿）。`plan_review` 时可编辑非固定部分（「需要你处理」中的确认确认的是当前草稿）；`paused` 时只能改动、删除未开始的节点（`details.nodes` 列出被改动的已开始节点），否则 409 `NODE_NOT_EDITABLE`；`baseVersion` 不是最新版本 → 409 `PLAN_VERSION_CONFLICT`；其他状态 409 `STATE_TRANSITION_INVALID`。校验与计划画布相同：`validatePlanGraph(graph, planEditRules(definition, base))`（允许角色另含计划中已有的角色，如系统节点的 developer），失败 400 `PLAN_INVALID`。返回新 `PlanDTO` |
| GET | `/tasks/:id/nodes/:nodeId` | `NodeDetailDTO`：定义、状态、结果、检查结果、尝试列表、提交 sha、本节点 diff 统计 |
| GET | `/tasks/:id/nodes/:nodeId/diff` | 本节点提交的 diff 文件列表 `DiffDTO`（`commit_sha^..commit_sha`，在项目仓库中读取，worktree 删除后仍可用）；没有提交的节点 `{ base: null, files: [] }` |
| GET | `/tasks/:id/nodes/:nodeId/diff/file?path=` | 本节点提交中单文件的 unified diff `FileDiffDTO`；没有提交 → 404 `NOT_FOUND` |
| POST | `/tasks/:id/nodes/:nodeId/accept` | `awaiting_acceptance → done`。交易清单可提交 `comparison: { submittedAttempt, rows, selectedRows }`，省略时确认原表全部行；显式提交时按最终 `rows` 和对应行号确认 |
| POST | `/tasks/:id/nodes/:nodeId/reject` | `{ feedback }`；→ `ready` |
| POST | `/tasks/:id/nodes/:nodeId/retry` | `failed → ready`，`{ feedback? }` |
| POST | `/tasks/:id/nodes/:nodeId/skip` | `pending` / `ready` / `failed` → `skipped`，返回 `NodeDetailDTO`；其他状态 409 `STATE_TRANSITION_INVALID` |
| GET | `/attempts/:id` | `AttemptDTO`；不存在 404 `ATTEMPT_NOT_FOUND` |
| GET | `/attempts/:attemptId/browser/:file` | 尝试的截图（`<n>.jpg`）与动作画面（`f<n>.jpg`）（非清单路由，29 §5.7）：目录由尝试解析（会话流所在目录下的 `browser/<attemptId>/`），没有任务的尝试也能取到；文件名只接受这两种格式，其余 404 `NOT_FOUND`，尝试不存在 404 `ATTEMPT_NOT_FOUND`；`image/jpeg` |
| GET | `/tasks/:taskId/browser/*` | 页面体检的截图（非清单路由，29 §5.7）：`*` 为检查结果里 `screenshot` 的相对路径（`checks/<nodeId>/<检查时刻>/<n>.jpg`），只读 `runs/<taskId>/browser/` 下的 `.jpg`，其余 404 `NOT_FOUND`；`image/jpeg` |
| GET | `/attempts/:id/transcript?afterSeq` | `{ entries: TranscriptEntry[], lastSeq, hasMore: boolean, done: boolean }`（非清单路由，10 §3）：`lastSeq` 为本页最大 seq（空页为请求的 `afterSeq`），`hasMore` 表示本页之后已有写入的行（以 `afterSeq = lastSeq` 继续读），`done` 表示尝试已结束且已读到末尾 |
| POST | `/attempts/:id/abort` | 中止进行中的尝试（节点按 `attempt_failed` 处理）；非 `running` 409 `STATE_TRANSITION_INVALID` |
| POST | `/debug/attempts` | 仅开发构建（M2-09）：`{ directory, requirement, model? }` → 201 `AttemptDTO`；对 Git 目录发起一次不属于任务的 `execute` 尝试。目录不在 Git 仓库中 400 `PROJECT_PATH_NOT_GIT_REPO`；opencode 未就绪 503 `OPENCODE_NOT_READY` |

```ts
type AttemptSummaryDTO = {
  id: string; taskId: string | null; nodeId: string | null;   // 调试尝试两者皆空
  kind: AttemptKind; seq: number; status: AttemptStatus;
  model: string | null; nudges: number; error: ErrorInfo | null;
  progress: string | null;          // 最近一次 report_progress，仅活动期间，内存中
  queuePosition: number | null;     // status 为 queued 时在模型额度队列中的位置，1 = 下一个（D186）
  startedAt: number; endedAt: number | null;
};
type AttemptDTO = AttemptSummaryDTO & {
  directory: string; opencodeSessionId: string | null;
  tokensInput: number | null; tokensOutput: number | null;
  cost: number | null;              // 美元；还没有用量或离线环境（network.offline）时为 null（D181）
};
```

## 7. 需要你处理

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/inbox?status&taskId&attemptId&blocking&limit&cursor` | `{ items: InboxItemDTO[], nextCursor }`，可选的 `attemptId` 只取该次执行的请求，可与 `taskId`、状态和阻塞条件组合。先筛选再按创建时间（同时按 id）倒序分页（§1）。`blocking=true` 只列 `BLOCKING_INBOX_KINDS`，`false` 只列其余（待合并），不传列全部（D119：两组在服务端筛选，各自分页，一页待合并不会挡住更早的卡住任务的条目）；`/inbox/count` 返回 `{ blocking }` 用于徽标：打开且属于 `BLOCKING_INBOX_KINDS`（除 `delivery` 外的所有种类）的条目数（D119） |
| POST | `/inbox/:id/resolve` | `{ response }`，`response` 为对应 kind 的回应（见 10 §inbox_items；`question` 只接受 `{ answer }`）；不符合该 kind 400 `VALIDATION_FAILED`；已关闭 409 `INBOX_ITEM_CLOSED`；回答问题时 opencode 未就绪 503 `OPENCODE_NOT_READY`（条目保持打开） |
| POST | `/inbox/:id/dismiss` | 仅 `failure` / `delivery` / `schedule_failure` 可忽略 |

权限答复以 opencode 的 `permission.replied` 事件同步：一次「总是允许」自动完成的其他请求也逐项关闭，SSE 与 HTTP 任意先后只关闭一次。原生明确返回权限不存在时关闭该残留条目并返回 409 `PERMISSION_REQUEST_EXPIRED`，不记批准规则；其他通信错误仍保留待处理条目。

`resolve` 是各业务动作的统一入口：`question` → 答案发回会话；`permission` → 回复 opencode（任务 Bash 请求的 `always` 可带 `scope: "task" | "project"`，默认只记在本任务；只接受服务端已核对的授权证据。助手对话的 `always` 只记在本对话。运行时收到单次许可）；`acceptance` → 节点 accept/reject；`plan` → 等同 plan confirm/replan；`failure` → 任务 retry/cancel（修改与跳过检查命令是任务的操作 `check-command` / `skip-check`，其中的重试同样关闭条目，D116）；`delivery` 不通过 resolve，而是 `deliver` 成功后自动 resolved；`schedule_failure` 同样不通过 resolve，恢复定时任务时自动 resolved（22 §5）。

## 8. Git 工作台（27）

**旧项目和检出别名（57C）**　一个项目 ID 不授予对其他对象工作树的访问。已保存信息按原资源读取。对旧别名取现场数据或启动操作时返回 `ASSISTANT_WORKSPACE_UNAVAILABLE`，不能读取同名替代目录。任务、模块和环境检查使用自己的检查对象。项目试跑使用登记目录并参与写入占用。

**检出选择（57C）**　状态、分支列表、日志、提交详情、两种版本差异、目录、文件、改动列表和文件差异，以及暂存、撤暂存、提交、拉取、创建和切换分支，接受可选的 `checkout`。GET 使用 JSON 查询参数，写操作放入原请求体。省略或 `{"kind":"main"}` 指项目登记目录。`{"kind":"workspace","workspaceId":"…"}` 指本项目有效的助手工作区，不能传路径或任务工作树 ID。嵌套对象严格校验。受管隔离树上禁止切换、拉取和建分支并切换。工作树列表的 `workspaces[]` 给出可选助手登记的 `workspaceId, kind, busy`，分支、路径及改动状态见所属工作树。仓库远端、任务和清理沿原操作选择目标。

**审批和证据**　确认 DTO 的可选 `gitTarget` 给出项目、工作区、实际分支和 HEAD，按动作补充暂存路径、引用和提交、远端名或清理清单。锁内复核失败返回原工作区失效或忙碌错误。版本比较返回 `resolvedFrom` 与 `resolvedTo`，读取文件时传回这两个端点。显式选择检出时日志游标固定首个提交，下一页原样传回。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/projects/:id/git/status` | 所选工作树的当前分支、提交、上游与 ahead/behind、是否干净、改动文件（porcelain 两字母代码）、未完成的操作 `operation`、提交身份 `identity`、上次获取时间 `fetchedAt` |
| GET | `/projects/:id/git/branches` | 本地与远端分支（不含 `origin/HEAD` 这类符号引用），标注当前分支与所属任务（`task: { id, key, status }`） |
| GET | `/projects/:id/git/log?ref&limit&cursor&author&search&before` | 提交列表 `{ items, nextCursor }`，旧请求的 `cursor` 为已显示的提交数；`author` 按作者姓名或邮箱、`search` 按提交信息筛选（不区分大小写），`search` 是 `ref` 上某个提交的 SHA 前缀时只返回该提交；`before`（毫秒时间戳）只列 `ref` 自己的第一父提交历史中提交时间早于它的提交（`git log --first-parent --before`），`limit: 1` 即 `ref` 在那一刻所在的提交（按日期比较的起点，27 §4.2，D127）；与 `search` 的 SHA 前缀同用时，该提交也须在这段历史中 |
| GET | `/projects/:id/git/commits/:sha?parent` | 提交详情（含提交者、包含它的本地分支）+ 相对第 `parent` 个父提交（默认 1）的文件列表（根提交与空树比较） |
| GET | `/projects/:id/git/diff?from&to` | 任意两个 ref 的文件列表 `DiffDTO` |
| GET | `/projects/:id/git/diff/file?from&to&path` | 单文件 unified diff（`FileDiffDTO`，超过 `DIFF_FILE_MAX_BYTES` 只返回大小） |
| GET | `/projects/:id/git/tree?ref&path` | 目录浏览（目录在前；`path` 为空即仓库根）；符号链接条目带 `symlink: true` |
| GET | `/projects/:id/git/file?ref&path` | 文件内容；二进制返回 `{ binary: true }`，超过 `DIFF_FILE_MAX_BYTES` 返回 `{ tooLarge: true, size }` |
| POST | `/projects/:id/git/fetch` | `git fetch --all --prune`（仓库锁内） |
| GET | `/projects/:id/git/changes` | 未提交的改动 `{ staged, unstaged, conflicted }`（`DiffFile[]`，未跟踪文件是 unstaged 中的 added，改名带 `oldPath`；合并冲突没解决完的路径只在 `conflicted` 中） |
| GET | `/projects/:id/git/changes/file?path&side` | 一个文件的 diff：`side = staged`（暂存区对 HEAD）或 `unstaged`（工作区对暂存区，未跟踪文件对空） |
| POST | `/projects/:id/git/stage`、`/unstage` | `{ paths }`：整文件暂存（含删除）/ 取消暂存（暂存的改名连同原路径一起取消），write |
| POST | `/projects/:id/git/commits` | `{ message }` → 201 新提交；以用户身份提交并运行钩子（钩子拒绝为 `GIT_COMMAND_FAILED`，stderr 为钩子输出）；`GIT_NOTHING_TO_COMMIT`、`GIT_IDENTITY_MISSING`、`GIT_OPERATION_IN_PROGRESS`，write |
| POST | `/projects/:id/git/commit-message` | `{}` 或 `{ from, to }` → `{ subject, body }`：AI 草拟已暂存改动或压缩合并的提交信息，等它写完（最长为设置 `git.commitDraftTimeoutSeconds`）；`GIT_NOTHING_TO_COMMIT`、`COMMIT_DRAFT_FAILED`、`OPENCODE_NOT_READY`；read，不给助手 |
| GET | `/projects/:id/git/push?branch` | 推送预览：远端分支、是否新建、将推送的提交（最多 `GIT_PUSH_COMMITS_SHOWN` 个）与总数 |
| POST | `/projects/:id/git/push` | `{ branch }`：推送到 origin 的同名分支，不强推，没有上游时设为上游；绑定了远端时带项目令牌（D53），否则用用户自己的凭据；`GIT_PUSH_REJECTED`、`GIT_BRANCH_OWNED_BY_TASK`，critical |
| POST | `/projects/:id/git/pull` | 获取当前分支的上游并快进；`GIT_NO_UPSTREAM`、`WORKTREE_DIRTY`、`BRANCH_DIVERGED`，write |
| POST | `/projects/:id/git/branches` | `{ name, startPoint, switch }` → 204；名称不合法或以 `aw/` 开头 400 `VALIDATION_FAILED`，`GIT_BRANCH_EXISTS`；`switch` 时要求主工作区干净，write |
| POST | `/projects/:id/git/switch` | `{ branch }`：本地分支直接切换，远端分支建本地跟踪分支；`WORKTREE_DIRTY`、`GIT_BRANCH_IN_USE`、`GIT_BRANCH_EXISTS`、`GIT_BRANCH_OWNED_BY_TASK`，write |
| DELETE | `/projects/:id/git/branches/:name?force` | 删除本地分支；默认分支、当前分支或检出在别处 `GIT_BRANCH_IN_USE`，未合并且没有 `force` 时 `GIT_BRANCH_NOT_MERGED`，critical |
| POST | `/projects/:id/git/merge` | `{ source, target, strategy: merge \| squash, message }` → `{ merged: true, commit }` 或 `{ merged: false, conflictFiles }`（冲突时已中止，目标不变）；以用户身份；目标检出在主工作区时要求它干净（`WORKTREE_DIRTY`），检出在别处 `GIT_BRANCH_IN_USE`，任务分支 `GIT_BRANCH_OWNED_BY_TASK`，critical |
| POST | `/projects/:id/git/merge-task` | `{ source, target }` → 201 任务（`system.merge_branch` 系统流程，27 §3.6），write，`produces: task` |
| POST | `/projects/:id/git/pull-requests` | `{ branch, base, title, body }` → 201 `{ url, existed }`：该分支已有打开的 PR 时直接返回它；`HOSTING_NOT_CONFIGURED`，critical |
| POST | `/projects/:id/git/reviews` | `{ target, focus?, permissionMode? }` → 201 审查 `GitReviewDTO`（含 `permissionMode`、`attemptId`，复用尝试详情、会话流 API 与 SSE）。`target` 支持 `{ kind: worktree, workspaceId?, main?: true }`、`{ kind: commit, sha, parent? }`、`{ kind: branch, branch }`、`{ kind: range, from, to }`、`{ kind: compare, from, to }`。除 compare 外没有改动返回 400，同项目已有进行中的审查 409 `GIT_REVIEW_RUNNING`，`OPENCODE_NOT_READY`。write，`produces: git_review` |
| GET | `/projects/:id/git/reviews?to` | 审查列表，新的在前；`to` 只列该提交的 |
| GET | `/git/reviews/:reviewId` | 一次审查；`GIT_REVIEW_NOT_FOUND` |
| PATCH | `/git/reviews/:reviewId/permission-mode` | critical，仅用户操作。传 `{ permissionMode }`，返回更新后的 `GitReviewDTO`。已结束返回 409 `STATE_TRANSITION_INVALID`。 |
| PATCH | `/git/reviews/:reviewId/findings/:findingId` | write，传 `{ status }` 更新一条问题的人工处置并返回本次审查。重跑会创建独立审查；找不到问题时返回 404 |
| GET | `/git/reviews/:reviewId/evidence?path&side` | 仅本地阅读器，read。读取报告引用的 old/new 证据，返回实际版本路径、`state`、文本 `content` 和可用的单文件 `patch`。未改动的间接受影响文件可读对应提交的正文。工作区文件与记录哈希不同返回 changed；老记录无法核对、文件不可读时返回 unavailable |
| POST | `/git/reviews/:reviewId/export` | write，传 `{targetDir, overwrite?}` 从已成功的报告导出自包含 `index.html`，返回 `{path}`。非空未知目录返回 `DESIGN_EXPORT_DIR_NOT_EMPTY`，用户明确确认覆盖后只替换报告文件。 |
| POST | `/git/reviews/:reviewId/stop` | 停止进行中的审查，write |
| GET | `/projects/:id/worktrees` | 所有 worktree（含非本应用创建的，标注 `managed`），关联任务、分支、脏状态、相对项目默认分支的 ahead/behind；目录已不存在的标 `prunable` |
| POST | `/projects/:id/worktrees/prune` | 删除终态任务遗留的 worktree（保留分支）并 `git worktree prune`；上次退出时中断的移除可在重启后重新清理，返回新的列表 |

`GitReviewDTO` 记录启动时的 `designId`、`designSnapshotSha`、`designMatch`，以及未覆盖的变更路径 `uncoveredPaths`、`impactTruncated`、`impacts`、`regressionChecks`。删除设计只解除设计链接，仍保留当时的匹配度。旧记录按 missing、空影响和空回归清单读取，问题按原顺序补 ID 与 open 状态。

`range` 的起点为两端的 merge-base。`compare` 将两个 ref 各解析一次，使用这一对完整提交 SHA 计算直接 Diff、选择两端快照和读取源码。即使两棵 Git 文件树相同也能发起对比。compare 报告的 `comparison` 包含可选的 `fromDesignId/toDesignId`、`fromMatch/toMatch`、`sections`、`transactions` 和业务 `summary`。双端均为 exact 时计算设计差异，否则按源码核验。证据接口允许读取冻结 Diff 的文件及比较项相应端点引用的路径，重命名按 old/new 侧解析。导出的自包含 HTML 展示相同端点、匹配态与结构化差异。

审查操作中的 `id` 是项目 ID。只有 `worktree` 接受 `target.workspaceId` 或 `target.main=true`，二者互斥。省略时 HTTP 工作台沿用项目主目录。不可用或不属于此项目的工作区返回 409 `ASSISTANT_WORKSPACE_UNAVAILABLE`，未知参数或互斥字段返回 400 `VALIDATION_FAILED`。其他类型仍以 Git 提交版本为准。

工作区报告可含启动时的 `workspaceKind` 和登记的 `workspaceId`。历史列表只读已保存的报告。详情额外返回 `worktreeAvailable`。原目录身份、分支或权限不再匹配时为 false，不改读项目下的其他目录。已完成且可复核时，`worktreeChanged` 表示当前 HEAD、变更清单或可读文本内容是否偏离启动时的记录。目录不可用或基线不足以判断时省略此字段。

登记工作区的已完成报告允许在证据接口中选择本次改动清单上的文件。原工作树不可用时新侧返回 `unavailable`，旧侧仍可按冻结提交读取。离线 HTML 保留来源标识、分支与基准，隐藏本地目录。原工作区已失效时可在其他目录导出，选中失效路径下的目录返回 400，防止重建已释放的目录。

不存在的 ref 或路径返回 404 `NOT_FOUND`（`details.object`）。

## 9. 数据库连接

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/db-connections` | `{ items: DbConnectionDTO[] }`（`{ id, name, type, host, port, database, username, tlsMode, createdAt, updatedAt }`，不含密码；`tlsMode` 为 `DbTlsMode`，D166） |
| POST | `/db-connections` | `{ name, type, host, port, database?, username, password, tlsMode }`（省略 `database` 或传空串均不指定初始库）（`password` 为凭据字段，可为空串）→ 201；密码经 credentials 模块加密保存；名称已被使用 409 `DB_CONNECTION_ALREADY_EXISTS`（AI 的工具按名称找连接） |
| PATCH | `/db-connections/:id` | 部分字段。省略 `database` 保持原值，传空串清除初始库。传 `password` 时替换密码 |
| DELETE | `/db-connections/:id` | 204；删除密码，项目关联随之删除 |
| POST | `/databases/clickhouse/check-driver` | `databases.checkClickhouseDriver` 仅界面可用。输入 `databases.clickhouseJdbcJar`、`databases.clickhouseMavenRepository`（均允许 null），按 24 检查本机文件，返回 `{ driverPath, java }`，不保存、不启动 Java、不连接数据库。无效输入返回 400，驱动不可用返回 503（08） |
| POST | `/databases/oracle/check-driver` | `databases.checkOracleDriver` 仅界面可用。输入 `databases.oracleJdbcJar`、`databases.oracleMavenRepository`（均允许 null），按 24 检查本机文件，返回 `{ driverPath, java }`，不保存、不启动 Java、不连接数据库。无效输入返回 400，驱动不可用返回 503（08） |
| POST | `/db-connections/:id/test` | `{ ok, serverVersion, database, error }` 返回实际库名（未选库或失败为 `null`）及服务器版本（MySQL / GoldenDB / ClickHouse `version()`，PostgreSQL / openGauss `version()` 去掉构建信息，SQL Server `SERVERPROPERTY('ProductVersion')`，Oracle JDBC `DatabaseMetaData.getDatabaseProductVersion()`）；连不上时 `ok: false`、`error` 为连接错误信息（不作为 HTTP 错误） |
| GET | `/db-connections/:id/catalogs` | `{ database: string \| null, databases: string[] }` 返回实际初始库和账号可见的库名 |
| GET | `/db-connections/:id/schema` | 可选查询参数 `database` 指定本次浏览的库，返回 `{ tables: Array<{ name, comment?, rows?, columns: Array<{ name, type, nullable, key?, default?, comment? }> }> }`（只读浏览；范围与各类型的差异见 24 §3） |
| POST | `/db-connections/:id/query` | `{ sql, limit?, database? }` → `{ columns, rows, truncated, elapsedMs }`：与 AI 的 `db_query` 同样的只读四道关（12 §6.11），但可用于任意连接；供应用助手使用（v1.1，15 §3） |

`type` 为 `DbType` 的七种之一（24）。每次访问数据库都单独建立连接、用完关闭（连接超时 `DB_CONNECT_TIMEOUT_MS`）。连不上返回 502 `DB_CONNECTION_FAILED`（`details.driverMessage`）。ClickHouse 的本地 Java 或 JDBC 依赖不可用时，测试连接、查看表结构和查询返回 503 `DB_CLICKHOUSE_DRIVER_UNAVAILABLE`；Oracle 同理返回 503 `DB_ORACLE_DRIVER_UNAVAILABLE`。

## 10. MCP 工具清单与操作清单

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/mcp/tools` | `{ items: Array<{ name, description, inputSchema, allowedKinds }> }`：执行 MCP 的工具名（`McpToolName`）、给模型的说明（英文；工具页显示 `copy/runtime.ts` 中的中文说明）、输入 JSON Schema（不含注入的会话参数）、允许的尝试类型；与 `tools/list` 同序 |
| GET | `/operations?expose=palette` | `{ items: OperationInfo[] }`：命令面板可用的操作（`expose.palette` 且非 critical）：id、标题 key、说明、风险、method、path、输入 JSON Schema；不带 `expose` 返回全部 |

## 11. SSE 事件

`GET /api/v1/events`（`Authorization` 通过查询参数 `?token=` 传递，因 EventSource 不支持头；仅本机）。

- 每条：`id: <bootId>-<seq>`（`bootId` 每次后端启动随机生成，`seq` 单调递增）、`event: <ServerEventType>`、`data: <JSON>`。
- 断线重连带 `Last-Event-ID`；服务端内存保留最近 `SSE_REPLAY_BUFFER` 条，能补则补；补不上（超出缓冲、或 `bootId` 不是本次启动）发送 `event: resync`（其 id 为当前位置），前端使所有查询失效重新拉取。首次连接（不带 `Last-Event-ID`）同样先收到 `resync`：页面在连上之前就读了数据，其间的事件无从补发，不重新拉取就会停在旧状态（如三条权限请求只显示两条，直到下一个相关事件）。
- 事件 schema 为 `shared/contracts/events` 的 `serverEventSchema`；各里程碑随实体加入对应事件。
- 事件只做「失效通知 + 必要增量」，前端以 TanStack Query 缓存为准：收到 `task.updated` 就 `setQueryData` 或 `invalidate` 对应 key。

| ServerEventType | data | 前端处理 |
| --- | --- | --- |
| `task.updated` | `TaskSummaryDTO` | 更新列表与详情缓存 |
| `task.deleted` | `{ taskId, projectId }` | 任务被删除（42）：移除详情缓存，刷新任务列表（含挂在其前缀下的批次、需求计划、定时任务）与质量和用量 |
| `node.updated` | `{ taskId, node: NodeSummaryDTO }` | 更新详情中的节点 |
| `plan.updated` | `{ taskId, plan: PlanDTO }` | |
| `attempt.updated` | `{ taskId, nodeId, attempt: AttemptSummaryDTO }`（调试尝试 `taskId`、`nodeId` 为 null） | 状态、提醒次数、当前进展变化时 |
| `attempt.transcript` | `{ attemptId, entries: TranscriptEntry[] }` | 追加到正在查看的会话流 |
| `inbox.updated` | `{ item: InboxItemDTO, blockingCount }` | 徽标（同 `/inbox/count`，D119）与列表 |
| `delivery.updated` | `{ taskId, delivery: DeliveryDTO }` | |
| `runtime.updated` | `RuntimeDTO` | 运行环境指示 |
| `model_slots.updated` | `ModelSlotsDTO` | 模型额度的占用、上限或排队变化（D186），开发工作区概览显示「使用模型的会话 3 / 4 · 排队 2」 |
| `settings.updated` | `{ keys: SettingKey[] }` | 重新拉设置（主题、模式即时生效） |
| `assistant.timers.updated` | `{ conversationId }` | 刷新会话等待条、条件接续卡、定时抽屉及全局「会话定时」分区。首次读取尚未返回时，取消该次旧读取后重新查询 |
| `assistant.updated` | `AssistantConversationDTO` | 对话列表与面板（忙碌、待回复的权限请求） |
| `assistant.transcript` | `{ conversationId, entries: TranscriptEntry[] }` | 追加到面板的消息流，含 `confirmation`（确认卡片）、`attachment`（会话产物，覆盖已有文件时 `data.updated` 为 `true`，同轮按路径去重）、`entity_ref`（`{ kind, id, title }`，产出对象的导航卡片，D66）、`chart`（`{ chart: ChartSpec }`，助手画的图，35 §4）条目（10 §3）。`tool_result` 的可选 `validationTool` 为后端核实的工具全名，仅供失败标题使用。历史页沿用相同结构 |
| `assistant.confirmation` | `AssistantConfirmationDTO` | 确认卡片的状态与结果 |
| `assistant.navigate` | `{ conversationId, target: AssistantPageRef }` | 助手调用 `open_page`：跳转，面板打开并显示该对话（目标为主页时由主页显示对话，D112）；项目设计入口包括 `designs`、`design_new` 和 `design_workbench`（需 `designId`） |
| `assistant.open_form` | `{ conversationId, form: AssistantForm, values }` | 助手调用 `open_form`：打开表单并预填（不含凭据字段） |
| `assistant.reveal_file` | `{ conversationId, absolutePath }` | 助手调用 `reveal_file`：经 preload 在 Finder 中显示 |
| `assistant.export_deck` | `{ conversationId, deckId, format }` | 助手调用 `export_deck`：界面打开这份 PPT，由页头执行与「导出」按钮相同的导出（28 §4） |
| `knowledge.updated` | `{ conversationId }` | 知识问答：新一轮、答案提交、一轮结束、权限请求等待或已处理、权限档位修改、删除时；对话与列表重新拉取（研究过程与流式回答的草稿沿用 `attempt.transcript`：研究尝试的正文每 `KNOWLEDGE_DRAFT_FLUSH_CHARS` 个字符推送一次，草稿 = 最后一个非提交工具调用之后的正文，18 §5.5） |
| `browser.frame` | `BrowserFrame`（`{ attemptId, taskId, seq, tool, url, file }`） | AI 浏览器动作后的画面（v1.3 B2，29 §8.2）；任务页「预览」页签观看 AI 会话时跟随最新一张 |
| `browser.tab_updated` | `UserTabState`（`{ tabId, taskId, url, viewport, consoleErrors, failedRequests }`） | 用户的预览标签页换了页面、尺寸，或当前页面的控制台错误（含未捕获异常）与失败请求（网络错误或 ≥ 400）数变了（v1.3 B2，29 §8.1）；计数随主框架的新文档重新开始 |
| `preview.updated` | `Preview`（`{ taskId, state, url, logTail }`） | 页面预览（v1.3，29 §4.2）：每次状态变化后；任务页的预览页签直接用它更新 |
| `schedule.updated` | `{ scheduleId }` | 定时任务（v1.2）：创建、修改、暂停 / 恢复、每次运行、删除后；定时任务列表与详情重新拉取（查询挂在任务列表前缀下，开出的任务状态变化也会刷新，22 §9） |
| `initiative.updated` | `{ initiativeId }` | 需求计划（v1.3，34 §10）：创建、修改阶段与工作包、确认、开启阶段、开始工作包、开始失败、标记已合入、放弃、删除后；工作包任务的变化另由 `task.updated` 刷新（查询挂在任务列表前缀下） |
| `git_review.updated` | `{ reviewId, projectId }` | Git 工作台的审查开始、提交问题、结束时；审查与列表重新拉取（27 §7.4） |
| `team.scan_updated` | `{ projectId, done, total }` | 团队页第一次读取项目的提交时的进度（33 §7.2）；界面显示进度，不重新拉取 |
| `team_analysis.updated` | `{ projectId, analysisId }` | 成员分析排队、开始、提交、结束时；该项目的团队查询重新拉取 |
| `deck.updated` | `{ deckId }` | PPT：AI 工作开始与结束、每次提交通过、权限请求等待或已处理、页面修改、删除时；PPT 与列表重新拉取（23 §8） |
| `design.updated` | `{ designId }` | 项目设计的结构化提交写入后，重新拉取设计详情和列表（44 §8） |
| `resync` | `{}` | 全部失效 |

## 12. 应用助手（v1.1）

见 [15-assistant.md](15-assistant.md)。这些操作 `expose.assistant = false`（助手不能确认自己的调用），也不进命令面板。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/assistant/timers?conversationId` | `assistant.listSessionTimers` 返回 `{ waits, schedules, conditions? }`。定时等待只列 pending，任务含已暂停和已完成。条件接续含原发言、条件与下一步、进度、目标、截止、状态、原因及是否排队，含终态。省略 conversationId 则查全部 |
| POST | `/assistant/condition-waits/:waitId` | `assistant.updateConditionWait` 接受 `{ action }`，取 `pause`、`resume` 或 `cancel`。成功返回 204。恢复时重查，已结束的等待不可恢复，非法状态变更返回 409 |
| PUT | `/assistant/session-schedules/:scheduleId` | `assistant.updateSessionSchedule` 接受部分字段 `title, prompt, kind, spec, maxRuns, status`，maxRuns 传 null 取消上限，status 可为 active 或 paused。返回更新后的任务 |
| DELETE | `/assistant/session-schedules/:scheduleId` | `assistant.deleteSessionSchedule` 删除会话定时任务，成功返回 204 |
| POST | `/assistant/waits/:waitId/cancel` | `assistant.cancelSessionWait` 取消指定的定时等待，成功返回 204 |
| GET | `/assistant/conversations` | `{ items: AssistantConversationDTO[] }`，最近更新在前；`AssistantConversationDTO` 包含 `{ id, title, projectId, delegationParentId?, delegationActive?, delegationWaiting?, continuation, busy, queuePosition, pendingPermissions, usage, createdAt, updatedAt }`。`projectId: string \| null`，`continuation` 对普通会话为 `null`，续接时为 `{ sourceConversationId, sourceAvailable, cutoffSeq, createdAt, handoffKind, attachmentIds, draftText, consumedAt }`。`busy`、队列位置和待处理权限请求只在内存中，`usage` 持久化；队列位置 1 为下一个，未排队为 `null`（D186） |
| POST | `/assistant/conversations` | `{ title?, projectId? }` → 201；`projectId` 可空，未知项目返回 404 `PROJECT_NOT_FOUND`。opencode 会话在第一条消息时创建 |
| POST | `/assistant/conversations/:id/continuations` | `assistant.continue`，`{ requestId, attachmentIds }` → 201 新对话。同 UUID 与来源返回同一结果；来源忙碌返回 409 `ASSISTANT_BUSY`。附件须属于来源会话，仅勾选项绑定到新会话 |
| GET | `/assistant/conversations/:id/continuation/history?afterSeq=` | `assistant.continuationHistory`，读取来源消息流截至创建时的序号，返回 `TranscriptPage`。来源已删除返回 404 `ASSISTANT_CONVERSATION_NOT_FOUND` |
| GET | `/assistant/conversations/:id/attachments` | `assistant.attachments`，返回 `{ items: AttachmentDTO[] }`，仅列该对话有权读取的用户附件 |
| POST | `/assistant/context-snapshots` | `assistant.snapshotContext`，`{ source: { kind: 'task', taskId, nodeId? } \| { kind: 'selection', text, page: AssistantPageRef, quote?: 'message' \| 'card' \| 'file' } \| { kind: 'conversationFile', id, path } \| { kind: 'workspaceFile', id, workspaceId, path } }` → 201 `AttachmentDTO`。用户显式引用资料，write，不暴露给助手或命令面板。任务／步骤信息由后端读取；不存在 404 `TASK_NOT_FOUND` / `NODE_NOT_FOUND`，步骤必须属于任务。选中文字 trim 后 1–12000 字符，超长／空白／多余字段 400 `VALIDATION_FAILED`；仅文字，NUL 等仍由附件边界拒绝。可选 quote 标记消息片段、卡片摘要或文件位置（仅相对路径，不附内容），保存为固定文本资料。文件的 id 为会话 ID，path 为相对路径。conversationFile 经对话产物入口读取，本机受限表格仅保存虚拟位置。workspaceFile 按会话绑定的工作区核对目录并读取图片或 Office 文件，发送时复核工作区归属。工作区文本仍走带版本的 workspaceFiles。沿用现有附件查看、移除、绑定与清理接口 |
| GET | `/assistant/conversations/:id` | 不存在 404 `ASSISTANT_CONVERSATION_NOT_FOUND` |
| DELETE | `/assistant/conversations/:id` | 204；先中止运行并删除底层会话，失败保留本地对话以便重试；成功后清理确认、待发消息、任务跟进记录、消息流 JSONL 与 `files/<id>/`。正在异步建会话/发送或另一删除中返回 409 `ASSISTANT_BUSY`，防止孤儿会话和删除期间回传 |
| POST | `/assistant/conversations/:id/messages` | `{ text, context: AssistantPageRef, delegationId?, workRefs?: WorkReference[] }` → 对话。补充说明只接受当前父会话的委派 ID，不匹配时返回 404 ASSISTANT_DELEGATION_MISSING。引用随模型上下文发送，用户正文保持原样；`AssistantPageRef = { page: AssistantPage, params: { taskId?, nodeId?, projectId?, workflowKey?, knowledgeConversationId?, deckId?, designId?, slideId?, batchId?, scheduleId? } }`（每个页面需要的参数见 `ASSISTANT_PAGE_PARAMS`），后端据此在本轮 `system` 中写明当前页面与选中对象；项目设计工作台上下文使用 `designId`；正在创建会话、发送请求、删除或等待模型回复时 409 `ASSISTANT_BUSY` |
| POST | `/assistant/conversations/:id/abort` | 停止本轮回复 |
| PUT | `/assistant/conversations/:id/preview` | `assistant.bindPreview`，界面专用、不对助手开放；`{ preview: { taskId, tabId, hidden?: boolean } \| null }` → 204。只接受属于该任务的真实用户预览，不能绑定 AI 页签。同一对话临时隐藏原标签时传 `hidden: true`，暂停读页和操作，保留原控制方。仅返回同一有效标签后继续。关闭标签、离开对话或任务仍传 `null` 并撤销控制，删除后的清理也幂等。仅保存在内存 |
| PUT | `/assistant/conversations/:id/browser-control` | `assistant.controlBrowser`，界面专用。 `{ tabId, enabled }` → `{ enabled }`；启用仅接受当前对话关联的项目预览。网页动作通过助手现有确认接口批准一次。 |
| GET | `/assistant/conversations/:id/browser-control?tabId=` | `assistant.getBrowserControl`，返回当前操作方 `mode`（`off`、`assistant`、`manual`）及本地对话记录 `activity`。当前对话正在操作该页签时另有 `action`，仅包含动作种类。接管、撤销或动作完成后不再返回该字段 |
| PUT | `/assistant/conversations/:id/browser-control/handoff` | `assistant.handoffBrowser`，`{ tabId, manual }`，204。接管暂停助手读页和操作并使旧确认失效，交回恢复当前授权 |
| POST | `/assistant/conversations/:id/permissions/:permissionId` | `{ reply: PermissionDecision }`：答复助手会话的待处理权限请求，不存在或已在提交中返回 404 `NOT_FOUND`。实际答复作为 `permission_reply` 进入对话消息流和历史（10 §3）。`always` 限当前对话，Bash 缺少可复用证据时只允许本次。答复后记录写入失败会记错误日志，已处理请求仍关闭 |
| GET | `/assistant/conversations/:id/history?before=` | 助手界面首次从末尾取最近 8 轮，每页按时间升序返回完整轮次。响应含 `entries`、供实时事件去重的 `lastSeq`、取更早一页的游标 `before`（到头为 null）。追加记录后旧游标仍然有效。 |
| GET | `/assistant/conversations/:id/transcript?afterSeq=` | 消息流分页（非清单路由，格式同 `/attempts/:id/transcript`；`done` 恒为 false：对话不会结束） |
| GET | `/assistant/external-mcp` | `assistant.externalMcp`（read，仅界面）：`{ items: Array<{ name, status: ExternalMcpStatus, error: string \| null }> }`：opencode `mcp.status`（助手目录）报告的 MCP 服务器，去掉应用自己的 `agent-workflow` 与 `agent-workflow-app`，按名称排序；opencode 没就绪 503 `OPENCODE_NOT_READY`（28 §4） |
| GET | `/assistant/conversations/:id/files` | `{ items: Array<{ path, absolutePath, size, modifiedAt }> }`：`files/<id>/` 下助手写的文件 |
| GET | `/assistant/conversations/:id/confirmations` | `{ items: AssistantConfirmationDTO[] }`，按创建时间；`AssistantConfirmationDTO = { id, conversationId, operationId, title, risk, input, status, executing?: true, producedId?: string, result: { ok: true, output } \| { ok: false, error } \| null, createdAt, resolvedAt }`；无返回值的成功操作及旧版缺失 output 的成功记录均返回 `output: null` |
| POST | `/assistant/confirmations/:id/confirm` | `{ alwaysAllow? }`：执行操作并把结果作为下一条消息发回会话；`alwaysAllow` 只允许 write 级（critical 400 `VALIDATION_FAILED`），同时把操作加入 `assistant.alwaysAllow`；已处理 409 `STATE_TRANSITION_INVALID`；不存在 404 `ASSISTANT_CONFIRMATION_NOT_FOUND` |
| POST | `/assistant/confirmations/:id/cancel` | 会话收到「用户取消了该操作」 |
| GET | `/assistant/memories` | `memory.list`，read，返回 `{ items: AssistantMemoryDTO[] }`，按更新倒序。 |
| POST | `/assistant/memories` | `memory.create`，critical，`{ projectId: string \| null, content }` → 201。用户可直接保存；助手另走提议和确认流程。 |
| PATCH | `/assistant/memories/:id` | `memory.update`，write，`{ content }` → `AssistantMemoryDTO`。 |
| DELETE | `/assistant/memories/:id` | `memory.delete`，critical，→ 204。 |

| POST | `/assistant/whisper` | `assistant.whisper`，`{}` → `{ text }`（1–120 字符）；沿用默认模型，独立 `aw-companion` 会话，禁用全部工具，不保存到工作聊天；并发 409 `ASSISTANT_BUSY`，运行时不可用 `OPENCODE_NOT_READY`，空输出／模型错误／取消／超时 `OPENCODE_REQUEST_FAILED`。write，不暴露给助手或命令面板 |
| POST | `/assistant/whisper/stop` | `assistant.stopWhisper`，`{}` → 204；取消在途生成并清理临时会话；无在途请求时仍成功 |

`AssistantMemoryDTO` 包含 `id`、`projectId`、`content`、`sourceConversationId` 和 `updatedAt`，范围和来源的 ID 可为空。正文去除首尾空白后为 1–800 字符。修改、删除不存在的记录返回 404 `ASSISTANT_MEMORY_NOT_FOUND`。这四个操作仅供管理界面使用。

**同一讨论里的工作引用（[56](56-session-collaboration.md)）**。主页与侧栏调用同一发送接口，路径中的 `id` 是实际接收会话。`context` 随当前页面变化。显式选择的 `workRefs` 在用户移除前保留原定位，与翻页、文件、附件和单项委派补充说明互相独立。普通消息可省略。

| `kind` | `id` 和可选定位 |
| --- | --- |
| `deck` | 文稿 ID，可带 `slideId` |
| `knowledge_conversation` | 问答线程 ID，可带 `turnId`。从 1 开始的 `cite` 须同时提供 `turnId` |
| `task` | 任务 ID，可带当前计划中的 `nodeId` |
| `git_review` | 报告 ID，可带 `tab` 或 `findingId`。选中发现时定位 findings |
| `design` | 设计 ID，可成对传 `targetKind`（section 或 transaction）和 `targetId`。章节须选中，交易图须属于该设计已选章节 |
| `initiative` | 计划 ID，可带 `itemId`。工作包按 ID 定位，阶段从当前原件取得 |
| `batch` | 批次 ID，可带属于该批次的 `taskId` |
| `schedule` | 定义 ID，可带属于该定义的 `runId` |
| `delegation` | 委派 ID，读取已记录的委派结果 |
| `todo`、`note` | 个人待办或笔记 ID，交给同一项目的主会话。无项目记录送入未指定项目的主会话 |

每个引用只接受表中的字段。入队时校验，获得执行资格时按原顺序重新读取当前可见的协作材料和单项委派，发出前再核对位置和访问资格。旧式 `delegationId` 仍允许直接父会话查看已留档结果。协作资料须属于本会话或可见下级，并核对页、轮次、引用序号和节点归属。个人记录单独按主会话的工作台权限与项目归属核对，入队与实际发送时重新读取，个人记录不进入协作树。受理后按原关联回填待办的 `linkedConversationId`，用户另选的关联不得覆盖。字段错误返回 `VALIDATION_FAILED`，原件或位置不再可用时沿用相应业务的未找到错误。首次校验失败不写入用户消息。入队后才失效的引用保留原发言和错误。两种情况都不交给模型，也不回挂待办。工作引用不改变角色和项目权限。

主动消息会校验页面背景中的项目设计、任务产物版本、功能测试执行和团队成员。明确指定的历史版本必须属于原任务。成员使用项目已收录的身份和提交作者。位置失效返回 404，只有应用回传可附上上次页面已失效的提示继续投递。

确认结果与待发通知持久化在同一事务；会话忙、运行时不可用或发送失败时保留通知，重启后可随下一条用户消息投递，投递成功才移除，不重新执行业务操作。应用回传结果时，若用户上一条消息所在页面的对象已被删除，system 明确说明该页面已失效，仍正常发送结果；用户主动发送消息时仍严格校验所报页面对象。

助手通过 `tasks.create`（用户确认或已总是允许）创建的普通任务，后续 `review` / `failed` / `completed` 会回到原对话。HTTP 输入输出契约不变，不跟进界面直接创建、取消确认或其他对话的任务。通知带任务编号、页面链接、事件时间、已有结果及检查结论；失败带阶段与原因，完成带实际交付记录。`review` 仅表示等待验收；跳过的检查不算通过，创建 PR 不等于已合并。通知不触发重试或交付。应用启动与运行时恢复 ready 后尝试投递；助手忙时等本轮结束，发送失败仍可随下一条用户消息继续。外部已接收但本地未确认删除时的崩溃仍可能导致重复通知。

`AssistantUsageDTO = { latest: AssistantTurnDTO | null, recordedFrom: number | null, turns, unknownTurns, tokensInput: number | null, tokensOutput: number | null }`。`latest` 包含 `id, source, status, endReason, model, startedAt, endedAt, elapsedMs, tokensInput, tokensOutput, timeoutMs`。未开始记录时 `latest` / `recordedFrom` / tokens 为 null；已有轮次但模型未报告的用量仍为 null，累计只加已知报告，`unknownTurns` 单独列出。`source` 区分 `user` / `app`；结束状态与原因见 08。后端重启中断的耗时未知，其他结束轮次记录 Clock 的实际墙钟耗时；运行中读取时计算至当前时刻。`assistant.updated` 同步这些值，三个聊天入口共用。

桌宠复用全部对话端点，`AssistantPage.Desktop = desktop` 的参数为空。角色窗口的本地 IPC（`configure({ enabled, size })`、`setPanel(none | chat | bubble)`、`onLayout`）边界见 [32 §4](32-companion-assistant.md#4-实现分层)。

## 13a. 知识问答（v1.1）

`knowledge.ask`、`decks.create`、`designs.create` 和 `designs.listTemplates` 可传顶层 `workspaceId`（UUID）选取项目的已登记工作区，或 `main: true` 选取项目主目录。两者互斥。HTTP 省略时保留原有默认值，助手在同项目默认沿用对话工作区。`knowledge` 的 `turns[]` 和 `deck` 的 `runs[]` 可返回 `codeLocation: {branch: string | null, head: string | null}`，标明实际启动位置。列表和详情在对象绑定了工作区时返回该字段，后续操作按对象保存的来源执行。已释放、替换或失去配置授权的来源会阻止新的实时读取与生成，不改变历史回答、文稿资料或已生成章节。

见 [18-knowledge.md §4](18-knowledge.md#4-api操作清单)。全部不进命令面板。资料来源选项、资料快照和权限档位管理由界面调用，其他操作开放给助手（D68）。助手新建知识对话由后端继承发起对话的权限；助手追问现有知识对话时沿用该知识对话已保存的档位。

| 方法 | 路径 | 操作 | 风险 | 说明 |
| --- | --- | --- | --- | --- |
| GET | `/knowledge/conversations?projectId&query&limit&cursor` | `knowledge.list` | read | `{ items: KnowledgeConversationSummaryDTO[], nextCursor }`，按 `updated_at` 倒序；`query` 匹配问题与回答 |
| GET | `/knowledge/conversations/:id` | `knowledge.get` | read | `KnowledgeConversationDTO`（`permissionMode`、项目关联数据库与设计数量、全部轮次、状态、回答、引用、`awaitingInput`） |
| GET | `/knowledge/projects/:projectId/sources` | `knowledge.sourceOptions` | read | `{ defaults, databaseCount, designCount }`。设计数量是项目内已保存设计的总数，包含未完成设计。 |
| POST | `/knowledge/conversations` | `knowledge.ask` | read | `{ projectId, workspaceId?, main?, question, sources?, model?, permissionMode? }`（界面省略权限时为 `ask`；`model`：`provider/model`；`null` 为 opencode 默认；省略为 `ai.defaultModel`，D67 ④） → 201 详情。省略整个 `sources` 时采用服务端默认值：代码、文档、项目设计开启，数据库仅在项目已关联连接时开启，网络检索关闭。显式选择优先，显式对象或历史记录缺少 `design` 时按关闭处理。启用设计且有就绪设计时，首轮附三类设计目录和基线。追问沿用已有上下文。opencode 未就绪 503；项目无关联数据库却勾选数据库 400 |
| POST | `/knowledge/conversations/:id/turns` | `knowledge.followUp` | read | `{ question, model? }`（可换模型）；上一轮研究中 409 `KNOWLEDGE_CONVERSATION_BUSY` |
| PATCH | `/knowledge/conversations/:id/permission-mode` | `knowledge.setPermissionMode` | critical | `{ permissionMode }` → 更新后的 `KnowledgeConversationDTO`；仅界面调用；可以在研究中修改，之后的新权限请求采用新档位，现有待审批项继续等待处理。研究员的只读限制与资料范围继续生效 |
| POST | `/knowledge/conversations/:id/stop` | `knowledge.stop` | write | 中止研究中的一轮；已结束 409 `STATE_TRANSITION_INVALID` |
| DELETE | `/knowledge/conversations/:id` | `knowledge.delete` | critical | 204；研究中 409 |
| GET | `/knowledge/turns/:turnId/citations/:index` | `knowledge.citation` | read | `CitationSourceDTO`（18 §6.3）；设计引用返回原摘录与 `current` / `updated` / `deleted`；404 `KNOWLEDGE_CITATION_NOT_FOUND` / `KNOWLEDGE_SOURCE_UNAVAILABLE` |
| POST | `/knowledge/conversations/:id/task-material` | `knowledge.snapshotTaskMaterial` | write | `{ turnId, from, to, citations }`。原文按 UTF-16 半开区间定位，长度不超过 8000 字符。引用按原编号从 1 开始。读取指定已校验回答，返回 201 `AttachmentDTO`。来源或引用不存在返回 404，有效回答之外的范围返回 400。创建任务时以现有 `attachmentIds` 绑定，同一资料仅可在来源项目绑定。 |

## 13b. 质量与用量（v1.1）

见 [19-insights.md §4](19-insights.md#4-api操作清单)。全部 `risk = read`、`expose.assistant = true`、不进命令面板（D79 ④）。

| 方法 | 路径 | 操作 | 说明 |
| --- | --- | --- | --- |
| GET | `/insights?period&from&to` | `insights.summary` | `InsightsSummaryDTO`：时间段（含时区）、tokens 用量合计（不含成本，D79）与按项目 / 流程 / 角色 / 模型 / 用途的拆分、按天趋势、质量、`attention`；`period = custom` 缺日期、其余时间段带日期、`from > to` 或超过 `INSIGHTS_MAX_DAYS` 天为 400 |
| GET | `/insights/tasks?period&from&to` | `insights.tasks` | `{ items: InsightsTaskDTO[] }`：时间段内结束或有用量的任务及其数字（钻取用） |

全局 `insights.summary` 可附带 `cache?: CacheSummary`，只取所选时段内的近期助手请求，字段见「会话上下文详情」。项目受限的委派请求和没有样本的时间段省略该字段。任务统计、分组与钻取维持原口径。

## 13b′. 团队（v1.3，33 §8.1）

全部 `expose.assistant = true`、不进命令面板；不打分、不排名（D128）。时间段参数 `ref?`（缺省为项目默认分支，本地或远端分支都可）、`period`（`TeamPeriod`）、`from` / `to`（只随 `custom`，最多 `TEAM_MAX_DAYS` 天）、`granularity?`（`day` 时最多 `TEAM_MAX_BUCKETS` 天）。第一次读取一个项目的提交时请求等到读完，期间发 `team.scan_updated`。

| 方法 | 路径 | 操作 | 说明 |
| --- | --- | --- | --- |
| GET | `/projects/:id/team` | `team.summary` | `TeamSummaryDTO`：分支最新提交与上次获取时间、时间段与分桶、团队合计与上一段、中位数、按姓名排序的成员（指标、上一段、每桶的点）、非成员、模块分布、每位成员同一时间段最近的 AI 分析；分支不存在 404 |
| GET | `/projects/:id/team/members/:member` | `team.member` | `TeamMemberDetailDTO`：一位成员（主身份邮箱）的指标、趋势、身份、改动分布；从未出现的邮箱 404 |
| GET | `/projects/:id/team/commits?member&cursor` | `team.commits` | 成员在时间段内的提交，新的在前，每页 50 |
| PUT | `/projects/:id/team/identities` | `team.identities.update` | write：`{ email, memberEmail?, displayName?, hidden? }`；合并时连同已合并到它的身份一起移动；合并到自己或到已合并的身份为 400 |
| GET / PUT | `/projects/:id/team/settings` | `team.settings.get` / `update` | 排除与测试文件的 glob、超大提交行数；`null` 恢复默认 |
| POST | `/projects/:id/team/analyses` | `team.analyses.create` | write，201：`{ members[], …时间段 }`，为每位成员排队一个 AI 分析；运行时未就绪 `OPENCODE_NOT_READY`；同一成员、分支、时间段已有排队或进行中的分析 `TEAM_ANALYSIS_EXISTS`；成员在这段时间没有提交 `VALIDATION_FAILED` |
| GET | `/projects/:id/team/analyses?member` | `team.analyses.list` | 新的在前 |
| GET | `/team/analyses/:analysisId` | `team.analyses.get` | `TeamAnalysisDTO`（含报告与 `quality`） |
| POST | `/team/analyses/:analysisId/cancel` | `team.analyses.cancel` | write：取消排队或运行中的分析 |

## 13c. 批量任务（v1.1）

见 [20-batch-tasks.md §7](20-batch-tasks.md#7-api-与操作清单)。全部 `expose.assistant = true`；`batches.create` 进命令面板。

| 方法 | 路径 | 操作 | 风险 | 说明 |
| --- | --- | --- | --- | --- |
| GET | `/batches?projectId&limit&cursor` | `batches.list` | read | `{ items: BatchSummaryDTO[], nextCursor }`，按编号倒序；游标为上一页最后一个批次的编号 |
| POST | `/batches` | `batches.create` | write | `{ projectId, workflowId, requirementTemplate, targets, baseBranch? }` → 201 `BatchDetailDTO`；只用 `fixed` 流程（否则 400 `VALIDATION_FAILED`，`path: ['workflowId']`）；模板须含 `{{target}}`，目标 1–20 个、单行、不重复，替换后的需求不超过 `REQUIREMENT_MAX_CHARS`；子任务 `confirm_plan = false`，创建后立即开始；`produces: batch` |
| GET | `/batches/:id` | `batches.get` | read | `BatchDetailDTO`（每个目标的任务摘要与本轮交付）；404 `BATCH_NOT_FOUND` |
| POST | `/batches/:id/deliver` | `batches.deliver` | critical | `{ strategy? }`（`squash` / `merge` / `rebase`，默认 `delivery.defaultStrategy`；报告流程一律 `report_only`）→ `{ batch, outcomes: [{ taskId, taskKey, target, outcome, error }] }`：按目标顺序逐个交付「待合并」的子任务（§5.3），冲突与失败的停在 `review`，其余继续 |

批次不新增 SSE 事件：进度随子任务的 `task.updated` 变化，前端批次查询挂在任务列表的缓存前缀下一并刷新。

## 13c′. 需求计划（v1.3，34 §10、§15）

N2a 实现组合模板，N2b 加入 AI 拆解（`templateKey` 省略时）、重新拆解与细化。全部 `expose.assistant = true`（`initiatives.saveDraft` 除外：整份改写阶段与工作包是页面编辑器的事），不进命令面板（从主页「直接开始」面板开始）；`initiatives.create` 的 `produces: initiative`，其余带 `id` 的操作 `refs.id = initiative`。

| 方法 | 路径 | 操作 | 风险 | 说明 |
| --- | --- | --- | --- | --- |
| GET | `/initiative-templates` | `initiativeTemplates.list` | read | `{ items: InitiativeTemplateDTO[] }`：内置组合模板按内置顺序，其后是自定义模板（按创建时间） |
| POST | `/initiative-templates` | `initiativeTemplates.create` | write（仅 UI） | `{ key, name, description, phases, items }` → 201 模板；按 `validateInitiativeDraft(…, { template: true })` 校验（工作包须使用可独立启动且无需页面测试授权范围的流程，至少一个工作包的需求含 `{{requirement}}`，否则 `INITIATIVE_BREAKDOWN_INVALID` 子码 `TEMPLATE_REQUIREMENT_MISSING`）；key 已被占用 `INITIATIVE_TEMPLATE_ALREADY_EXISTS`。「存为模板」与「复制」都是界面预填后调用它（34 §15.6），没有单独的操作 |
| PUT | `/initiative-templates/:key` | `initiativeTemplates.update` | write（仅 UI） | 同上，就地修改；内置模板 `INITIATIVE_TEMPLATE_READONLY`；用它开始的需求计划不受影响（快照） |
| DELETE | `/initiative-templates/:key` | `initiativeTemplates.delete` | critical（仅 UI） | 204；内置模板 `INITIATIVE_TEMPLATE_READONLY`；用它开始的需求计划保留阶段与工作包，页头的来源变为空 |
| GET | `/initiatives?projectId&limit&cursor` | `initiatives.list` | read | `{ items: InitiativeSummaryDTO[], nextCursor }`，按编号倒序 |
| POST | `/initiatives` | `initiatives.create` | write | `{ projectId, templateKey?, allowedWorkflows?, requirement, attachmentIds?（≤ 9）, baseBranch?, review = false, confirmItemPlans = false }` → 201 `InitiativeDetailDTO`；模板的 `{{requirement}}` 替换为需求后校验（`INITIATIVE_BREAKDOWN_INVALID`，替换后过长为 `VALIDATION_FAILED`）；`review` 为假时直接确认并开启第 1 阶段，可以开始的工作包立即开始；省略 `templateKey` 时由 AI 拆解：先校验 `allowedWorkflows` 都存在（省略时存为默认：会改动仓库的内置流程，`isDefaultInitiativeWorkflow`，34 §5.1；用模板创建的为 `null`，不限），建好空的需求计划并开始一次 `breakdown` run（`breaking_down`），交上来的草稿停在 `draft_ready` 等确认 |
| GET | `/initiatives/:id` | `initiatives.get` | read | `InitiativeDetailDTO`：阶段（含是否已开启）、工作包（显示状态、当前任务摘要、本轮交付、开始失败的原因）、资料附件；404 `INITIATIVE_NOT_FOUND` |
| GET | `/initiatives/:id/coverage-trace` | `initiatives.coverageTrace` | read | 批量返回覆盖版本及包身份快照、每包当前和历史任务、各任务最近交付与清单项的最后所属版本、结论与状态；移除的项标记 `isCurrent: false`；旧数据未关联验收项时不猜测 |
| PUT | `/initiatives/:id/draft` | `initiatives.saveDraft` | write | `{ phases, items }` 整体替换，校验同 AI 的拆解（含 `WORKFLOW_NOT_ALLOWED`：流程须在需求计划的可选范围内）；已开始、已完成、已放弃的工作包必须原样保留（`ITEM_NOT_EDITABLE`），不能删去已开启的阶段（`INITIATIVE_NOT_EDITABLE`）；已开启阶段里新加的、可以开始的工作包随即开始 |
| POST | `/initiatives/:id/confirm` | `initiatives.confirm` | write | 只在 `draft_ready`；第一次确认时开启第 1 阶段 |
| POST | `/initiatives/:id/phases/:phase/open` | `initiatives.openPhase` | write | 只能是下一个阶段，且之前的工作包都已完成，否则 409 `INITIATIVE_PHASE_NOT_READY`（`details.items`）；`autoOpen` 的阶段由后端自动开启；`refine = true` 时不开启，而是开始一次细化 run（`open_phase = k`），确认它的草稿时开启 |
| POST | `/initiatives/:id/rebreakdown` | `initiatives.rebreakdown` | write | `{ instruction? }`；只在从未确认的 `draft_ready` / `breakdown_failed`；在原会话里带意见与当前草稿重新拆解 |
| POST | `/initiatives/:id/refine` | `initiatives.refine` | write | `{ instruction? }`；确认过、未全部完成、不是草稿时；只能改未开始的工作包（D136） |
| POST | `/initiatives/:id/items/:key/start` | `initiatives.startItem` | write | 草稿未确认时（如细化后）409 `INITIATIVE_NOT_EDITABLE`；只在 `ready`：开始失败后重试，或任务取消后重新开始（新建任务，旧任务留在任务列表）；否则 409 `INITIATIVE_ITEM_NOT_READY` |
| POST | `/initiatives/:id/items/:key/merged` | `initiatives.confirmMerged` | write | 只在 `pr_open`：用户确认 PR 已合入（并已拉取到本地基础分支） |
| POST | `/initiatives/:id/items/:key/drop` | `initiatives.dropItem` | write | `{ reason }`；在 `ready` / `waiting` / `phase_closed` / `pr_open` 时；任务进行中要先取消 |
| POST | `/initiatives/:id/phases/:phase/deliver` | `initiatives.deliverPhase` | critical | `{ strategy? }` → `{ initiative, outcomes: [{ itemKey, taskId, taskKey, outcome, error }] }`：同批量交付（13c），只限这个阶段的工作包；报告类一律 `report_only` |
| DELETE | `/initiatives/:id` | `initiatives.delete` | critical | 204；工作包的任务保留为普通任务 |

工作包的任务就是普通任务：作答、权限、重试、再改改、交付都在任务页。任务的 `task.updated` 让后端重新计算所属需求计划：开启 `autoOpen` 的阶段、开始依赖已完成的工作包；应用启动时对已确认的需求计划做一次同样的检查。

## 13d. 定时任务（v1.2）

见 [22-scheduled-tasks.md §9](22-scheduled-tasks.md#9-api-与操作清单)。全部 `expose.assistant = true`；`schedules.create` 进命令面板。

| 方法 | 路径 | 操作 | 风险 | 说明 |
| --- | --- | --- | --- | --- |
| GET | `/schedules?projectId` | `schedules.list` | read | `{ items: ScheduleDTO[] }`，按创建时间倒序，不分页 |
| POST | `/schedules` | `schedules.create` | write | `{ projectId, workflowKey, requirement, frequency, baseBranch? }` → 201 `ScheduleDetailDTO`；只用 `fixed` 流程（否则 400 `VALIDATION_FAILED`，`path: ['workflowKey']`）；基础分支须存在（`GIT_BASE_BRANCH_NOT_FOUND`）；`produces: schedule` |
| GET | `/schedules/:id?runId` | `schedules.get` | read | `ScheduleDetailDTO`。默认取最近 `SCHEDULE_RUNS_SHOWN` 次运行。可选的 `runId` 不在其中时追加指定记录。定义缺失返回 404 `SCHEDULE_NOT_FOUND`，运行缺失或不属于该定义返回 404 `NOT_FOUND` |
| PATCH | `/schedules/:id` | `schedules.update` | write | `{ workflowKey?, requirement?, frequency?, baseBranch? }`（`baseBranch: null` 恢复默认分支，项目不能改）；改频率且启用中时重算 `nextRunAt` |
| POST | `/schedules/:id/pause` | `schedules.pause` | write | `active → paused`；非法转换 409 `STATE_TRANSITION_INVALID` |
| POST | `/schedules/:id/resume` | `schedules.resume` | write | `paused → active`，从现在起算下一次；关闭该定时任务的 `schedule_failure` 条目 |
| POST | `/schedules/:id/run` | `schedules.run` | write | 立即运行一次（`trigger = manual`，不改计划时刻）→ `ScheduleDetailDTO`；上一次的任务未结束 409 `SCHEDULE_BUSY`；开不了任务时直接返回错误（不自动暂停） |
| DELETE | `/schedules/:id` | `schedules.delete` | critical | 204；运行记录随之删除，开出的任务保留 |

## 13f. 页面预览（v1.3，29 §4）

不进命令面板。`get` / `start` / `stop` 已接入助手，启动和停止按 write 确认（支持「总是允许」）；主工作区的 `trial` 不暴露给助手。

| 方法 | 路径 | 操作 | 风险 | 说明 |
| --- | --- | --- | --- | --- |
| GET | `/tasks/:taskId/preview` | `previews.get` | read | `Preview`：`{ taskId, state, url, logTail }`；没有启动过的为 `stopped` |
| POST | `/tasks/:taskId/preview/start` | `previews.start` | write | 启动（或等待正在进行的启动）到就绪 → `Preview`。任务没有就绪的 worktree 409 `STATE_TRANSITION_INVALID`；项目没有预览设置 409 `PREVIEW_NOT_CONFIGURED`；没能就绪 502 `PREVIEW_START_FAILED`（`details.logTail`）；达到上限且都有标签页在用 409 `PREVIEW_LIMIT_REACHED`（`details: { maxRunning, taskIds }`，占用中的任务） |
| POST | `/tasks/:taskId/preview/stop` | `previews.stop` | write | → `Preview`（`stopped`） |
| POST | `/projects/:projectId/preview/trial` | `previews.trial` | write | 在主工作区启动一次（不运行安装命令），就绪后立即停止 → `{ url, logTail }`；没能就绪 502 `PREVIEW_START_FAILED` |

### 13f′. 网站登录（v1.3，29 §8.6）

不进命令面板与助手（网站登录是用户自己的事）。

| 方法 | 路径 | 操作 | 风险 | 说明 |
| --- | --- | --- | --- | --- |
| POST | `/browser/login-tabs` | `browser.openLoginTab` | write | `{ url }`（http(s)）→ 201 `{ tabId }`：在网站分区（`persist:aw-sites`）打开一个用户标签页，由界面经 `aw.browser.place` 放到窗口上；规则不允许的地址交给系统浏览器 |
| DELETE | `/browser/tabs/:tabId` | `browser.closeUserTab` | write | 204：关闭登录标签页或预览标签页（预览标签页同时注销对预览的使用） |
| GET | `/browser/site-logins` | `browser.listSiteLogins` | read | `{ hosts }`：网站分区里有 Cookie 的主机（用分区里一个临时离屏标签页的 `Network.getAllCookies`） |
| DELETE | `/browser/site-logins/:host` | `browser.clearSiteLogin` | write | 删除该主机的 Cookie 与页面存储（`Storage.clearDataForOrigin`）→ `{ hosts }` |
| POST | `/tasks/:taskId/preview/tabs` | `browser.openUserTab` | write | 启动任务的预览（需要时；达到上限 409 `PREVIEW_LIMIT_REACHED`，不排队）→ 201 `UserTabState`：用户自己的标签页（分区 `persist:aw-preview-<projectId>`，被测应用的登录保留），登记对预览的使用（不因空闲停止），打开项目的第一个关键页面，由界面经 `aw.browser.place` 放到窗口上；任务完成或取消时关闭（v1.3 B2，29 §8.1）。每个任务一个：再次打开返回同一个标签页，预览重启换了地址后回到第一个关键页面；同时的打开共用一次。从预览就绪起 30 秒内没打开好为 `BROWSER_READ_FAILED`（`reason: timeout`），新标签页随之关闭 |
| POST | `/browser/tabs/:tabId/navigate` | `browser.navigateUserTab` | read | `{ path }`（以 `/` 开头、不以 `//` 开头）在用户的预览标签页打开运行中的任务预览的这个路径；会离开预览来源的路径（如反斜线）400 `VALIDATION_FAILED`，预览没在运行 `BROWSER_NOT_OPEN`，页面没打开 `BROWSER_READ_FAILED`，30 秒没完成 `BROWSER_READ_FAILED`（`reason: timeout`，标签页保留）；不是预览标签页 404 `NOT_FOUND` |
| GET | `/browser/tabs/:tabId/logs` | `browser.userTabLogs` | read | `{ errors: [{ message, source }], requests: [{ method, url, status, error }] }`：用户预览标签页当前页面的控制台错误（含未捕获异常）与失败请求，底栏抽屉的明细（v1.3 B2） |
| POST | `/browser/tabs/:tabId/viewport` | `browser.setUserViewport` | read | `{ preset }`：桌面铺满放置区域，平板 / 手机在区域里模拟该尺寸（`Emulation.setDeviceMetricsOverride`）|
| GET | `/attempts/:attemptId/browser-frames` | `browser.listFrames` | read | `{ items: BrowserFrame[] }`：一次尝试的动作画面，按 `seq` 排列（读尝试目录里的 `frames.jsonl`，尝试结束、应用重启后照样可读；没有画面为空列表；v1.3 B2，29 §8.2） |
| GET | `/attempts/:attemptId/browser-test-actions` | `browser.listTestActions` | read | AI 浏览器测试的操作结果和相关请求，按执行顺序返回 |
| POST | `/tasks/:taskId/browser-test-screenshot` | `browser.captureTest` | read | 指定 `attemptId`，保存正在运行且无需身份验证的测试页截图，返回文件名 |

### 13f″. 助手网页文字读取（29 §9）

| 方法 | 路径 | 操作 | 风险 | 说明 |
| --- | --- | --- | --- | --- |
| POST | `/browser/read-url` | `browser.readUrl` | read | `{ url }`（http(s)）→ `{ url, title, tab: 'site', page, settled, logs }`；`page` 为有长度限制的文字结构，`logs` 为控制台错误/提醒、异常与失败请求（12 §6.17） |

`expose.assistant = true`。使用 `persist:aw-sites` 的已有登录，按网站规则限制地址与重定向；即使某条规则是可操作，读取时也强制只读，拦截非 GET/HEAD/OPTIONS 请求与 WebSocket。无法归属标签页的 Worker 不继承权限，拒绝并记录日志。整体读取最长 `BROWSER_READ_TIMEOUT_MS`（30000），超时返回 502 `BROWSER_READ_FAILED`（`details.reason = timeout`）。临时标签页在成功、登录要求、导航失败或超时后均关闭，不改变用户的标签页与执行任务的浏览器会话。

错误：非法地址或 URL 中携带用户名/密码为 400 `VALIDATION_FAILED`；规则不允许的初始地址 403 `BROWSER_SITE_NOT_ALLOWED`；登录页 409 `BROWSER_LOGIN_REQUIRED`；导航失败（含被拒绝的重定向）502 `BROWSER_READ_FAILED`。没有图片/PDF、点击或输入能力。

### 13f‴. 用户预览页签（29 §8.1、§9）

用户预览页签的操作见 §13f′ 表中的 `browser.openUserTab` / `navigateUserTab` / `setUserViewport` / `userTabLogs`（只供界面使用，`expose.assistant = false`；B2 实现，项目的 `persist:aw-preview-<projectId>` 分区，与 AI 尝试页签分开，每个任务一个）。助手部分如下。

关闭仍使用 `DELETE /browser/tabs/:tabId`，同时删除它的会话关联。任务完成或取消也关闭页签。助手专用的 `browser_read` 没有 HTTP 操作和 tab 参数，只读取调用会话由界面关联的用户页，输出 `{ taskId, url, title, tab: 'preview', viewport, page, settled, logs }`。未关联或已失效返回 `BROWSER_NOT_OPEN`。离开任务预览页签立即解绑，助手/命令面板浮层仅隐藏原生视图，不解绑；首次发送消息先完成绑定更新，防止新对话误读旧页。

用户预览读取和导航也有 30 秒整体截止，超时为 `BROWSER_READ_FAILED`（`details.reason = timeout`）。读取或已有页的导航超时只结束本次等待、丢弃迟到结果，保留用户页及关联；用户解决页面对话框后可再读。首次打开在预览服务就绪后开始此截止，初始化/导航失败会关闭新页。应用退出中止所有用户浏览器等待，清理正在创建的页签，不等挂起的 CDP 回应；预览服务本身仍使用原有启动时限。

## 13e. PPT（v1.2）

见 [23-ppt.md §8](23-ppt.md#8-api操作清单)。全部 `expose.assistant = true`、不进命令面板（D96）；改动内容的 write 操作在有 AI 工作进行中时 409 `DECK_BUSY`；发起 AI 工作时 opencode 未就绪 503。`model` 同知识问答（`provider/model`、`null` 或省略）。

| 方法 | 路径 | 操作 | 风险 | 说明 |
| --- | --- | --- | --- | --- |
| GET | `/decks?projectId&query&limit&cursor` | `decks.list` | read | `{ items: DeckSummaryDTO[], nextCursor }`，按 `updated_at` 倒序；`query` 匹配标题 |
| GET | `/decks/:id` | `decks.get` | read | `DeckDTO`（要求、资料、理解、全部页、AI 工作记录、显示状态）；404 `DECK_NOT_FOUND` |
| POST | `/decks` | `decks.create` | write | `{ brief, projectId?, workspaceId?, main?, materials, slideCount?, theme?, templateId?, model? }` → 201 `DeckDTO` 并开始写大纲；省略 `templateId` 时若设置了 `ppt.defaultTemplateId` 则自动套用，传 `null` 显式使用内置风格；`materials` 的 `{ kind: web, url }` 由后端按网站规则只读打开并存正文快照（同 `browser.readUrl`）：不允许的地址 `BROWSER_SITE_NOT_ALLOWED`、要登录 `BROWSER_LOGIN_REQUIRED`、打不开、超时或页面本身返回 HTTP 错误（`details.status`；页面里的图片、脚本失败不算）`BROWSER_READ_FAILED`；`{ kind: design, refId }` 冻结有已完成章节的设计，`{ kind: git_review, refId }` 冻结已成功的审查或对比报告。两者正文各按资料字符上限截断，后续修改来源不影响快照；资料来自多个项目、任务没有结果、对话没有回答、资料超过 `DECK_MATERIALS_MAX_CHARS` 为 400；`produces: deck` |
| PATCH | `/decks/:id` | `decks.update` | write | `{ title?, theme?, templateId? }`，不调用 AI |
| POST | `/decks/:id/outline/revise` | `decks.reviseOutline` | write | `{ instruction?, model? }`：按意见重写大纲；不带意见为重新写（大纲失败后重试）；已确认大纲 409 `STATE_TRANSITION_INVALID` |
| PUT | `/decks/:id/outline` | `decks.updateOutline` | write | `{ slides: [{ id?, layout, title, points }] }`：整体替换；已确认 409 |
| POST | `/decks/:id/generate` | `decks.generate` | write | `{ model? }`：第一次调用时确认大纲，制作全部未制作的页（也用于继续制作）；没有未制作的页 409 |
| POST | `/decks/:id/revise` | `decks.reviseSlides` | write | `{ slideIds, instruction, model? }`：页面必须都已制作 |
| PATCH | `/decks/:id/slides/:slideId` | `decks.updateSlide` | write | `{ content: { layout, ...改过的字段 }, notes? }`。省略的字段保留当前值。列表整项提交，表格同时提交 `columns` 和 `rows`。用 `null` 删除副标题、图注或署名，用空串清除讲稿。页面未制作或版式已变时返回 409。空修改、版式外的字段或合入后不符合 `slideContentSchema` 时返回 400 |
| POST | `/decks/:id/slides/:slideId/restore` | `decks.restoreSlide` | write | 恢复 AI 最近一次修改之前的内容；没有上一版 409 |
| POST | `/decks/:id/slides` | `decks.insertSlide` | write | `{ afterSlideId?, layout, title, points, model? }`：加一页并只让 AI 做这一页（制作阶段） |
| POST | `/decks/:id/slides/:slideId/move` | `decks.moveSlide` | write | `{ toSeq }` |
| DELETE | `/decks/:id/slides/:slideId` | `decks.deleteSlide` | write | 最后一页不能删（409） |
| POST | `/decks/:id/stop` | `decks.stop` | write | 中止进行中的 AI 工作；已结束 409 |
| DELETE | `/decks/:id` | `decks.delete` | critical | 204；AI 工作中 409 `DECK_BUSY` |
| GET | `/deck-templates` | `deckTemplates.list` | read | `{ items: DeckTemplateDTO[] }`，列出所有已导入的可复用 PPT 模板 |
| GET | `/deck-templates/:id` | `deckTemplates.get` | read | `DeckTemplateDTO`；404 `DECK_TEMPLATE_NOT_FOUND` |
| POST | `/deck-templates` | `deckTemplates.create` | write | `{ name, draftId, assignments, palette?, roleOverrides?, setAsDefault? }` → 201 `DeckTemplateDTO` |
| PATCH | `/deck-templates/:id` | `deckTemplates.update` | write | `{ name?, palette?, roles?, setAsDefault? }` → `DeckTemplateDTO` |
| DELETE | `/deck-templates/:id` | `deckTemplates.delete` | critical | 204；清除已关联 PPT 的 `template_id` 与默认模板设置，并清理本地素材文件 |

二进制模板解析与素材路由（非操作清单，走 `application/octet-stream` 与 Bearer 认证）：
- `POST /deck-templates/parse`（请求头 `x-deck-template-name`）：自动解析 `.pptx` / `.potx` 的主题配色、四类页面角色（首页/章节/正文/尾页）、装饰图形与安全区，返回 `201 DeckTemplateParseResultDTO`。
- `GET /deck-templates/drafts/:draftId/candidates/:candidateId/preview`：获取导入预览草稿中某个候选页的视觉素材。
- `GET /deck-templates/:id/assets/:role`：获取已保存模板指定角色（`cover` / `section` / `content` / `ending`）的视觉素材。

资料支持 `{ kind: "artifact", taskId, artifactVersionId }`，创建时读取该版正文或表格数据。PPT 详情的资料项返回来源任务 `refId` 和 `artifactVersionId`。

导出不是 HTTP 操作：PowerPoint 在渲染进程生成，PDF 由 Electron main 打印 `/ppt/:id/print`（§13）。

## 13. preload 能力（非 HTTP）

```ts
interface AwBridge {
  apiToken: string;
  selectDirectory(defaultPath?: string): Promise<string | null>; // 可预填上次位置或建议的导出目录
  openExternal(url: string): Promise<void>;       // 仅 http(s)
  revealInFinder(path: string): Promise<void>;
  appVersion: string;
  exportPdf(deckId: string, fileName: string): Promise<PdfExport>;       // 隐藏窗口打印 /ppt/:id/print，保存到用户选择的位置（23 §6.1）
  saveFile(fileName: string, bytes: Uint8Array): Promise<string | null>; // 渲染进程生成的文件（.pptx，23 §6.2）；取消为 null
  printSettled(result: PrintSettled): void;                              // 打印视图告诉隐藏窗口：可以打印，或为什么不能显示
  setLaunchPreferences(preferences: LaunchPreferences): void;           // 应用的主题与是否播放打开动画，main 写入 launch.json 供下次启动（28 §5.3）
  browser: {                                                             // 用户自己的浏览器标签页（v1.3，29 §8.1）；标签页由后端打开，非用户标签页不响应
    onShortcut(listener: (key: 'j' | 'k') => void): () => void;          // 用户页聚焦时转发 ⌘/Ctrl+J/K；卸载时取消监听
    place(tabId: string, rect: BrowserRect | null): void;                // 贴到窗口的这块区域（CSS 像素），null 为取下；main 按 browserRectSchema 解析
    back(tabId: string): void;
    forward(tabId: string): void;
    reload(tabId: string): void;
    openDevTools(tabId: string): void;
  };
}
type PrintSettled = { ok: true } | { ok: false; error: ErrorInfo };
type PdfExport = { ok: true; path: string | null } | { ok: false; error: ErrorInfo };   // path 为 null：用户取消了保存
```

加解密不暴露给 renderer：后端经 utilityProcess 与 main 之间的 `MessagePort` 请求 main 的 safeStorage。浏览器标签页同样：后端经同一通道发 `browser.request`（`shared/contracts/browser-port.ts`：`open` / `setCertificates` / `setPolicy` / `close` / `cdp`），main 回 `browser.response`，并主动发 `browser.cdpEvent` / `browser.blocked` / `browser.unownedBlocked`（无法归属标签页的 Worker 拦截，后端记日志）/ `browser.certificateRefused { host }`（网站 `host:port` 向 AI 的标签页要客户端证书，main 没有回答并停止加载，后端据此返回 `BROWSER_LOGIN_REQUIRED`，D172）/ `browser.gone`（29 §5.1）。`open` 带 `integratedAuthServers`（只有网站分区非空，D171）与 `network`（设置里的代理 `{ rules, bypassRules }` 或 `null`、额外信任的 CA，每个分区都带，D176）。在设置中保存 `network.extraCaCerts` 后，后端发送 `setCertificates { certificates }`，main 更新已有分区的额外 CA，用户可在原标签页刷新。网站向**用户的**标签页要 HTTP 认证或客户端证书时不经后端：main 经 IPC 直接请 renderer 询问用户（D170、D172，29 §5.4）。

## 14. 附件与需求清单

附件入口见 [30](30-attachments.md) 和 [63](63/README.md)。

### 14.1 附件

| 操作 | 方法与路径 | 风险／曝光 | 输入 → 结果 |
| --- | --- | --- | --- |
| attachments.addLocalFile | POST `/attachments/local-file` | write，仅 UI | `{ path }` 由桌面选择取得普通文件绝对路径，返回 201 `AttachmentDTO`。路径无效或不可读为 `ATTACHMENT_SOURCE_INVALID`。 |
| （非清单）上传 | POST `/attachments` | 仅 UI | `Content-Type: application/octet-stream` 的二进制请求体（后端按原始字节判断格式并校验，30 §3.1、39 §4）；`X-Attachment-Name` 为 URL 编码的文件名 → 201 `AttachmentDTO`（含 `format` 与 Word / Excel 的 `meta`，OF-01）；Word / Excel 在请求内解析完成；校验或解析失败返回错误、不留记录 |
| （非清单）附件预览 | GET `/attachments/:id/content` | 仅 UI | 只服务快照。本地引用返回 `ATTACHMENT_INVALID_TYPE`。文本原件或 Word / Excel 的 `text.md`（`text/plain; charset=utf-8`）；PNG / JPEG 返回原始字节（`image/png` / `image/jpeg`）。都设置 `nosniff` |
| attachments.snapshotProjectFile | POST `/attachments/project-file` | write；仅 UI | `{ projectId, taskId?, path, lines? }` → `AttachmentDTO`；Word / Excel 文件与上传同样解析；Word / Excel、PNG / JPEG 均按整份文件附加，带 `lines` 为 `VALIDATION_FAILED`（OF-06，39 §7.3） |
| attachments.get | GET `/attachments/:id` | read；UI | `AttachmentDTO`，仅本地引用详情附 `localPath`。通用摘要不含绝对路径。 |
| attachments.previewText | GET `/attachments/:id/text?cursor=0` | read，仅 UI | `AttachmentTextPage`。与 [read_attachment](12-mcp-tools.md) 文本模式共用读页，游标原样续传。无法定位原件返回 `ATTACHMENT_SOURCE_INVALID`，二进制或本页编码无效为 `ATTACHMENT_INVALID_TYPE`。 |
| attachments.previewSheet（OF-03） | GET `/attachments/:id/sheet?sheet=` | read；仅 UI | Excel 附件一个工作表的预览 `SheetPreviewDTO`：`name`、`range`、`hidden`、`left` 与 `columns`（列字母从哪列起、共几列）、`merges`、前 `OFFICE_PREVIEW_ROWS` 行（`{ r, hidden, cells: [{ c, v }] }`）、`totalRows`；工作表不存在或附件不是 Excel 为 `VALIDATION_FAILED`（39 §8.1） |
| attachments.setExcelVisibility（OF-08） | POST `/attachments/:id/excel-visibility` | write，仅 UI | 请求体 `{"visibility":"structure"}`，可选 `standard`、`structure` 或 `headers`。返回更新的 `AttachmentDTO`。仅可修改尚无引用的 Excel，已引用或格式不符返回 `VALIDATION_FAILED` |
| assistant.previewFile（OF-04） | GET `/assistant/conversations/:id/files/preview?path=&sheet=` | read；仅 UI | 助手写的 Word / Excel 文件的预览 `OfficeFilePreviewDTO`：Word 为 `{ format, meta, markdown }`，Excel 为 `{ format, meta, sheet: SheetPreviewDTO }`（`sheet` 省略时为第一个工作表）；路径越界、不是文件、不是 Word / Excel 为 `VALIDATION_FAILED`（39 §8.2） |
| （非清单）助手文件 | GET `/assistant/conversations/:id/files/raw?path=` | 仅 UI | 文件字节，`application/octet-stream`，`content-disposition: attachment`；路径同上校验（另存为，39 §8.2） |
| attachments.remove | DELETE `/attachments/:id` | write；仅 UI | 只能删除尚无引用的附件，已发送的返回 `VALIDATION_FAILED` |

Excel 的 `meta.visibility`、`meta.modelStructure` 可选。旧附件使用默认概览。`AssistantConversationDTO` 通过原有助手更新事件可暂带 `excelProgress`，包含阶段、行数、已返回数量、总数和可选 Skill 名。文件卡和产物版本可带本机 `excel` 运行记录。助手文件的预览、下载和列表支持 `@local-excel/` 虚拟路径。文件卡详情见 [39 §18](39-office-files.md#18-excel-批量脚本)。

两条附件非清单路由使用与 JSON API 相同的令牌校验，令牌在请求头里。文本以纯文本返回，图像仅以 PNG / JPEG 返回。

`TaskDetailDTO` 增加 `attachments`（需求的附件，再加每次「再改改」的附件，按顺序；U-03）。`createTask`、`requestChanges`、助手发送消息增加可选 `attachmentIds`（最多 `ATTACHMENTS_PER_INPUT_MAX`，U-02 已实现），后端在业务写入时绑定：任务与需求同一事务，「再改改」挂在追加的修改节点上，助手消息挂在对话上（同一附件在后续消息再次发送不重复引用）；有不存在的 ID 时返回 `ATTACHMENT_NOT_FOUND`，任务不创建。助手调用 `tasks.create` 时可以带 `attachmentIds`，但只能是当前对话里用户发过的附件：助手层在执行或请求确认前检查（`OperationToolDeps.scoped`），别的 ID 直接返回 `ATTACHMENT_NOT_FOUND`、不出确认卡；确认卡把它们显示为文件名（`InputRef.Attachment`）。`requestChanges` 的 `attachmentIds` 仍列在 `assistantOmit` 里，助手不能代为附加。

### 14.2 需求清单

| 操作 | 方法与路径 | 风险／曝光 | 输入 → 结果 |
| --- | --- | --- | --- |
| requirements.get（Q-01 已实现） | GET `/tasks/:id/requirements` | read；UI / 助手 | `{ revision, items, history, commitSha }`：当前版本、逐项 `status` 与决定它的最新结论 `latest`（含可空的 `nodeId`）、旧版本摘要（新的在前）及任务工作区当前提交；没有清单时都为空。状态按任务工作区当前提交计算，工作区已删除时只比较版本 |
| requirements.history（UX-01） | GET `/tasks/:id/requirements/history/:revisionId` | read；UI / 助手 | 按需读取任务的指定清单版本，返回当时的验收条件和该版本记录的结论及输出。版本不存在或属于其他任务时返回 404 |
| requirements.replace（Q-01 已实现） | PUT `/tasks/:id/requirements` | write；UI / 助手确认 | `{ items }` → 新版本，返回同 `get`；带 `id` 的项保留（必须是当前版本的项，否则 `VALIDATION_FAILED`），不带的是新项；只在 `draft`、`plan_review`、`review`，否则 `REQUIREMENTS_NOT_EDITABLE`。助手申请确认前检查可编辑状态，实际保存时再次检查。确认卡列出每项与命令，突出删除和改为可选的项（Q-03） |
| requirements.decide（Q-03 已实现） | POST `/tasks/:id/requirements/:itemId/decisions` | write；仅 UI（不向助手和命令面板曝光） | `{ conclusion: pass / fail / waive, note }`；waive 必须有 note（否则 `VALIDATION_FAILED`）；只在 `review`，否则 `REQUIREMENTS_NOT_EDITABLE`；结论记为 user，绑定当前提交；返回同 `get` |
| tasks.reverifyRequirements（Q-03、UX-01） | POST `/tasks/:id/requirements/reverify` | write；UI / 助手确认 | `{ revisionId?, expectedCommitSha?, items? }`。提交 `items` 时同时带编辑所依据的版本和提交；校验后保存新清单并启动核验。待合并时追加核验步骤，核验步骤导致失败且已有执行结果时恢复该步骤。旧请求可按当前清单重新核验。返回任务详情 |

- `createTask` 增加可选 `requirements: items`（每项 `title`、`expected`，`required` 默认 true，`verification` 默认 AI 核验），与任务同一事务创建第一个版本（Q-01 已实现）。
- 交付（本地合并、创建／更新 PR、报告完成）增加可选 `acknowledgedRequirementsRevisionId`：界面对话框或助手确认卡列出未满足项时所依据的清单版本。有未满足的必需项时，缺少它或与当前版本不同都返回 `REQUIREMENTS_UNACKNOWLEDGED`，用户需要看着新版本重新确认；交付记录保存清单摘要。（Q-03 已实现：`tasks.deliver` 先算清单，批量交付也经过它；助手的 `tasks_deliver` 不带这个字段（`assistantOmit`），有未满足项时只能由用户在任务页交付；摘要记在交付的时间线事件里，见 10 §6.2）
- SSE：`requirements.updated { taskId }`，界面重新获取。

## 用户 Skill

| 操作 | HTTP | 输入和结果 |
| --- | --- | --- |
| `skills.list` | GET `/skills` | 返回 `{items}`，每项有 `id`、`name`、`description`、`source`、`version` 和 `assistantEnabled` |
| `skills.catalog` | GET `/skills/catalog` | 返回 `{builtin, scopes}`，含内置 Skill 正文及系统可用对象、自定义 Skill 的使用范围 |
| `skills.setScope` | PUT `/skills/:id/scope` | 一次保存 `{assistantEnabled, assistantAuto?, bindings}`。新授权为 `{projectId, roleIds}`，项目 ID 为 null 代表所有项目，角色 ID 数组非空。原 `{projectId, workflowKey, roleIds}` 仅在指定流程生效，原角色为 null 时涵盖该流程所有角色。返回保存的范围 |
| `skills.create` | POST `/skills` | 输入完整 `{source}`，返回新 Skill |
| `skills.update` | PUT `/skills/:id` | 输入完整 `{source}`，返回保存后的 Skill |
| `skills.delete` | DELETE `/skills/:id` | 删除 Skill 并解除绑定，返回 204 |
| `skills.listProjectBindings` | GET `/projects/:projectId/skill-bindings` | 兼容原流程绑定，返回 `{items}`，每项有 `projectId`、`workflowKey`、`skillIds`。完整授权见 `skills.catalog` |
| `skills.setProjectBinding` | PUT `/projects/:projectId/skill-bindings/:workflowKey` | 仅替换原流程绑定，用有序 `{skillIds}` 设置，传空数组解除。跨流程的角色授权独立保留 |

每个 Skill 的每个项目范围只允许一组角色。所有项目、指定项目和原流程授权取并集，同一 Skill 只列一次。新建任务按角色提供按需候选，任务详情的列表不代表实际调用记录。项目来源不匹配时返回 `SKILL_ASSISTANT_DISABLED`，角色不存在或为审批员时返回 `ROLE_NOT_FOUND`。助手发送消息可传允许选用的 `skillIds` 与可选 `hostSkillNames: string[]`，合计最多 5 个，同轮同名限一个来源。撤销预览在原消息用了宿主 Skill 时返回 `hostSkillNames`，重发按当前定义取正文。任务详情的可选 `skills` 返回创建时绑定的 Skill ID、名称和版本。角色范围保存在任务快照里。助手的任务页面上下文可携带 `params.artifactVersionId`，仅在该版本属于当前任务时描述它。

## 功能测试运行与报告

| 操作 | HTTP | 结果 |
| --- | --- | --- |
| `functionalTests.read` | `GET /tasks/:taskId/functional-test` | 用例版本、环境、执行、证据事件及已发布报告。复测快照的可选字段 `inheritedChecks` 保存原用例依赖的检查键、路径和预期状态码；本轮实测结果在 `runs[].environment.checks`。新运行可在 `environment` 返回任务级 `launch`（普通 Java 主类入口保存 `mainClass`、已确认的 JDK 主版本和 provided 依赖选择，供恢复和复测使用）、本次启动的 `command`、就绪探测地址 `readyUrl` 和实测 HTTP 状态 `readyStatus`。可按 `runId`、`caseId`、零起始的 `step` 和事件游标 `after` 筛选。 |
| `functionalTests.report` | `GET /tasks/:taskId/functional-test/report` | 返回指定 `runId`、`version` 的报告，省略时读取最近发布版本。Markdown 导出使用相同的正文。 |
| `functionalTests.approveRevision` | `POST /tasks/:taskId/functional-test/revisions/:proposal/approve` | 将指定事件序号中的完整差异提交为新用例版本。若原版本已被替代或该轮报告已发布，拒绝提交。 |
| `functionalTest.repair` | `POST /tasks/:taskId/functional-test/repair` | 按失败执行 ID 创建或返回关联的修复任务，保留原始证据。 |
| `functionalTest.rerun` | `POST /tasks/:taskId/functional-test/rerun` | 输入执行 ID 和 Git 引用，在解析出的提交上复测原用例版本，返回关联任务。 |

`functional_test.updated` 在记录提交后推送 `{taskId, after}`。工作台可从最后收到的证据序号增量读取，重连时能取回事件和原始用例版本。浏览器接管复用现有的测试接管操作。

### 项目模块与运行配置

项目详情首次打开时扫描默认分支。Git 提交是源码、模块、构建文件及共享配置的基线，未共享的 IDEA 配置来自登记的本机项目，按基线中的主类核对。重新发现可以读取尚未提交的本机配置。模块无 HTTP 入口时仍可提供构建工具检查。

| 操作 | 接口 | 用途 |
|---|---|---|
| `projects.modules` | GET `/projects/:id/modules` | 返回基线、模块、候选启动方式、发现依据、可选检查、IDEA Compound 组合和近期运行。基线变化后刷新目录。 |
| `projects.rediscoverModules` | POST `/projects/:id/modules/discover` | 重新读取本地与共享配置。 |
| `projects.defaultModuleConfiguration` | PUT `/projects/:id/modules/default` | 保存该模块最近成功试启动的配置及指纹。依据变更后需重新验证。 |
| `projects.startModuleRun` | POST `/projects/:id/modules/run` | 在隔离工作树内运行。提交默认分支基线与模块 ID，再用配置 ID 和指纹试启动或提交已发现的检查 ID。试启动组合时提交 `compoundId`、`fingerprint` 和可选的 `targetServiceId`。 |
| `projects.stopModuleRun` | POST `/projects/:id/modules/stop` | 按运行 ID 停止并回收资源。 |

本地功能测试可在 `functionalTest.moduleSelection` 中传入 `moduleId`、`configurationId` 和 `fingerprint`。仅提供模块时复用已保存且仍有效的默认配置。创建任务时由服务端解析并冻结启动配置与 Git 提交，准备阶段从该提交建立工作树并核对入口。记录中的成功就绪状态与当前配置指纹共同决定是否已验证。

本地功能测试也可通过 `functionalTest.compoundSelection` 选择组合，使用相同的 `compoundId`、`fingerprint` 和可选的 `targetServiceId`。服务器将选择、基线和服务计划一起冻结。组合目录记录 IDEA 声明顺序、成员来源以及无法解析或不支持的成员。组合成功解析后，每个服务分配独立本机端口。HTTP 默认目的地取组合显式声明的目标，或声明顺序中的第一个服务。用户可以选择其他成员作为 HTTP 目标。

IDEA Compound 的成员列表声明有哪些服务。需要指定服务依赖与运行时 URL 时，可在默认分支提交 `.aw/compound-services.json`，以 IDEA 中显示的组合名和成员名引用相应配置：

```json
{
  "compounds": [
    {
      "name": "仓储联调",
      "target": "仓储 API",
      "services": [
        {
          "name": "仓储 API",
          "dependsOn": ["库存服务"],
          "inject": { "INVENTORY_URL": "库存服务" }
        }
      ]
    }
  ]
}
```

没有声明依赖的成员独立启动。在上例中，库存服务通过就绪探测后，运行器将其本机 URL 注入仓储 API 的 `INVENTORY_URL`。可注入的环境变量名以 `_URL`、`_URI` 或 `_ORIGIN` 结尾，来源须是该服务声明的依赖。如果成员的 IDEA 配置声明了环境变量，映射必须覆盖同一组键，运行器仅使用新分配的本机 URL。发现到循环依赖、未识别成员或无效声明时，目录中的 `review` 解释原因。

## 数据库调查活动

`GET /database-investigations/:kind/:id` 读取任务（`task`）或助手会话（`assistant`）的调查活动。服务端从所属对象取项目。返回的 `items` 包含问题、状态、已取得的证据、回答及历轮结果，按最近更新时间降序排列。展开助手对应的操作可查看调查详情。

## 启动环境变量

| 方法与路径 | 用途 |
| --- | --- |
| `GET /settings/startup-environment` | 返回有序的 `items` 和版本标识 `revision`。普通变量带名称和值，密钥只返回名称和 `secret: true`。 |
| `PUT /settings/startup-environment` | 保存整份列表。设置页提交 `expectedRevision`，版本已变化时返回冲突并保留草稿。以同名密钥且省略 `value` 表示保留原密钥。传空字符串表示显式设置为空，传空列表清除配置。 |

这两个操作供设置页使用。启动配置和密钥值独立于通用设置及助手工具。

Git 的仓库、工作树、索引、对象目录和仓库内临时配置覆盖由应用按操作设置。名称以共享契约 `isGitCheckoutEnvironmentName` 为准。新保存的启动配置不可使用这些名称。旧配置仍可读取或删除，启动和解锁时不把这些值注入工具进程。保留用户全局配置、代理、身份和 SSH 设置。

## OpenCode 模型请求头

模型请求头由 `GET /settings/opencode-headers` 读取、`PUT /settings/opencode-headers` 替换。密钥省略和版本冲突规则同上。头名按 HTTP token 校验且大小写不敏感，值接受可打印 ASCII 字符和制表符，拒绝换行。Host、Content-Length 等传输字段由客户端管理。下次启动或重连时生效。复用模式只给 AW 会话补充请求头，保留宿主插件提供的同名值。

本机服务认证与模型请求头分开。两个 `/system/opencode-connection` 操作均不暴露给助手和命令面板。初始值为 `auto`、端口 `4096`、用户名 `opencode`、`autoLaunch: true`。只读字段 `hasPassword` 表示用户已保存密码，初始为假。仅在允许使用内置预设时返回 `allowDefaultPassword: true`。预设被拒后自动关闭。

写入时省略 `password` 仅在端口和用户名未变时保留原凭据或预设。传非空值（至多 4096 字符）替换，传 `null` 清除。修改目标、替换或清除都会停用预设。密码列入 `credentialFields`。保存成功只表示偏好已经持久化，连接状态取 `/system/runtime` 和 `runtime.updated`。

## 审批与角色模型

创建助手对话、任务或知识问答可带 `permissionMode`。通过 `PATCH /assistant/conversations/:id/permission-mode`、`PATCH /tasks/:id/permission-mode` 或 `PATCH /knowledge/conversations/:id/permission-mode` 提交 `{"permissionMode":"assisted"}`。各端点都返回更新后的对象。知识问答的原生审批范围见 [18](18-knowledge.md#研究员权限范围)。角色更新支持为内置角色单独提交 `model`，传 `null` 恢复跟随默认模型。图像处理员的显式模型须在运行时目录中声明支持图片输入。

### 模型思考强度

环境模型列表的 variants 是 OpenCode 提供的可选档位 ID 数组。角色创建、更新、读取携带 effort；设置使用 ai.defaultEffort。两者都将选择绑定到完整模型 ID。固定角色模型默认使用模型自身设置，跟随全局模型的角色可以继承、单独覆盖或显式采用模型默认。

## 会话上下文详情

`GET /api/v1/attempts/:id/context` 与 `GET /api/v1/assistant/conversations/:id/context` 为只读操作，返回同一 `ContextDetailDTO`。服务端从所属记录定位物理 Session 与目录。无 Session 时返回空历史。按 V1 已完成的原生摘要、父 compaction 标记与保留尾段定位活跃窗口，归档消息的有效 token 为零。

`budget` 是最近一次受管请求发送前的分类估算，最多保留最近 64 个 Session，进程重启清空。账单来自活跃窗口最后完成的普通模型回复。同模型重启后若无上轮投影，补入该回复之后新增的可见输入，直传图片每张按 2,048 token 估算。明确换角色时重新估算可见定义。若仅外部工具在重启期间变化，旧账单无法分离出工具差额，仍采用实测总量。`summary` 来自当前物理会话最新的交接记录。边界消息的 `boundaryParts` 供旧版对话定位分隔条。每条消息带投影状态、估算 token、原始长度与最多 8192 个 UTF-16 码元的预览。快照不可用时，受管目录或已有落库摘要的任务与助手会话从活跃窗口按当前规则重建，返回 `reconstructed: true`，下游明确标注重建口径。重建时按投影后的消息统计正文、工具输出与摘要。无快照时，historyParts.system 和 historyParts.tools 估算基础提示词、当前角色的可见工具及可用的外部定义，historyEstimate 为各分类之和。原生工具暂不可用时仍统计 AW MCP。

受管请求的 `budget` 新增下列可选观测项。旧回执和重建窗口不补造摘要或命中率。

| 字段 | 含义 |
| --- | --- |
| `systemHash`、`toolsHash`、`historyPrefixHash` | 系统提示数组、已知工具定义摘要序列、排除最后一条新增内容的投影历史，各取 SHA-256 的前 12 个十六进制字符 |
| `cacheMissReason` | 见 [08 §2.6](08-enums-and-errors.md#26-系统与其他)。同一插件实例只比较同一归属、上次准许发送的请求 |
| `inputTokens`、`cacheRead`、`cacheWrite` | 本次已完成请求的普通输入、缓存读取与写入 token 数。未取得对应账单时为 `null` |
| `cacheHitRate` | `cacheRead / (inputTokens + cacheRead + cacheWrite)`。缺少账单或分母为零时为 `null` |

详情的 `cache?: CacheSummary` 只汇总当前物理会话与归属的已完成请求。服务进程在内存中合计保留最近 256 份账单，重启清空，删除会话时移除对应样本。没有样本时省略。返回 `requests`、三个 token 数合计、按合计计算的 `cacheHitRate`，以及 `mainReason`。主要变化按出现次数选，次数相同取最近发生的。没有变化时，出现过稳定请求则取 `stable`，否则取 `first_turn`。

`budget.toolSizes` 可选，记录本次发送前的工具定义估算。详情的 `toolSizes` 优先取这份记录，缺少本次预算时才按当前目录与会话权限重建。旧快照只有合计值，读取时不套用今天的工具清单。各项以 UTF-8 字节计量，统计量不含工具参数值、运行时注入的会话标识、URL 或授权凭据。

| 字段 | 含义 |
| --- | --- |
| `toolCount`、`toolBytes` | 可见的应用或执行 MCP 工具数及原始定义数组大小。延迟操作在实际返回说明时计入工具输出 |
| `wrapperBytes` | 估计的工具名前缀、协议包装及参数转换开销 |
| `restrictedToolCount?`、`restrictedToolBytes?` | OpenCode 发给模型、应用在执行时拒绝的工具项数和包装后额外字节。按完整数组相对可用数组的差额计算 |
| `nativeToolBytes?` | 已按模型、角色、物理会话和请求限制筛选的 OpenCode 原生工具定义 |
| `externalToolBytes?` | 开发会话已解析授权的外部 MCP 直连定义大小。与原生工具一样，缺字段表示无法计量，0 表示确认没有可见定义 |

`toolTokens` 包含应用、包装和原生部分，`externalTokens` 单计外部部分。外部定义未知时可按相邻账单估计，没有历史样本时仅计已知项。这些分项是估算，提供方实际输入和缓存仍见 `measuredInput` 与 `cacheRead`。

交接生效后，`measuredInput` 与 `cacheRead` 只接受最新摘要发布后完成的模型账单。尚无新账单时两者返回 `null`。重建该窗口时，如果有交接前的账单，从中扣除此前请求的历史与基础提示估算，限制工具定义估算，避免把目录中未发给该角色的工具都计入占用。

受管 OpenCode 插件通过内部 Bearer 认证的 `GET /internal/context/scope` 读取当前目录和 Session 的归属、可见定义计量、可用回查工具及最新 `compaction`（id、boundaryMessageId、summaryText、createdAt）。插件传当前 `model` 和本请求明确禁用的工具名 `disabled`，只用于估算，无法授予工具权限。`POST /internal/context/compact` 传入 `directory, sessionId, ownerId, model`，校验归属与活动回合，全部批次完成后返回含发布时间的摘要。交接失败时，服务端在当前回合登记脱敏原因，并返回 `OPENCODE_REQUEST_FAILED`，由插件退出原请求。待原会话空闲后再发起 `session.summarize(auto: false)`，避免重入。此时 `scope.native` 为真，只应用已有交接。恢复后首次投影带 `scope.resuming`，保留裁剪与计量，跳过重复的预压缩。`POST /internal/context/budget` 记录实际投影的回执及分类估算并消费这次标记。

`scope.toolDigests` 与已有计量一并传给插件。插件的 `budget` 上报包含本次 `userId` 和三个摘要。发送前只能取得此前匹配的账单，若有则以 `cacheReplyId` 标明来源。服务端等既有 `message.updated` 事件中同一会话、父消息及模型的普通回复完成后，才填写本次用量。按回复 ID 去重，排除失败、摘要和被阻断的请求，不增加模型调用或查询。

## 项目设计

操作路径、请求与风险级别见 [44 §8](44-project-design.md#8-api操作清单与-sse)。以下操作通过 Operation Registry 注册，项目入口可访问，助手可在所属项目内调用。
`design.updated` 的数据为 `{ designId }`，表示设计或其关联内容有变更。一次尝试的状态和会话内容分别通过 `attempt.updated` 和 `attempt.transcript` 推送。

| 操作 | 路径 | 请求与返回 |
| --- | --- | --- |
| designs.source | GET /designs/:id/files/:fileId/source | 仅本机阅读器可用。验证文件归属与扫描哈希，匹配返回 available 和全文；变化返回 changed，解绑或不可读返回 unavailable。此操作不暴露给助手 |
| designs.lookupImpact | POST /designs/:id/lookup-impact | read，助手可直接调用。请求体 `{ paths: string[] }` 接受最多 50 条项目相对路径。按保存的设计索引返回 `designId`、`snapshotSha`、`dirty`、`coverage`、直接与间接 `candidates`、`uncoveredPaths` 和 `truncated`。结果仅表示快照中的静态关联，全程零模型调用 |
| designs.staleness | GET /designs/:id/staleness | read，只读比较设计与当前工作区。可传 `commitSha`（完整提交 SHA）比较指定提交。返回 `state`、变更文件总数 `changedFilesCount`、按目录顺序排列的受影响已勾选章节 `affectedSectionIds` 与最多 20 条相对路径样例 `changedPathsSample`。基线或当前提交可用时附 `baseSha`、`headSha`。设计不存在返回 404 DESIGN_NOT_FOUND |
| designs.list / get | GET /designs · GET /designs/:id | 列表按更新时间游标分页，详情含选中章节进度、已扫描文件、图和尝试。`continuationQuestion` 返回当前等待续作的收件箱提问（`payload: { continueDesign: true, blocking: true }`，标题为设计名称）或 `null`，通过现有收件箱回答接口继续原会话。`handoffPending` 表示正在等候衔接下一章或自动复审，其间 `activeRunId` 为空，仍可停止 |
| designs.search | POST /designs/search | read。请求体为 { projectId, query?, templateKey?, designId?, page? }，返回 { items, nextPage }。排序及字段见 [12](12-mcp-tools.md#项目内搜索与读取)。 |
| designs.readSection | POST /designs/:designId/sections/:sectionId/read | read。请求体为 { projectId, offset? }，按偏移返回标题、生成状态、内容版本和当前页。设计或章节不属于该项目时返回 404 NOT_FOUND。两条 HTTP 操作供应用 API 使用，助手的 MCP 工具范围由其会话确定。 |
| designs.create / update | POST /designs · PATCH /designs/:id | 创建可传 `workspaceId` 或 `main` 指定扫描目录，执行只读扫描并固定模板快照；更新标题、主题、阅读风格或复审选项。创建、更新均可传 `permissionMode`（`ask`、`assisted` 或 `full`），详情返回当前值，默认 `ask`。运行中可单独切档，此设计随后收到的权限请求使用新值，已打开的审批卡继续等待人工决定。助手工具不暴露此字段 |
| designs.listTemplates | GET /designs/templates | 可传 `projectId`，并可用 `workspaceId` 或 `main` 选择代码来源，探测所选根目录并返回技术栈和推荐模板。指定工作区时须同时传项目，响应包含所选 `workspaceId` |
| designs.createTemplate / updateTemplate / deleteTemplate | POST /designs/templates · PATCH 或 DELETE /designs/templates/:key | 复制或新建自定义模板，内置架构探索、交易链路探索及数据模型与 SQL 链路探索模板更新与删除均返回 DESIGN_TEMPLATE_READONLY |
| designs.updateOutline / reviseOutline | PUT /designs/:id/outline · POST /designs/:id/outline/revise | 保存章节勾选、范围、顺序；AI 规划只在确认前进行。POST 可传 generateAfterPlanning: true，全选草稿规划成功后自动逐章生成。省略时只保存新大纲 |
| designs.generate | POST /designs/:id/generate | 首次省略 sectionId 确认大纲。未勾选任何章节返回 400 VALIDATION_FAILED。每个章节使用独立会话，依次释放模型槽再续下一章。确认后只补未生成的选中章，带 sectionId 仅重试其中一章。确认前指定章节、重试未选章或已生成章返回 409 STATE_TRANSITION_INVALID |
| designs.incrementalUpdate | POST /designs/:id/incremental-update | write。显式启动勾选章节的增量更新，返回最新 `DesignDTO`。请求体为 `{ sectionIds: string[], instruction?: string }`，章节 ID 互异且至少一个，补充要求上限 8000 字 |
| designs.reviseSection / restoreSection | POST /designs/:id/sections/:sectionId/revise 或 /restore | 重写前保存最近一版，恢复一次同时还原正文、文件和图 |
| designs.review / stop | POST /designs/:id/review 或 /stop | 所有选中章节生成后可启动独立复审；停止可中止活动尝试或取消待交接，保留已提交内容 |
| designs.export | POST /designs/:id/export | 已完成至少一章且无活动运行时导出。离线 HTML 只打包引用片段。非托管目录须显式确认覆盖；助手发起覆盖时按当前对话的高风险操作规则审批 |
| designs.delete | DELETE /designs/:id | critical，删除关联尝试、会话流及数据库内容，已导出的站点由用户保管 |

增量更新要求大纲已确认。服务端在启动时重扫，按大纲顺序执行仍受影响且已勾选的章节。选区已失效返回 400 VALIDATION_FAILED，运行冲突返回 409 DESIGN_BUSY，大纲未确认返回 409 STATE_TRANSITION_INVALID。每章沿用现有会话流，`runs[].isIncremental` 标识增量分片，可通过 `designs.stop` 停止。停止或失败后，重新读取过期状态并确认仍需更新的章节。

每章提交时同时保存上一版、章节内容及相关文件哈希。覆盖启动时的全部受影响章节且全部成功后，在最后一章的同一事务中保存冻结快照并清理已删除文件。部分提交保留原全局快照，后续进入工作台仍会显示剩余受影响章节；更新期间的新增变动在下一次检测中反映。已生成的 Git 审查报告保留原内容。

`designs.staleness` 的 `stale` 响应还提供 `changedFilesSample`，最多 20 条，按路径排列，每条含 `relPath` 和 `kind`（新增、删除或修改）。章节有独立哈希基线时逐章比对。其余设计在快照及当前 Git 工作区均干净且 HEAD 等于快照提交时直接返回 `fresh`。这条快速路径采用 Git 的干净状态，单独改动被 Git 忽略的文件不会触发扫描。其余可读目录（包括无 Git 的目录）使用设计创建时的排除规则重新扫描，与已保存的文件内容哈希比对。有差异返回 `stale`，文件内容一致返回 `fresh`。项目解绑或目录不可用时返回 `unknown`，`reason` 分别为 `project_unbound`、`directory_unavailable`。传入 `commitSha` 时使用独立临时索引和目录读取指定提交的文件，沿用相同扫描排除规则和章节哈希。保留 Git 的内置换行及编码转换，禁用外部过滤器和钩子。检查不会切换分支、改动项目索引或注册工作树。响应的 `headSha` 表示本次检测的目标提交；不存在或非提交对象返回 404 NOT_FOUND。检测在本机完成，模型调用数为零。

## 助手来源交接

`POST /assistant/source-handoff` 接受 `{source}`，按来源复用或建立助手会话，返回更新后的会话 DTO。`POST /assistant/source-location` 接受相同的稳定定位，读取当前项目及节点原提问。两者仅用于工作区界面。会话 DTO 的 `sources` 按最近交接排序。问答、节点提问、浏览器失败步骤、功能测试执行、Git 审查、设计六类定位见 [47](47-assistant-source-handoff.md)。打开时校验并记住返回位置，重复点击同一待发位置只排一次。发出时按各自定位读取原件。已排队位置失效时，在会话中显示相应的未找到错误，移除该项，其他回执照常投递。

## 性能优化（48 §4.2）

`POST /tasks` 选择 `perf_optimize` 时必须提交 `performanceOptimization: { rounds, paths, cases }`。轮数为正整数，`paths` 为非空 Git 相对路径 glob 列表，`cases` 为可空数组，每项用 `{taskId, executionId}` 指定一次已执行的修订和对应环境，或用 `{taskId, caseId, version}` 指定同项目已保存的修订。后一种沿用来源任务的测试目标和最近一次准备就绪的配置，首次运行按原有项目或模块配置准备。任务详情返回轮数、允许路径和选中的执行，结果附带基线和候选各轮的指标、退出码、归档名及行为结论。

`POST /tasks/:id/reverify-performance` 从范围验收失败或待交付状态重新验证。请求可带 `paths`，平台将其追加到允许列表。范围不符时交付返回失败及 `outside`，候选提交与最近测量不符时也必须重新验证才能交付。

## 个人工作台编辑与整理（58 §8，59 §4.2、§5）

以下操作均以 `/workbench` 为前缀。写入成功返回已存记录和新的 `updatedAt`。提交的版本过期时返回 409 `WORKBENCH_EDIT_CONFLICT`，页面重新读取当前记录供核对。已定稿的正文和模板保持只读。

| 方法及路径 | 操作 |
| --- | --- |
| `GET /day?date=…` | 读取所选日及所在周的唯一目标 `latestDailyReport`、`latestWeeklyReport`，无目标或同周期有多份时为 null。`reportsWithNewEvidence` 按 ID 区分各稿是否有新进展 |
| `GET /activity` | `from`、`to`、可选的逗号分隔 `projectIds` 和 `includeExcluded`。传 `reportKind` 时可指定 `reportId`、`templateId`，总是过滤排除项，另返回 `report` 内的取证起点、范围、模板、原稿、工作志和待办 |
| `PUT /journals/:date` | 提交 `{ content, updatedAt }` 替换正文（首次为 0），或单独提交 `{ activity: { key, excluded } }` 改一条活动 |
| `POST /journals/:date/append` | 将 `{ content, heading? }` 追加到最新正文。每次明确追加都保留 |
| `GET /todos?ids=…`、`GET /notes?id=…` | 可按逗号分隔的待办 ID 或单条笔记 ID 筛选，仍返回列表。用于定位和读取已关联事项 |
| `POST /notes/save` | 无 ID 时创建，允许空标题。页面编辑已有笔记时提交 ID、标题、正文和 `updatedAt`，可一并修改项目、标签、置顶。对已有笔记的 `append: true` 只追加正文 |
| `GET /reports` | 可按 `kind`、`status`、`periodStart`、`periodEnd` 精确筛选，先筛选再按 `limit` 限制条数。整理前按类型和起止日查是否有唯一目标，无需读取 Git 时间线 |
| `PATCH /reports/:id` | 提交 `updatedAt` 和修改字段。标题或正文修改与设置 `manuallyEdited` 在同一事务完成 |
| `POST /reports/draft` | 直接提交标题、正文、类型和周期视作人工草稿，更新时带 `id` 和 `updatedAt`。沿用原依据和省略的建议。主会话通过[本轮取证与确认](12-mcp-tools.md)交给同一写入事务 |
| `POST /reports/generate` | `{ kind, periodStart, periodEnd, projectIds?, templateId?, reportId?, updatedAt? }`。日报一天，周报周一至周日。指定目标时页面提交所见版本，覆盖人工稿前须确认。返回一份实际写入的报告 |
| `POST /reports/:id/arrange` | 仅页面。提交 `{ updatedAt, positions }`，`positions` 为当前日报建议中从 0 开始的位置，至少选择一项。一次事务顺延和新建勾选项，返回含实际待办 ID 的报告。版本冲突返回 409 和 `details.report`，原事项已删返回 404，不写入其他项 |
| `POST /reports/:id/finalize` | 页面先等保存成功，再提交该版 `updatedAt`。助手沿用已有定稿确认 |

整理失败不写数据库，不发草稿成功通知。用户请求通过 HTTP 收到[领域错误](58-personal-workbench.md#43-领域错误码)。定时整理失败发布 `workbench.report.failed`，包含类型、起止日期和 `error`。符合跳过条件时不发失败。成功后 `workbench.updated` 负责刷新，`workbench.report.drafted` 携带 `reportId`、`kind`、`periodStart`、`periodEnd`、`trigger`，清除同一周期的失败提示。

## 日常工作台（50 · 01–06）

下表均为 `/api/v1` 下的应用操作。这些操作不作为助手工具。浏览器导航入口由路由提供。

| 操作 | 方法与路径 | 输入、结果与风险 |
| --- | --- | --- |
| `skills.discover` | GET `/skills/discover` | 可选 projectId。读候选 items 与 issues（路径和原因），不启用。 |
| `skills.listHost` | GET `/skills/host?id=…` | 读。按对话实际目录读取 `app.skills`，无 id 时使用普通对话默认目录。返回 `items`，含 name、description、source（user、project 或 opencode）和 resources。 |
| `skills.previewHost` | POST `/skills/host/preview` | 读。输入 name 与可选对话 id。按名称解析当前有效定义，返回单份 SkillPackage 交给原导入编辑器。客户端不提交宿主路径。 |
| `skills.preview` | POST `/skills/preview` | 读。input 接受 files、zip 与 filename，或 location 与可选 projectId。ZIP 本身和展开后总大小各限 128 MiB，最多 2,048 个文件。返回按入口拆分的 items。 |
| `skills.getVersion` | GET `/skills/:id/versions/:version` | 读指定版本的 source、files、来源、名称和版本列表。删除后仍能从历史消息和任务按原 ID 读取已发布版本。 |
| `skills.create`、`skills.update` | POST `/skills`、PUT `/skills/:id` | 写。入口 source 之外可传 files（相对 path 和 Base64 data）、origin、projectId。合计大小和文件数与预览相同，预览、创建和更新的请求体上限均为 256 MiB。更新可带 baseVersion 阻止覆盖已发布的新版本。范围设置另接受 assistantAuto。 |
| `assistant.update` | PATCH `/assistant/conversations/:id` | 按需改 title、pinned、archived、modelPreference，返回最新对话。偏好为 model 与 variant，传 null 恢复跟随全局。创建对话也可指定偏好。 |
| `assistant.search` | GET `/assistant/search` | 读。q 为普通文本，offset 从 0 开始，每页 30 条。返回 items（id、seq、partId、snippet）与 nextOffset。标题命中的 seq 为空。 |
| `browser.listPersonalBrowser` | GET `/browser/personal` | 读 tabs 与 downloads。桌面标签可带待核对的 `siteCertificate`（`id`、`issuer`、`fingerprint256`、毫秒时间戳 `expiresAt`）和本次运行的 `temporaryTrust` 标记。用户确认只经桌面桥 `aw.browser.personal({ kind: 'trustCertificate', tabId, certificateId })`，主进程核对本次失败的标识。无 HTTP 写接口或助手工具。 |
| `browser.openPersonalTab` | POST `/browser/personal/tabs` | 写。新建空标签，201 返回 tabId。 |
| `browser.navigatePersonalTab` | POST `/browser/personal/tabs/:tabId/navigate` | 写。导航至提供的 url。 |
| `browser.snapshotPersonalTab` | POST `/browser/personal/tabs/:tabId/snapshot` | 读。selection 区分选区和页面正文，返回标题、来源、文本及截断标志。 |
| `browser.listPersonalPages` | GET `/browser/personal/pages` | 读。list 选择 history 或 bookmarks。 |
| `browser.bookmarkPersonalPage` | POST `/browser/personal/bookmarks` | 写。action.kind 为 add 时传 tabId，为 remove 时传 url。 |
| `browser.clearPersonalHistory` | DELETE `/browser/personal/history` | 关键操作。清空浏览记录，保留登录与收藏。 |

对话 DTO 新增置顶、归档、模型偏好和待确认操作的 pendingConfirmationIds。仅真实委派子会话含 `delegationParentId`，分叉或继续会话不设置。搜索或旧链接命中子对话时先打开直属父会话的对应委派详情，从详情查看子对话原文时保留搜索命中位置。父会话删除后保留该 ID，列表中找不到来源时直接查看子会话原文。`delegationActive` 只标记本次委派仍在运行或排队的子会话，委派完成后在该会话继续对话不算在内。`delegationWaiting: true` 表示子会话发出追问并结束了本轮，委派仍在等待答复。这时不占用模型名额，也不增加待审批数量。独立消息或定时提醒处理完毕后，若追问仍未得到答复，继续显示等待。轮次 DTO 含 variant。历史流与待审批内容仍通过原接口读取。

## 项目开发（50 · 07–14）

沿用 API 前缀与本机认证。下表简写 `C = /assistant/conversations/:id`，`D = /assistant/development`。开发、历史、命令和终端操作都不暴露为助手工具或命令面板操作。终端输入 `data` 标记为凭据字段，输出不进入事件总线。

| 方法与路径 | 用途与风险 |
| --- | --- |
| GET D/workspaces、GET D/agents | 按项目查看工作目录、改动、占用、信任及可用角色。独立目录的 terminalOwners 按运行中的终端列出所属会话，changes 是未提交或未跟踪路径，ignored 是需保留的本地路径，outputs 是可随目录移除的依赖与构建产物目录。存在产物时附 outputsRevision。读 |
| POST D/conversations、POST D/agents | 创建开发对话或调整尚未发送的工作区。可选 branch 指定新分支名，独立目录在基准提交上创建，当前目录仅 Build 可从 HEAD 新建并切换，复用工作区不可传。保存个人或项目角色。写 |
| DELETE D/workspaces/:id、DELETE D/agents/:id、PUT D/trust | 释放应用创建的目录、删除自定义角色、改变项目配置授权。释放有产物的目录时将预览的 outputsRevision 作为查询参数带回，仍有占用、改动、未知文件或产物路径变化时返回 409 ASSISTANT_WORKSPACE_BUSY。保留分支、提交和对话。高风险 |
| GET C/workspace/files | 读目录或按 q 搜索。传 workspaceId 限定开发工作区，或传 projectId 限定普通对话当前所选项目。可传 path 逐层列目录，mode=paths 仅列可检索的相对文件路径 |
| GET C/workspace/file | 只读预览 path。workspaceId、projectId、source=conversation 三者选一。前两者与目录接口范围一致，最后一种只读当前对话文件目录。文本返回内容与版本，二进制或超限返回对应类型 |
| GET C/workspace/changes、diff | 在指定 workspaceId 或普通对话当前所选 projectId 下分层查看 Git 状态与差异；changes 对非二进制变更附带 additions / deletions 行数统计（未跟踪文件上限 1 MiB）。读 |
| GET C/todos | 只读查看会话待办 |
| POST C/compact | `assistant.compact` 写操作。会话忙碌时报 `ASSISTANT_BUSY`。AW 或原生压缩完成后广播会话更新并返回 204。两者均失败时保留两段脱敏错误 |
| GET C/compactions | `assistant.listCompactions` 只读，原生压缩成功后清除旧 AW 边界，原生摘要见会话上下文。AW 交接记录按最早到最新返回 `{ items }`，每条包含 `id, boundaryMessageId, summaryText, model, trigger, tokensBefore, tokensAfter, createdAt` |
| GET /assistant/commands | 可选 id 取实际对话范围；未建对话时可选 projectId，仅对已信任项目读取静态本地模板，不向 OpenCode 传入未进入工作区的仓库目录。返回 items、directory、model（若已知）与 failed（host、local、models）。每项标注来源、说明、提示和版本 ID，可带 native、model、modelUnavailable、changesRole。发送消息提交 command 对象，含 id、arguments、可选 confirmedShell 和 mode（native 或 template，省略按模板）。服务端复核有效定义和角色。内嵌脚本沿用权限档位、目录和分支检查 |
| GET、POST C/terminals | 列出当前对话终端或新建一个。后端与 OpenCode 连接失败时等对应 PTY 清理后报告错误，运行中失联也会释放。分别为读与写 |
| PATCH C/terminals/:terminalId | 改名或调整尺寸。写 |
| POST C/terminals/:terminalId/input、DELETE C/terminals/:terminalId | 写入交互输入、结束终端。高风险 |
| GET C/terminals/:terminalId/output | 认证后读取该终端二进制输出流，不缓存。断开显示不关闭进程 |
| GET C/edits、GET C/edits/diff | 父对话、可撤销轮次、撤销区间、恢复与中断信息，或最近有效开发轮次的逐文件差异。读 |
| POST C/edits/fork | 指定消息序号、可选标题和独立基准。可选 `fromHistory: true` 仅复制本地有效消息和历史附件，跳过原生 fork，权限重置为询问。返回新对话。写 |
| POST C/edits/preview | 指定起始轮和方向，返回范围、提示、Diff、冲突与版本。读 |
| POST C/edits/undo、POST C/edits/redo | 提交起始轮与预览版本。重新核对后更新文件和上下文。高风险 |

已有对话发送时，若 `session.get` 明确报告原生会话不存在，返回 409 `ASSISTANT_SESSION_MISSING`，详情含对话 `id` 和可选的历史分支起点 `seq`。原服务关联不变。仅当有起点且用户确认时，客户端才提交 `fromHistory: true`。其他服务错误仍按原错误码处理。

普通会话在收到开发建议后可直接发送肯定答复，服务端按上一轮提议首次绑定开发工作区，响应保留原会话 ID。发送 Build 消息可带本轮确认的 `delivery`。计划实施和提交对话框同时提交 `deliverySource`，包含选择时的 `workspaceId`、`branch` 和 `commit`。后两者为工作区变更查询返回的可空值。服务端在排队前核对，旧客户端省略时仍在接收时记录检出。不在创建分支且缺少显式来源的请求不能自动合并或推送。出队时若来源变化则返回或记录 `ASSISTANT_WORKSPACE_UNAVAILABLE`。其中 `mode` 取 `local`、`commit`、`push`、`merge` 或 `mergePush`，后两种另传目标分支 `target`。本次工作区文件编辑与指定的 Git 交付授权随轮次结束，普通追问、撤销草稿及转任务均不继承。详见 [52](52-assistant-workspace.md)。

开发或交付准备阶段可停止。停止或断线导致准备中止时，原发送请求返回 409 `ASSISTANT_BUSY`，`details.reason = delivery_stopped`。界面保留原输入，提示本次未发送。已经进入 Git 创建步骤的工作区仍保留。

原消息发送支持工作区选区和明确选择的命令，更新对话支持选择开发 Agent。工作区引用携带路径、版本和行范围，发送时解析为历史附件。外部 MCP 列表支持按对话查询，未授权的项目配置不会因查询而执行。具体字段见 [开发](../packages/shared/src/contracts/api/assistant-development.ts)、[文件](../packages/shared/src/contracts/api/assistant-workbench.ts)、[命令](../packages/shared/src/contracts/api/assistant-commands.ts)、[终端](../packages/shared/src/contracts/api/assistant-terminals.ts) 和 [历史](../packages/shared/src/contracts/api/assistant-history.ts)。

复用时，宿主已有的 MCP 标记 `hostControlled: true`，工作区仍可按对话检查和授权，连接、断开与重连由宿主管理。AW 接口拒绝这些改变宿主连接的操作并返回 409 `ASSISTANT_WORKSPACE_TOOL_UNAVAILABLE`。

工作区工具列表与操作回执见 [协作契约](../packages/shared/src/contracts/api/assistant-collaboration.ts)。已有授权与当前配置来源或目标不符时，服务返回 `enabled: false`、`allowed: []` 和 `needsReenable: true`。`hasGrant` 表示本对话持有该服务的授权记录，角色或父级限制可能使它暂时不可用。已不在当前服务清单中的旧授权名称单列在 `unavailableGrants`。两类旧授权都可以停用，Build 可以核对当前服务并重新启用。配置摘要与凭据不进入回执。已被后一次停用或启用取代的启用请求返回 409，不写回旧授权。

## 协作与交付（50 · 15–20）

以下路径相对 API 根。B 表示 `/browser/personal/tabs/:tabId`，C 表示 `/assistant/conversations/:id`。这些界面操作不向模型或命令面板注册。风险供操作注册表使用，用户直接操作沿用相应界面确认流程。

| 路径 | 输入与结果 | 风险 |
| --- | --- | --- |
| GET B/evidence | 读取当前文档、可选的元素、Console 与请求摘要 | 读 |
| POST B/capture | 文档标识与选中的文字、截图、元素、日志及请求片段，返回脱敏预览 | 读 |
| POST B/sources | 按所选请求查当前开发对话目录，返回路径、行及命中文本 | 读 |
| POST B/access | 绑定指定消息会话和文档的 read、control，或按 grantId 执行 take、return、revoke。204 | 写 |
| GET /assistant/task-transfers | 任务与来源定位、标题、状态、来源是否可用 | 读 |
| GET /assistant/task-transfers/target | 项目、流程、可选对话 id 和可选 ref。首次新建可在创建对话前预览项目基准。返回 ref、commit、revision、roles、bound、changes。未指定 ref 时，开发对话读取当前工作区 HEAD，分离时 ref 为完整提交。通用对话与已释放目录使用项目默认分支 | 读 |
| POST /assistant/task-transfers | source 包含 id、可选 seq、requestId、revision、可选 ref、skills、workspaceFiles，task 使用任务创建输入。从回复发起时，默认带上该回复正文与对应用户消息的附件和 Skill 版本，其他轮资料可手动追加。版本过期仍需改选当前版本或移除。从输入草稿发起时仅默认使用草稿资料。未指定回复且无输入草稿时，按整段讨论交接，沿用已加载的附件与 Skill，提交前可删改。201 返回任务详情，同源同请求键复用已有任务。沿用默认基准时仍省略 ref，手选时传所选引用。重新解析的 ref、commit 或角色等与预览版本不符时返回 409 ASSISTANT_TRANSFER_CHANGED，基准详情含当前 ref、commit | 写 |
| GET /assistant/collaborations | `assistant.listCollaborations` 传对话 id 或 query。按会话列出工作，或跨对话查标题及任务、计划、批次编号。可同时传两者。返回 `{ items: CollaborationDTO[], messages?: SessionMessageDTO[] }`。委派项含目标项目名 targetProjectName，文稿项含可空的 projectId。任务 questions 提供 id、title 及可空的 nodeId，指定对话时还带原问题 payload 以复用回答表单。全局列表省略表单与一次性专员。指定 id 且有往来时，messages 按发送顺序列出 id、peerId、peerTitle、projectName（通用对话为空）、outgoing、content、expectReply、createdAt | 读 |
| GET /assistant/collaborations/source | `assistant.collaborationSource` 传 kind、id，返回 `{ source: { conversationId, seq, available } 或 null }`。无来源为 null，来源已删时 available 为 false。支持 task、knowledge_conversation、deck、git_review、design、initiative、batch、schedule | 读 |
| POST /assistant/collaborations/knowledge | `assistant.askFromConversation` 传 `{ source: { id, seq? }, question }`。question 复用知识提问输入，201 返回原问答详情 | 写 |
| POST /assistant/collaborations/decks | `assistant.createDeckFromConversation` 传 `{ source: { id, seq? }, deck }`。deck 复用 PPT 创建输入，201 返回原 PPT 详情 | 写 |
| GET C/delegations | 父 ID 和各委派的子会话、目标、预期、目录、角色、是否隔离（isolated）、workspaceId / workspaceReleased 与当前结果。`direct: true` 表示单独绑定目标项目主目录。`session_spawn` 委派返回 targetProjectId | 读 |
| POST C/delegations | 保留同项目管理操作，不向模型公开。跨项目创建经 `session_spawn`。跨项目写入及未绑定工作区时直接写主目录每次单独确认。定位、审批来源与 Skill 版本引用由服务端生成。管理入口不接受 `skillNames` 或 `skills`。requestId、目标、预期、所选资料与附件、角色、是否隔离（Build 同工作区默认共享，传 isolated: true 可选独立工作树）和允许写入。201 返回委派 | 写（跨项目写为高风险） |
| POST C/delegations/stop | 指定 delegationId 只停止当前会话的一项直属委派。两种停止均只撤回对应委派的请求，不中止子会话正在处理的独立来信或定时提醒。省略时一次确定范围，沿委派树停止所有准备中、排队和运行的后代，穿过已结束的中间节点。准备中的请求保留已中止的记录，复用 requestId 不会再次派发。只释放本次取消新建的隔离目录，清理受阻时保留用户内容并返回 409 ASSISTANT_WORKSPACE_BUSY。成功返回 204，不影响之后发起的新工作 | 写 |
| GET C/delegations/:delegationId/changes | 列出独立子树相对 `baseSha` 的全部改动，包含已提交、未提交及未跟踪文件与逐文件统计。返回来源分支、提交和 `target`（项目、工作区、目录、分支、提交），通过预检后提供 `revision`。`blocked` 可为 busy、scope、unavailable、conflict、present 或空。共享工作区不可合回 | 读 |
| POST C/delegations/:delegationId/apply | 提交预览的 `target: {projectId, workspaceId}` 与 `revision`。跨项目或原目标为项目主目录且无工作区 ID 时，显式传 `workspaceId: null`。仅旧的同项目原工作区调用可同时省略 target 和 revision。锁内复核权限、归属、分支、占用、改动和 `git apply --check`。原目录失效或冲突时拒绝。返回 `{ appliedFiles, released, empty }`。`release: true` 时尝试清理，若发现未合回的资料或新占用则 `released: false` | 写 |
| POST C/delegations/:delegationId/discard | 丢弃并强制移除独立子会话的专属工作树。共享工作区、切换分支、活动终端、运行中的会话或后代均会阻止清理。成功返回 204 | 写 |
| GET C/workspace-tools | 所在目录、共享者、MCP 状态及授权、语言服务。服务的 allowed 是授权快照，blocked? 列出暂停的完整工具名 tool、关联服务 other 和原因 reason（conflict 重名或 list 无法核对清单） | 读 |
| POST C/workspace-tools/mcp | name 与 connect、disconnect、reconnect、inspect、enable、disable 之一，成功返回更新后的列表。检查或启用时清单读取失败、完整工具名冲突返回 409 ASSISTANT_WORKSPACE_TOOL_UNAVAILABLE，details 见 [08](08-enums-and-errors.md)，均保留原会话授权 | 高风险 |
| POST C/workspace-tools/diagnostics | paths 为相对路径，逐文件返回服务、问题与从 1 开始的行列 | 读 |
| POST /skills/generate | requestId、所选材料与补充要求，返回校验过的临时包 | 写 |
| DELETE /skills/generate/:requestId | 中止当前生成。204 | 写 |
| GET /skills/:id/versions/:version/export | 文件名与 ZIP 的 Base64 内容 | 读 |
| GET /assistant/development/activity | 可按 projectId 查询实际目录、分支、变更数、终端数、终端归属和写入者 | 读 |

确认响应与事件中，`executing` 只在当前服务执行该确认且尚无结果时出现。已批准、结果为空、没有执行标志时，按 `producedId` 与操作类型或委派请求 ID 查找本次成果。没有可靠依据时提示结果未知，不自动重试。

新建知识问答、PPT 或设计时，已选项目的代码来源沿用 `workspaceId` 或 `main: true`。直接开发会话可持有主目录的登记 ID，工作区列表的顶层记录主目录，`items` 只列隔离目录。查看变更和终端时按工作区 ID 及实际持有会话定位，同一目录允许多个会话分别占用。

从讨论新建知识问答、PPT 时，对象、材料、首轮、执行和来源一起提交。追加来源记录失败返回 `ASSISTANT_SOURCE_WRITE_FAILED`。追加后数据库提交失败返回 `INTERNAL_ERROR`，撤回本次追加的引用，后续消息沿用原序号继续编号。两种失败均回滚本次创建，不派发、不自动重试。提交前删除来源不创建，提交后删除仍返回已创建的 ID。模型建稿获批后来源消失，确认接口按原 result 返回执行成败，已删除会话不再接收回送。

`CollaborationDTO` 是按 kind 区分的联合，公共字段为 id、title、conversationId、seq、updatedAt、status、problem 和 inboxIds。没有可信序号时 seq 为 null。problem 仅为错误码或 null，界面按错误码显示中文原因与恢复办法。委派记录只有诊断文本时 problem 为 null，按委派状态给出提示。只返回对象当前进度和可用请求，详情继续按原业务接口读取。

- `task` 含 key、projectId、当前节点 stage、当前计划的 done 和 total，以及待答问题 questions（id 与题干 title）。
- `knowledge_conversation` 含 projectId 和最新 attemptId。 `deck` 含最新 attemptId 与页数 slides。旧对象没有首轮时 attemptId 为 null，状态为 failed，problem 分别为 KNOWLEDGE_NOT_STARTED、DECK_NOT_STARTED，不虚构执行或待办。问答列表保留原条目，turnCount 为 0，详情可由用户继续。两种旧记录直接请求停止均返回对应的 409。
- `delegation` 含 childId、removed 和 queuePosition。queuePosition 有值就显示真实排队位置。已清理子对话仍保留父方的委派记录。
- `git_review`、`design`、`initiative`、`batch`、`schedule` 含 projectId，设计允许为空。审查、设计和需求计划的 `attemptId` 指向当前活动执行，无活动时为空。`inboxIds` 只含该执行仍开放的续作提问和权限请求。审查含 `permissionMode`。有专员调用时，按会话查询附带 `processSeq` 定位过程，只计一份报告。计划含 key、done 和 total。批次含 key、ended、succeeded、failed、review 和 total，已结束数包括取消。定时任务含可空的 nextRunAt。
- `specialist` 仅在指定对话 id 时返回。助手调用图像处理员、文档处理员或数据库分析员时，每次调用对应一项。id 由会话 ID 和调用序号组成，seq 定位原工具记录，title 为角色名。执行中为 running，按回执标记 completed 或 failed。轮次结束仍无回执时为 aborted。摘要不含参数和输出，problem 为 null，inboxIds 为空。跨对话搜索不扫描每个会话的专员调用。

用户从讨论点击创建的三个操作只供客户端使用，沿用原业务校验与授权。提交前选取的 seq 须指向当前对话中的用户消息或助手回复。没有原消息时，成功创建的实体记录提供回跳位置。工具发起按原权限策略处理。

## 宿主工具（64）

- `GET /assistant/conversations/:id/workspace-tools` 返回 servers、hostTools 和 failed。selected 表示已选，available 表示当前条件允许，reason 和 conflict 解释暂停原因。连接管理仍由 hostControlled 区分。来源值为 global、workspace、runtime、opencode。
- `POST /assistant/conversations/:id/workspace-tools/host` 对应 assistant.changeHostSelection，仅界面可用。提交 kind、name、enabled，返回更新后的面板。启用时服务端核实当前对话的 Build 权限与清单。停用不要求工具仍在清单中。静态配置仍使用 /mcp 操作。
- `GET /assistant/external-mcp?id=…` 按实际目录查询，普通对话附带宿主工具与局部错误，省略 id 时保留设置页契约。待审批请求可带 callId，界面据此关联本次工具参数。


## 统一检索、经验候选与自管外部 MCP

| 路径 | 操作 ID | 输入与结果 | 风险 |
| --- | --- | --- | --- |
| `GET /search` | `search.unified` | `q`、`limit?`（每类默认 8，最大 20）。返回 `{ memories, knowledge, designs, slides, nodes }`。正文使用 FTS5 `trigram`，短词回退子串。同一问答中每个命中轮次保留 `turnId`。按标题命中的 PPT 页和未归档任务节点分别带 `deckId/slideId` 和 `taskId/nodeId`，供 `⌘K` 直接打开 | 读 |
| `GET /assistant/memory-candidates` | `memory.listCandidates` | 可按 `projectId`、`sourceId`、`status` 筛选，返回待确认/已处理的项目经验候选列表 | 读 |
| `POST /assistant/memory-candidates/:id/accept` | `memory.acceptCandidate` | 可传编辑后的 `content`，在同一事务中写入项目记忆并标记候选已采纳，返回 `{ candidate, memory }` | 写 |
| `POST /assistant/memory-candidates/:id/dismiss` | `memory.dismissCandidate` | 忽略该候选条目，返回更新后的候选记录 | 写 |
| `GET /mcp-servers` | `mcpServers.list` | 列出应用管理的外部 MCP 服务器（仅返回键名与 `has*Secrets` 标志，不返回凭据值） | 读 |
| `POST /mcp-servers` | `mcpServers.create` | 新建本地 `local`（stdio）或远程 `remote`（HTTP）MCP 服务器，凭据字段 `env` / `headers` 加密存储，201 返回 DTO | 写 |
| `PATCH /mcp-servers/:id` | `mcpServers.update` | 修改配置或启停；省略 `env` / `headers` 保持原凭据不变，传空对象清空 | 写 |
| `DELETE /mcp-servers/:id` | `mcpServers.delete` | 删除服务器及关联凭据，返回 204 | 高风险 |
| `POST /mcp-servers/:id/test` | `mcpServers.test` | 实时建立 MCP 客户端连接并列出工具，返回 `{ ok: true, tools, latencyMs }`；失败脱敏返回 502 `MCP_SERVER_CONNECT_FAILED` | 读 |

### 委派对已有业务操作的访问

HTTP 工作台继续使用原身份和范围。委派的项目与统计条件由服务器从当前会话和委派记录派生，不接受输入中的权限或过滤器。超出范围返回现有 `ASSISTANT_DELEGATION_SCOPE` 错误。对单次授权的确认，`alwaysAllow: true` 返回校验失败且不消费原卡。

### 正式任务检出的复核

任务、批次、需求拆解和定时任务的创建接口仍要求 `projectId`。助手在进入业务操作前补齐的项目会出现在确认输入中。

现有任务和节点接口沿任务记录定位。工作树身份、登记分支或比对旧侧失效时报 `ASSISTANT_WORKSPACE_UNAVAILABLE`。PR 反馈恢复时保留分支已检出返回 `GIT_BRANCH_IN_USE`。拒绝操作与历史输出不需要恢复对目录的写权限。交付成功与自动移除结果分别读取任务和工作树状态。

在正式任务检出期间取消时，任务先进入取消终态。普通检出完成后清理工作树，仍按本次请求的 `keepBranch` 决定是否删除分支。清理结果可查询工作树状态。

### 开发角色的内置方法

`DevelopmentAgentDTO.builtinSkillNames?: string[]` 由服务端按角色可见的业务工具推导，适用于内置角色和自定义角色。缺少该字段的旧响应仍可显示目录。与 `skills/catalog` 中的助手可用项取交集，只用于显示。实际发送、目录查询和调用仍各自校验身份与范围。切换角色后不可用的手选条目在写消息前返回 409，原草稿可以修改。

委派子会话在列表和详情中都按原委派范围裁剪 `agent.builtinSkillNames`，委派结束后仍然有效。主会话的同名角色不受影响。

## SSH 服务器工作台（62）

个人操作仅供经过认证的 UI 使用，参见 [SSH 契约](../packages/shared/src/operations/ssh.ts)。以下路径相对 `/api/v1`。新增 `GET /ssh/config-candidates`（只读发现本机 `~/.ssh/config` 可导入条目，不执行 `ProxyCommand`）与 `POST /ssh/config-import`（按跳板机拓扑顺序写入配置）。`ssh_servers` 支持可选 `jumpServerId`（最多 `SSH_JUMP_MAX_HOPS = 4` 跳）。

- `GET /ssh/servers` 返回配置、凭据是否存在、Agent 可用性、连接与使用情况。`POST /ssh/servers` 接收 `{id?,config,secret?,forgetSaved?}`，保存时才传需保留的秘密，`DELETE /ssh/servers/:id` 删除配置。
- `POST /ssh/test` 接收 `{id?,config,secret?,trustedHost?}`，检查 Shell 和 SFTP 后释放。`POST /ssh/servers/:id/connect` 接收 `{secret?,remember?,trustedHost?,expectedUpdatedAt?}`。登录表单带配置更新时间，变更后拒绝继续。优先核对应用已保存或用户本次确认的指纹，无记录时自动比对本机 `~/.ssh/known_hosts` 对应主机和端口的公钥。命中撤销记录拒绝连接。缺少可信记录或指纹变化均在认证前中止，用户核实后带上算法和指纹重试。`POST /ssh/servers/:id/disconnect` 结束整条连接。
- `GET / POST /ssh/servers/:id/terminals` 列出或新建个人终端。在此路径下用 `PATCH /:terminalId` 更新标题或尺寸，`DELETE /:terminalId` 关闭，`POST /:terminalId/input` 有序写入按键。`GET /:terminalId/output` 经认证先读有界尾部再读实时流。输入和输出不进入 SSE 和会话历史。

**会话选择和独立命令。** 以下会话路由均以 `/ssh/conversations/:conversationId` 为前缀。

- `GET` 返回已选目标、可空的 `currentServerId`、共享终端与近期活动摘要。`POST /servers/:serverId` 接收 `{selected,connectionId?}`，选择时校验当前连接，移除时结束本对话的使用。不会关闭个人终端。
- `GET /servers/:serverId/output` 返回经认证的 NDJSON。`record` 恢复近期现场并更新状态，`output` 按操作 ID 追加两条流按到达顺序合并的文本。`POST /servers/:serverId/operations/:operationId/stop` 单独中止操作。`ssh.activity` 只通知状态，SSH 确认变更通过 `assistant.confirmation` 通知会话和卡片 ID，远程工具调用和结果在 `assistant.transcript` 只发 `refresh: true`，正文由所属会话原查询读取。
- 主会话通过 `app_tools` 发现 `ssh` 组。`ssh_list_servers`（Read）返回 `{items,available,currentServerId}`。`items` 是已选目标，`available` 只含其他配置的 `serverId`、名称、环境、账号、主机、端口与连接状态。
- `ssh_use_server`（Critical）只向模型开放 `{serverId}`。服务端从保存的配置生成 `profile`，按原权限核对目标、复用连接或登录，成功后选入调用方对话，返回已选目标摘要。需要核实身份或补充凭据时走确认卡和连接表单。自动认证失败的卡片携带 `promptForLogin`，避免重试旧口令。用户在应用完成连接后沿用审批回传。
- `ssh_exec`（Critical）接收 `{serverId,command,cwd?}`，返回实际目标、目录、操作 ID、退出码或信号、有界的 stdout 和 stderr 以及截断标记。独立通道无 PTY。操作通过 `app_call` 的会话身份执行，普通 HTTP 请求不能指定调用者。

**SFTP。** 服务器摘要的 `sftp` 与 `safeReplace` 来自当前连接的能力公告。个人浏览与传输接口以 `/ssh/servers/:id` 为前缀，均使用现有客户端认证。

- `POST /files` 接收 `{connectionId,path,directory,cursor?}`。返回带路径、大小、修改时间和下一页游标的目录项、UTF-8 文本或二进制元数据。相对路径以服务器初始目录为起点。
- `POST /transfers` 接收 `{connectionId,localPath,path,kind,conversationId?}`。方向为 `upload / download`。个人页通过 `GET /transfers/output` 订阅 NDJSON，`POST /transfers/:operationId/stop` 停止。对话页手动操作复用所选目标的流和停止入口。只有 AI 操作触发首项跟随。
- 助手工具均带 `serverId` 和远端 `path`。`ssh_list_files`、`ssh_read_file` 为 Read，按 `page.next` 传回可选 `cursor`。`ssh_upload` 为 Critical，指定 `attachment_id` 或 `workspace:{workspaceId,path}` 其一。`ssh_download` 可选 `name`，默认 Read 并创建会话文件。指定 `workspaceId` 要求开发写入权限，按 Critical 审批。模型无需本机绝对路径。
- 文件活动的 `record.file` 记录方向对应的本地与远端路径、实际字节数、已知大小、写入方式和目录批量的完成数与跳过项。`page` 携带预览。下载只返回结果引用。失败可含 `error`、`file.incomplete` 或 `file.cleanupPath`。全局事件不传文件内容。

**共享终端。** 已选目标查询的 `terminals` 提供当前终端、服务器、写入方、交接次数和截断状态。界面以 `/ssh/conversations/:conversationId/servers/:serverId/terminals/:terminalId` 为前缀。

- `GET /output` 按需订阅近期及后续原始回显。`PATCH` 修改标题或尺寸。`POST /control` 接收 `{revision,action}`，动作为 `take / return / close`。`POST /input` 接收 `{revision,data}`，只允许当前接管方写入。
- 助手用 `ssh_terminal_open` 打开或取回当前终端。四项操作都传 `serverId`，其余三项还需返回的 `terminalId`。`ssh_terminal_write` 传原始 `data`，需换行时在输入块内提供。`ssh_terminal_close` 结束通道。三者均为 Critical。
- `ssh_terminal_read` 为 Read。省略 `cursor` 读取最新片段，或传上次的 `next`，用 `more` 和 `truncated` 区分仍可继续和已丢弃。每次最多 12000 个 UTF-16 码元，`waitMs` 最长 15000。回执标明 `writer` 和 `running`。

**编辑与多环境。** 每个目标独立查询及执行。沿用选择列表的 `items`，服务器 ID 区分同名目标。环境说明来自 `notes`。

- `POST /ssh/servers/:id/files` 可传 `conversationId` 绑定对话选择。`directory:false` 且 `fullText:true` 读取至多 1 MiB 的完整文本供编辑或比较。普通读取保持分页。文本页的 `version` 是不透明标识。
- 个人保存使用 `POST /ssh/servers/:id/files/edit`。提交 `connectionId`、同一可选 `conversationId`、`path`、`version` 和 `text`。写回后返回完整文件页。人工编辑不触发对话自动展开。
- `ssh_read_file` 对完整小文件直接返回版本，较长文本可用 `forEdit:true` 获取版本，返回内容仍然分页。`ssh_edit_file`（Critical）提交 `serverId`、原 `path`、`version`、唯一连续 `oldText` 和 `newText`。原文需来自当前选择下实际读过的文本页。空文件允许空原文。
- 编辑返回文件回执。`file.conflict` 表示版本或读回内容不符，`file.completed` 表示是否已提交写入。最新内容在 `page`。原始替换片段只在本次活动的订阅、工具和确认中展示。冲突时两边都有完整预览则将订阅的 `record.edit` 更新为最新远端与原提议的差异，标记 `latest:true`。
