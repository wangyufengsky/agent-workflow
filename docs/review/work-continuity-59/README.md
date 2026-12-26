# 连续工作验收图

对应[设计 59](../../59-work-continuity.md)。仅用测试数据。截图用于检查界面，写入结果由对应测试重新读取。

## 07、1A · 首条消息受理后继续输入

[主页亮色](composer-codex.png)与[侧栏暗色](composer-dracula.png)均为 1024 × 700。第一条已显示「已核对第一份」，输入框保留「再核对下一份」、第二份附件和重新勾选的技能。见 `assistant-environment-drafts.browser.spec.ts`，继续按 Enter 核对两次请求各自提交的附件 ID 和技能。

联合走查时补验主页从直接开始切到问助手。[任务草稿](task-receipt-light.png)和[AI 拆解](task-receipt-dark.png)的回执都暂未返回，已提交的资料仍标明等待状态。回执抵达后，文字、未发附件和焦点仍留在问答框。转交中改过的需求和附件也不会被旧回执清空。

取消协作表单后，键盘焦点回到最初的入口。对照 1024 × 700 下[独立工作区亮色](return-focus-codex.png)和[主目录暗色](return-focus-default.png)的 PPT 按钮及原草稿。见 `assistant-welcome.browser.spec.ts`，另在 `task-transfer.browser.spec.ts` 从助手消息及加号菜单经「发起协作」进入表单，验证取消后仍可就地继续。

## 02、03、04、2A · 编辑与保存

- PPT [亮色](review-codex.png)与[暗色](review-default.png)显示同页外部修改后的新值与本地输入。见 `workspace-results.browser.spec.ts`。核对保存请求不含未动的要点和讲稿，切页后用原页 ID 重读。
- 完整页在 1024 × 700 的窗口中同时显示[本地要点、最新值和保存按钮](slide-update.png)。[讲稿有 48 行时](slide-script.png)，用 Tab 和 End 查看末行，更新说明和操作按钮仍在屏幕内。
- [空标题笔记](note-light.png)保留正文、标签和归属。[报告](report-dark.png)保留写入失败的正文，定稿必须等该记录保存成功。两图均为 1024 × 700。
- 在 1024 × 700 下暂停页面定时通知，保存请求正常返回。[亮色](saved-before-list.png)在列表刷新前按回车定稿，核对提交版本和读回正文。[暗色](continue-before-list.png)在保存时切走又返回，续写「第二笔等待复核」时原句仍在。见 `workbench-editing.browser.spec.ts`。
- [工作志](journal-conflict-narrow.png)在 920 × 700 的窗口内并列显示本地输入和外部追加的两条同文记录。见 `workbench-editing.browser.spec.ts`，另覆盖键盘保存、切页、外部定稿与退回草稿。

## 01、05、11、3A · 日报与周报

- [今日卡](daily-progress.png)保留人工限定语，有新进展时提醒。主会话[确认卡](assistant-report.png)列出原稿、拟写正文、模板和依据，按一次确认更新同一份报告。
- [模型返回错误](daily-failure.png)时，原稿仍可读。检查草稿数、依据、时间和待办均未变化。用户在模型恢复后可重新整理。
- 从日报筛选发起周报整理，分别核对[没有旧日报的亮色窗口](weekly-light.png)和[有旧日报的暗色窗口](weekly-dark.png)。两图均为 1024 × 700。选中的周报、证据、模板和复制正文一致。

浏览器回归见 `workbench-reports.browser.spec.ts` 和 `assistant-report.browser.spec.ts`，使用临时 SQLite 和可控模型响应。`live/workbench-reports.live.test.ts` 用真实模型分别检查无工具页面整理和主会话确认更新。

## 06、08、4A · 转交原记录与安排明日事项

- 1024 × 700 下，使用[键盘菜单](keyboard-menu.png)把待办交给[已关联的主会话](linked-destination.png)或[同项目的新对话草稿](project-draft.png)。核对接收方、文字、附件和可移除的待办引用。模板要求可编辑，实际写入沿用[模板确认](template-confirm.png)。
- [今日页](tomorrow-light.png)显示同名待办的项目和新建议，只安排勾选项。[已定稿日报](tomorrow-final-dark.png)中已安排的事项不可重复勾选。若[原待办已删除](tomorrow-deleted.png)，提示原因，同批勾选没有部分写入。

见 `workbench-handoff.browser.spec.ts` 和 `workbench-tomorrow.browser.spec.ts`。服务端用临时 SQLite 验证历史建议、原 ID、任务与会话关联。

## 09、10、5A · 按来源和位置打开

