# 连续工作验收图

对应[设计 59](../../59-work-continuity.md)。仅用测试数据。截图用于检查界面，写入结果由对应测试重新读取。

## 07、1A · 首条消息受理后继续输入

[主页亮色](composer-codex.png)与[侧栏暗色](composer-dracula.png)均为 1024 × 700。第一条已显示「已核对第一份」，输入框保留「再核对下一份」、第二份附件和重新勾选的技能。见 `assistant-environment-drafts.browser.spec.ts`，继续按 Enter 核对两次请求各自提交的附件 ID 和技能。

## 02、03、04、2A · 编辑与保存

- PPT [亮色](review-codex.png)与[暗色](review-default.png)显示同页外部修改后的新值与本地输入。见 `workspace-results.browser.spec.ts`。核对保存请求不含未动的要点和讲稿，切页后用原页 ID 重读。
- [空标题笔记](note-light.png)保留正文、标签和归属。[报告](report-dark.png)保留写入失败的正文，定稿必须等该记录保存成功。两图均为 1024 × 700。
- [工作志](journal-conflict-narrow.png)在 920 × 700 的窗口内并列显示本地输入和外部追加的两条同文记录。见 `workbench-editing.browser.spec.ts`，另覆盖键盘保存、切页、外部定稿与退回草稿。
