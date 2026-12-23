# Excel 报文转换示例

此示例用于验证模型生成脚本、Skill 执行和 Excel 回填。报文是合成的三段文本，例如 `000|00100|old`。响应码 `OK` 标准化为 `000`，其他三位代码保留前导零。金额按整数分规范化，第三段忽略。Java CLI 故意倒序返回，方便发现按行顺序拼接造成的错误。

## 生成可导入的 ZIP

开发环境安装项目依赖后，准备 Python 3、JDK 17 或更新版。确保应用运行时的 PATH 中能找到 `python3` 和 `java`。编译需要 `javac` 和 `jar`。在仓库根目录可直接运行下面的命令，仅生成示例包。

```sh
node --input-type=module -e "import {writeFile} from 'node:fs/promises'; import {javaExcelArchive} from './packages/server/test/helpers/excel-skill.ts'; await writeFile('message-normalizer.zip',await javaExcelArchive(),{flag:'wx'})"
```

完整验收可运行 `pnpm test:live live/excel-script.live.test.ts`。此命令需要可用的真实模型，会生成 `live/reports/excel-script/message-normalizer.zip`、`messages-input.xlsx`、`messages.xlsx` 以及换表复用、宽表 AC 与 BD 写 EF、文档任务批注修订和跨表汇总的结果。

## 手动试用

1. 在「我的 Skill」导入生成的 ZIP，检查 `SKILL.md`、`excel-actions.json`、`scripts/convert.py` 和 `lib/convert.jar`，保存为 `message-normalizer`。
2. 在对话里用 `/message-normalizer` 选中它，上传 `messages-input.xlsx`，模型可见范围选「仅表结构」。
3. 发送下面的需求。使用询问权限模式时，核对审批中的入口、动作、依赖、列范围和条数，只批准可信程序。

> 处理「报文」工作表，从第 2 行起，包含隐藏行，跳过四个输入都为空的行。使用选中的转换 Skill 调用 Java CLI，再把 A 和 C、B 和 D 分别按响应码与金额比较，结果填入原行 E、F。两项都相同标“一致”，否则标“差异”。一侧空白写“缺失”，格式错误写“转换失败”，继续处理其余行。另存为核对结果.xlsx，汇报两个结果列的各类数量，无需显示报文。

本例 263 行数据共 1,051 个非空待转换单元格，分两批处理。预期 E 列 210 个一致、52 个差异、1 个转换失败，F 列 196 个一致、66 个差异、1 个缺失。E5 和 F5 保留原值，E9 转换失败，F11 缺失。保存为模板后需同时选中转换 Skill。

## 接入已有 CLI

保留同一动作协议，把 Python 文件里的 `subprocess.run` 改成实际 CLI 调用并映射自己的结果字段。在清单中显式声明运行依赖及包内资源，在说明里列出字段类型、处理规则和失败条件。详见 [Excel 动作与脚本模板](../../../../../docs/41-skills.md#excel-动作与脚本模板)。示例不处理真实金融协议。