- 同一主目录下，对照[当前 Build 对话](build-source-current.png)和[用户主动选择主目录](build-source-main.png)的显示。前者保留工作区 ID，后者发送 `main: true`。原本选择的[隔离目录已释放](source-released.png)或[项目失效](ppt-missing-project-dracula.png)时，界面仍保留问题或主题。
- [子目录变更](child-diff-codex.png)包含只在该隔离目录中写入的 `ONLY_CHILD_K09`。从两个工作区入口分别用键盘打开变更和现有终端，核对持有会话、目录及工作区 ID。
- [普通新标签](terminal-choices-codex.png)可选择原进程或新建终端。关闭视图后重新进入，仍可自行选择。[目录尚在加载时改开新标签](terminal-choices-dracula.png)，旧回执不自动接入。两图均为 1024 × 700。目录中的终端数从一变二再变一时，逐次核对选择器与实际进程。
- [工作台检索](workbench-results.png)逐条列出同词的工作志和报告。[顺延待办](todo-moved.png)按原 ID 在新日期获得焦点。[原幻灯片已删](deleted-slide.png)时保留返回路径。

见 `assistant-workspace-activity.browser.spec.ts`、`collaboration-materials.browser.spec.ts`、`workspace-results.browser.spec.ts` 和 `unified-navigation.browser.spec.ts`。命令面板在 1024 × 700 窗口等待迟到的 12 条会话命中，确认高亮笔记仍可见，回车打开该笔记。

## 12、6A · 操作反馈与桌面旅程

- 在 700 × 520 窗口下，菜单键盘打开[随手记](capture-menu.png)，切到笔记后取消，用快捷键重新打开。确认文字、项目和焦点仍在，工作志只按日期追加。再用 Tab 和回车进入[定时整理](schedule-dark.png)，按 Esc 返回工作台操作按钮。
- [定时写入失败](schedule-rejected.png)时开关保持原值。改时间期间连续输入和跨页往返，分别核对请求与设置读回。[长模板提交失败](template-rejected.png)保留输入。恢复网络后提交 R85，写完前改为 R86。列表和数据库保存 R85，原输入框保留 R86 和焦点。首读失败可以重试，保存后刷新失败仍显示刚保存的版本。
- 在今日卡用键盘复制，对照[等待写入](today-pending-light.png)和[已写入](today-copied-light.png)，再读浏览器剪贴板。工作台遇到复制失败时，原有操作错误仍可见，分别核对[亮色](report-errors-light.png)和[暗色](report-errors-dark.png)。[后台变化](background-dark.png)不会清掉正在编辑的内容。
- 「工作台操作」「报告操作」「笔记操作」分别指向不同菜单。使用键盘从今日卡打开报告后，操作焦点回到报告菜单按钮。核对[空标题笔记](note-preview.png)的首行只显示一次，下一行作摘要。
- 键盘可以直接到达[笔记长菜单末项](menu-end-light.png)。切到[700 × 520 暗色窗口](menu-end-dark.png)，项目名、自动保存和菜单仍可用。[模板名很长](report-long-template.png)时，复制失败提示和正文同时可读。[待办菜单向上展开](todo-menu-bottom.png)，滚走原待办后按回车不会误删。
- 导出窗口会区分[正文相同的不同文件](same-files-dark.png)。[预览刷新中](preview-updating.png)或[刷新失败](preview-failed-light.png)时不能复制、下载或写入目录。[原件已删除](deleted-light.png)时要重新选择文件才能复制或下载。剪贴板不可用时，保留[可手动复制的完整原文](export-missing-light.png)。
- 把请求按钮滚到消息区下沿。[1500 × 900 亮色](history-edge-codex.png)和[1024 × 700 暗色](history-edge-default.png)中，「回到最新」都位于消息区外。按滚动时记录的原坐标点击，核对答复和历史结果。见 `assistant-permission-history.browser.spec.ts` 与 `shell-assistant-scroll.browser.spec.ts`。
- 有待处理提醒时，[1024 × 700 暗色](notice-default.png)可编辑原稿、打开加号菜单，[1440 × 700 亮色](notice-codex.png)可直接选侧栏里的任务。对照主页和工作台的提醒与内容边界，确认往返后草稿仍在。
- 三段独立 Electron 用例分别核对[原项目草稿与附件](draft-attachment-b.png)、[切页后回到原页](03-return-default-narrow.png)和[收工时的人工修订](evening-manual.png)。每段从独立的临时用户目录启动。模型回答由测试控制，真实模型取证另见上方报告章节。

浏览器回归见 `workbench-feedback.browser.spec.ts`、`workbench-editing.browser.spec.ts` 和 `workbench-handoff.browser.spec.ts`。桌面回归见 `continuity-development.electron.spec.ts`、`continuity-editing.electron.spec.ts` 和 `continuity-evening.electron.spec.ts`。
