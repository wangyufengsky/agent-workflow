# PR 1 · 宿主工具与 MCP

[总设计](README.md) · [Skill 与命令](skills-commands.md) · [开发与验收](plan.md)

## 1. 在原工具面板里启用

在 [工作区工具面板](../../apps/web/src/features/assistant/workspace-tools.tsx) 里保留 MCP 区，增加「宿主工具」。Build 用户点一次「启用」，该对话记住选择。停用只改变自己的对话，不断开其他会话正在使用的连接。普通对话和工作流节点沿用自己的规则，复用这套状态展示。

| 条目 | 判断依据 | 用户操作 |
| --- | --- | --- |
| 静态外部 MCP | 当前目录的有效配置有该项 | 沿用查看清单、启用、停用和目标签名核对。连接管理只给有管理权的对象 |
| 动态 MCP | 成功读取配置后确认没有该项，`mcp.status` 中有该服务，且不属于 AW 自己登记的对象 | 已连接时可按服务启用。详情说明「宿主未提供工具清单」，隐藏无法使用的查看按钮 |
| 宿主插件工具 | `tool.ids` 的注册名与当前模型 `tool.list` 的可用定义，排除内置、AW 保留名和明确冲突项 | 按工具 ID 启用。详情显示描述、参数摘要，并说明插件可能直接执行操作 |
| 已选但暂不可用 | 断线、模型不提供、角色受限或名称冲突 | 保留选择，显示具体原因，可停用。恢复条件后重新计算 |

没有可靠归属信息时只写「宿主工具」，不猜插件包名。配置读取失败、已禁用或静态签名失效，都不能按「没有配置」处理。服务已连接也不代表当前模型一定收到工具。

## 2. 用一张小表记住两类选择

[现有表](../../packages/server/src/modules/assistant/assistant.collaboration.table.ts) `assistant_mcp_grants` 继续只保存静态 MCP 的原始工具名和配置签名。`signature = null` 已用于 [bindLegacy](../../packages/server/src/modules/assistant/assistant.workspace-grants.ts) 的旧记录迁移，保持原义。

新增 `assistant_host_selections`，只有三个字段，联合主键为 `(conversation_id, kind, name)`。

| 字段 | 含义 |
| --- | --- |
| `conversation_id` | 引用现有对话，删除对话时级联删除 |
| `kind` | `dynamicMcp` 或 `pluginTool` |
| `name` | 服务原名或工具原始 ID。权限匹配时才转换名称 |

存在一行就表示启用，停用删除对应行。建表时为空，无旧数据搬迁。无需存模型、描述摘要、连接代次、配置副本或审批结果。切换模型、修改描述、重连和重启均不清空选择。

**同名转换**。例如先启用运行时的 `atlas`，后来用户增加了静态配置 `atlas`。新静态项只认原静态授权规则。界面提示「已改为配置服务，请重新启用」，旧动态选择不能给它授权。反过来也一样。用户确认启用新类型时，在同一次写入中移除该服务原类型的旧选择。断线或清单读取失败不会被当作类型变化。插件和 MCP 的授权始终分开。

动态项代表用户选择了当前受信任宿主、当前对话内的这个服务名。宿主未提供稳定注册身份，无法识别不可观察的同名动态替换。需要固定到具体连接目标的服务继续使用已有静态配置。

### 2.1 接口改动

- 扩展 [共享契约](../../packages/shared/src/contracts/api/assistant-collaboration.ts) 与 [workspaceToolsOp](../../packages/server/src/modules/assistant/assistant.workspace-tools.ts)。MCP 来源可表达运行时和归属未知，新增 `hostTools`。列表分开返回已选、当前可用与不可用原因。继续用 `hostControlled` 表示连接管理权。
- 静态项沿用 `changeWorkspaceMcpOp`。新增一个选择操作，输入 `{ id, kind, name, enabled }`。启用时服务端用对话 ID 解析实际目录、角色与当前候选。停用时即使服务消失也能删除本对话的选择。无需预览锁、临时令牌或在每条消息重复提交选择。
- 普通对话沿用 `listExternalMcpOp`，节点详情沿用已有执行信息。前端按服务端结论展示操作。来源、连接失败和不可用原因分别表达，沿用现有脱敏规则。

## 3. 把选择落实到模型请求

在 [工作区清单](../../packages/server/src/modules/assistant/assistant.workspace-mcp.ts) 和 [现有逐轮权限](../../packages/server/src/modules/assistant/assistant.capabilities.ts) 上增加两类规则。仅 Build 在自身及父级许可范围内启用。保留开发角色开头的 `* deny` 和显式限制。

