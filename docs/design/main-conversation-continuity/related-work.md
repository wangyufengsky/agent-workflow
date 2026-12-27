# 61 / P1 · 五类工作都能从原讨论往返

[改动说明](../../61-main-conversation-continuity.md) · [引用规则](references.md) · [验收](acceptance.md)

## 1. 只扩展现有关系

- **发起来源。** 沿用 `assistant_collaboration_sources` 的 `(kind, id) → conversationId, seq`。创建成功时记录直接发起者。确认后执行和已允许的操作走同一规则。查看、分享、更新、拒绝创建、分叉和专页直接创建都不改变归属。
- **交接讨论。** [47](../../47-assistant-source-handoff.md) 的 `assistant_sources` 继续决定专页交接的会话与返回位置。已有 Git 审查发现和设计章节、交易图的定位可直接复用。
- **本次引用。** 扩展 [WorkReference](../../../packages/shared/src/contracts/api/assistant-collaboration.ts) 的五种分支。每种都可只选根对象。选中具体位置后按 [P0](references.md) 读取。引用不扩大项目、角色、工作区或下级会话的可见范围。

## 2. 从业务页选中什么

| 工作与创建操作 | 根 ID 和可选定位 | 打开与核对 |
| --- | --- | --- |
| Git 审查 `gitReviews.start` | `git_review` 用返回的报告 ID，可带 `tab` 和 `findingId` | 沿用报告页签与发现定位，展示原审查基准和当前处理状态。项目 ID、工作区 ID 和报告 ID 分开。风险接受仍由人决定 |
| 项目设计 `designs.create` | `design` 用设计 ID。`targetKind + targetId` 成对选择 section 或 transaction | 章节仍须选中，交易图属于本设计。打开原位置，保留未保存编辑的离开保护 |
| 需求计划 `initiatives.create` | `initiative` 用计划 ID，工作包用 `itemId` | 先按 ID 找包，再定位其当前阶段。阶段序号仅用于页面滚动。只选阶段时引用计划概览，标签说明范围。操作用到 key 时从原包解析 |
| 批次 `batches.create` | `batch` 用批次 ID，可带 `taskId` | 按批内任务定位，排序不影响选择。区分已结束、成功、失败和待验收 |
| 定时任务 `schedules.create` | `schedule` 用定义 ID，可带 `runId` | 校验运行归属，可找到详情最近几行之外的旧运行。定义、一次触发和实际任务各自展示 |

## 3. 实现与核对

1. 在 [成功操作记录](../../../packages/server/src/modules/assistant/assistant.service.ts) 中复用现有来源写入和审批流程。登记五种创建操作，取返回对象 ID 与发起消息序号。复用原实体卡，审查专员保留过程入口，工作列表按类型和 ID 只计一次。计划、批次和定时运行内部产生的任务仍挂在所属业务下。
2. 扩展 [历史提取](../../../packages/server/src/modules/assistant/assistant.search.ts) 的 `creationRecords`。只有可确认是本会话创建的实体记录才补来源，使用 `operationId` 和 `sourceSeq` 或原创建卡序号。原有来源不覆盖，普通链接和反向交接不作创建证据。参照 [0073](../../../packages/server/migrations/0073_collaboration_sources.sql) 用 [0091](../../../packages/server/migrations/0091_business_creation_sources.sql) 重置 `search_bytes`，复用现有按需索引。在含五张旧创建卡的 0090 样本上，批量读取进度后的首次查询耗时约 24 毫秒，再查约 4 毫秒，五项来源与卡片序号一致。此数字只描述该小样本。
3. 将同一定位贯通相关工作、树、搜索、消息卡、分屏、专页和返回入口。`list_related_work` 默认仅查当前会话，按需包含可见下级。只返回摘要和站内链接，详情按需加载。Git 审查、项目设计和需求计划按当前执行统计仍开放的续作提问与授权请求，停止或处理后同步移除。
4. “问主助手”显示接收会话，保留草稿并加入可移除的定位标签。用户发送前不调用模型。“回原讨论”优先跳到发起消息。目标已删则提示失效，仍可回原话。来源会话已删不影响独立成果。
