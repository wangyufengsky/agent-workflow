---
name: message-normalizer
description: 批量转换示例报文并比较标准化字段，适合 Excel 逐行核对。
---

# 示例报文转换

在 Excel 里通过 `run_excel_script` 选择本 Skill 的 `normalize` 动作。逐单元格转换，用 `unit` 为 `cell` 的一个动作覆盖所有待比较的输入列。动作由本机的 Python 脚本批量调用 Java CLI，工具负责准备输入文件和按 ID 关联输出。不要单独调用脚本，也不要将原始单元格拼入提示词。

每个目标列在 `targets` 中列出它依赖的两个输入列。脚本通过 `ctx.result(动作ID,输入别名,原行号,列字母)` 取得结果。成功时 `value` 有两个字符串字段 `code` 和 `amount`，逐字段严格比较，保留响应码的前导零。用户要求标注缺值和转换失败后继续时，务必选择顶层 `onRowError` 为 `report`，并设置 `checks.requiredPerRow` 覆盖结果列。不能把异常算作一致。按原始行号写入副本并核对覆盖列。

处理全表时省略 `toRow`，方便换表复用。需要核对处理数量时，在 `checks.counts` 中写明输出 `columns` 和用户指定的 `labels`，例如 `{"columns":["E","F"],"labels":["一致","差异","缺失","转换失败"]}`。回执的 `counts` 是应用回读核验后的统计。只汇报实际返回的数量和状态，不得通过命令行、抛错或额外探测脚本查看受限工作簿。

这是合成数据示例。使用前需有 Python 3 和 Java 17 或更新版本。