1. **动态 MCP**。复用 `opencodeToolName` 把服务原名转成宿主前缀，生成例如 `{ permission: "dynamic_*", pattern: "*", action: "ask" }`。模型的实际定义由 OpenCode 注入，调用沿用原生连接、进度、媒体、取消和历史。工具清单未知时预算显示未知。
2. **插件工具**。按实际模型看 `tool.list`，复用 [nativeToolSizes](../../packages/server/src/modules/opencode/opencode.client.ts) 的取数。未显式指定模型时，续聊沿用原生会话模型，新会话取当前目录的配置模型、仍可用的最近模型或首个提供方的默认模型。这里只查询工具清单，不会把自动选模改成固定偏好。只为启用且可用的具体 ID 给精确规则。`tool.ids` 可检查注册与冲突，单独存在于这个列表不足以证明当前模型能用。原生的 `bash`、`edit`、`task`、`skill` 等不能经此入口重新开放。
3. **名称冲突**。沿用 [名称转换](../../packages/shared/src/constants/app.ts) 与 [lastToolRule](../../packages/server/src/modules/opencode/opencode.permission-rules.ts) 的平台匹配规则。点号、空格照常转换。检查转换后同名、服务前缀嵌套、命中独立插件工具或 AW 保留名。例如 `git_*` 可能覆盖 `git_lab_read`。只暂停冲突项，说明另一方名称。无需另写 Windows 分支。
4. **变化与撤权**。沿用 [assistant.service.ts](../../packages/server/src/modules/assistant/assistant.service.ts) 的会话创建、`setPermissions` 和发送前复核。复用会话按最新规则同步，开发角色规则从全拒绝开始覆盖旧范围。排队和压缩重发时保留原有只减不增的约束。停用后后续请求不再携带工具，已发出的调用用现有「停止」取消。异常重启后仍走同一路径，无独立清理状态机或恢复按钮。

按宿主实际提供的接口和定义判断可用性。某个接口不可用时仅影响依赖它的条目，不因小版本号变化统一关闭所有能力。保留已有 [静态 MCP 约束](../design/unified-main-agent/external-mcp.md)，不新开连接探测动态清单。

## 4. 动态 MCP 如何审批

启用决定工具能否进入请求。宿主发来原生权限请求时，走 [现有审批器](../../packages/server/src/modules/permissions/index.ts) 和 [对话权限卡](../../packages/server/src/modules/assistant/assistant.permissions.ts)。宿主本身已允许且没有发来审批请求时正常执行，不额外弹窗。宿主明确拒绝的操作保持拒绝。跨服务名的通配规则只保留与已启用前缀重叠的部分，例如对所有服务的 `*_read` 放行不会同时向对话开放未选的服务。

| 权限档位 | 收到 `dynamic_read` 请求时 | 记住什么 |
| --- | --- | --- |
| `Ask` 询问 | 允许一次、总是允许、拒绝。已有相同范围的会话许可时沿用 | 「总是允许」向 OpenCode 只答 `once`。成功后按现有 `grantKey(permission, patterns)` 加入本会话内存 `grants` |
| `Assisted` 智能审批 | 复用现有判断。无法识别参数结构或影响范围时弹出权限卡，不另建评估器 | 按现行审批逻辑处理，不自动记住未知操作 |
| `Full` 完全访问 | 对角色与父级范围内的请求自动答 `once` | 不写入宿主永久许可，不扩大可用工具范围 |

审批卡沿用实际工具名与可用参数。实测原生请求的 `patterns` 可能只有 `["*"]`，此时「总是允许」会覆盖本会话中该工具的不同参数，卡片应说明这个范围。允许 `dynamic_read` 不会一并批准 `dynamic_wait`。重启后启用选择仍在，内存里的「总是允许」不跨进程保留。

插件工具与 MCP 的调用机制有差异。实测 `hostecho` 在 `ask` 下也可能直接执行。因此在启用处说明「启用后，本对话可以直接调用此插件工具」，不依赖调用时一定有弹窗。

## 5. 已验证的实现依据

- OpenCode 1.19.0 动态注册 `dynamic` 后，`mcp.status` 能看到它，`config.get`、`tool.ids` 和 `tool.list` 未给出动态工具清单。
- 在原生测试会话指定 AW Build，连续两次允许各产生一次真实 MCP 调用，第三次拒绝产生零次。追加基础拒绝规则后，模型请求中的两个动态工具均消失。
- `demo.bee`、`gamma two`、`UpperCase` 经现有名称转换后共得到六个测试工具。同步 Build 基础权限后三组均消失。以上为 macOS 机制补测，Windows 仍需实机验证。
- 实施时另用独立 macOS 会话验证大小写。分别放行 REPORTS_* 和 reports_*，模型每次只收到对应大小写的工具。Node 的路径 glob 在 macOS 上会折叠大小写，因此共用的 lastToolRule 改按 OpenCode 的工具通配语义匹配，Windows 沿用原有的大小写归一化。
