# 连续工作验收图

对应[设计 59](../../59-work-continuity.md)。仅用测试数据。截图用于检查界面，写入结果由对应测试重新读取。

## 07、1A · 首条消息受理后继续输入

[主页亮色](composer-codex.png)与[侧栏暗色](composer-dracula.png)均为 1024 × 700。第一条已显示「已核对第一份」，输入框保留「再核对下一份」、第二份附件和重新勾选的技能。见 `assistant-environment-drafts.browser.spec.ts`，继续按 Enter 核对两次请求各自提交的附件 ID 和技能。
