# agent-workflow · AI 编码助手须知

当前版本 **v2.2.1**（macOS arm64、Linux x64 / arm64 与 Windows x64 未签名安装包）。Windows 真机完整模型任务、企业网络与凭据待实测。主要演进如下。

- **v2.2.1**　Build 按对话启用宿主插件工具和动态 MCP。聊天能直接选用或保存 OpenCode Skill，预览和执行原名命令，按当前角色处理模板、脚本与文件范围（`docs/64`）。
- **v2.2.0**　优先复用本机 OpenCode，可选择跟随启动或由 AW 启动。原会话随离线设置切换，保护宿主同名 MCP，切换会话库时可从本地历史另开分支。
- **v2.1.1**　长提问默认折叠，内置浏览器支持核对证书后临时访问，主会话可查找已保存的服务器并记住当前目标，委派时可指定本轮已加载的 Skill。
- **v2.1.0**　桌面本地原件与按需读取（`docs/63`），SSH 服务器工作台、实时操作、传输、共享终端接管、远端编辑与多环境核对（`docs/62`）。
- **v2.0.0–v2.0.21（Agent 工作台 2.0）**：统一主 Agent 与工作区目标（`docs/57`）、个人工作台和跨页面编辑（`docs/58`–`59`）、会话文件、选区和卡片引用（`docs/60`）、工作引用和一次性条件接续（`docs/61`）、提示缓存观测（`docs/19`）、Oracle 只读查询（`docs/24`）、统一项目会话与助手工作区（`docs/50`–`54`）、个人 Skill 目录/版本与按角色授权（`docs/41`）、主会话直接开发与工作区释放校验、ClickHouse JDBC 与多库浏览（`docs/24`）、长对话滚动交接与上下文压缩及失败恢复、中断续跑与待办进度同步、会话定时唤醒、跨项目只读与可写嵌套会话协作及隔离工作树合回闭环（`docs/15`）、视觉模型直读图片、内置浏览器直连操控与整页截图/iframe/ARIA/多页签/日志（`docs/29`）、PPT 自定义模板导入与 4 角色自动解析（`docs/23`）、Excel 脚本工作流与带版本 Skill 动作、SQLite FTS5 统一全文检索、零 AI 经验候选提炼、应用托管外部 MCP 可视化管理、前端路由级代码拆分、长耗时内置 MCP 工具超时解除与进度心跳保活、对话流可视化与前端全界面视觉精修、工作台代码高亮/任务卡片/右侧流程节点时间轴/图片缩略图/知识管理员内置角色/质量与用量重塑/长对话右侧轮次迷你导航条、长对话与任务历史渲染优化、命令面板远端搜索防抖、全场景 Diff 侧栏升级与顶栏收整/父子嵌套会话树。
- **v1.8–v1.9**：项目设计工作台与零 AI 过期检测、Git 提交影响审查与双版本对比、按变更增量更新设计（`docs/44`–`46`）、新老系统业务比对与性能诊断优化闭环（`docs/48`–`49`）。
- **v1.0–v1.4**：核心任务编排与独立 worktree、内网部署适配（企业 CA / 代理 / 离线模式 / 自带 ripgrep / 兼容 git 2.30 / Linux 凭据主密码）、Word & Excel 附件与生成（`docs/39`）、项目 AGENTS.md（`docs/40`）、团队分析（`docs/33`）、需求计划与组合模板（`docs/34`）、任务归档与删除（`docs/42`）。历史阶段记录见 `docs/04-project-plan.md` 与 `README.md`。

开始任何开发任务前，先读：

1. `docs/06-coding-standards.md`：找根因不兜底、不过度防御、状态只经状态机、一处定义。
2. `docs/07-testing-standards.md`：测行为不测实现、少而有效、真实 SQLite/Git、缺陷先写失败测试、禁止 sleep。
3. `docs/05-dev-plan.md` 中你所做任务的条目，以及它引用的文档章节。

权威来源：枚举与错误码 `docs/08`，状态机 `docs/09`，表结构 `docs/10`，API `docs/11`，MCP 工具 `docs/12`。改动这些内容时同一提交更新文档。

`opencode-workflow-design-showcase/` 只是视觉参考，与 `docs/14-ui-spec.md` 冲突时以后者为准。

文档、注释与界面文案用中文；代码标识符、日志消息、提交信息用英文。

常用命令：`pnpm dev`（桌面开发；端口 47821 / 47822 被别的 worktree 占用时用 `AW_DEV_API_PORT` / `AW_DEV_WEB_PORT` 换一组）、`pnpm verify`（提交前全量检查：类型、lint、依赖边界、单元与集成测试、构建；数据库集成测试需要本机 Docker 与 `mysql:8.4` 镜像）、`pnpm e2e`（含全部主题走查，截图在 `screenshots/walkthrough/`；后端用系统分配的端口，多个 worktree 可同时运行，D78）、`pnpm e2e:electron`（需先 `pnpm build`；真实 opencode 与模型）、`pnpm test:oc` 与 `pnpm test:live`（真实 opencode；默认测试模型 `opencode-go/deepseek-v4.1-flash`（D62），运行前核实登录与额度，可用 `AW_OC_TEST_MODEL` 指定已配置的本机模型）、`pnpm perf`（性能实测）、`pnpm dist`（当前平台的未签名安装包）、`pnpm e2e:smoke`（Electron 启动冒烟）。PR 与推送到 main 自动运行 Linux x64 的检查、集成测试、全部浏览器 E2E 和 Electron 冒烟（`.github/workflows/pr.yml`，X-13）；全平台 CI（Windows x64、Linux x64 / arm64 与 macOS，D228）仍手动触发，见 `.github/workflows/ci.yml` 与 `docs/17-cross-platform.md`；平台差异只在 `core/platform.ts` 等三处处理（D71）。
