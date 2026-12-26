# 连续工作验收图

对应[设计 59](../../59-work-continuity.md)。仅用测试数据。截图用于检查界面，写入结果由对应测试重新读取。

## 07、1A · 首条消息受理后继续输入

[主页亮色](composer-codex.png)与[侧栏暗色](composer-dracula.png)均为 1024 × 700。第一条已显示「已核对第一份」，输入框保留「再核对下一份」、第二份附件和重新勾选的技能。见 `assistant-environment-drafts.browser.spec.ts`，继续按 Enter 核对两次请求各自提交的附件 ID 和技能。

## 02、03、04、2A · 编辑与保存

- PPT [亮色](review-codex.png)与[暗色](review-default.png)显示同页外部修改后的新值与本地输入。见 `workspace-results.browser.spec.ts`。核对保存请求不含未动的要点和讲稿，切页后用原页 ID 重读。
- [空标题笔记](note-light.png)保留正文、标签和归属。[报告](report-dark.png)保留写入失败的正文，定稿必须等该记录保存成功。两图均为 1024 × 700。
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
- [工作台检索](workbench-results.png)逐条列出同词的工作志和报告。[顺延待办](todo-moved.png)按原 ID 在新日期获得焦点。[原幻灯片已删](deleted-slide.png)时保留返回路径。

见 `assistant-workspace-activity.browser.spec.ts`、`collaboration-materials.browser.spec.ts`、`workspace-results.browser.spec.ts` 和 `unified-navigation.browser.spec.ts`。命令面板在 1024 × 700 窗口等待迟到的 12 条会话命中，确认高亮笔记仍可见，回车打开该笔记。
