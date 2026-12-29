# 63 · 本地文件引用与大文件支持

**A 已实现 · B 待开发**　基线 v2.0.21　[开发与验收计划](plan.md) · [统一附件](../30-attachments.md) · [会话文件卡片](../60-conversation-cards.md) · [SSH 工作台](../62/README.md)

用户在 AW 桌面端选中或拖入本机文件，**文件再大也能加到对话里**。小文档仍可直接阅读。大日志按需读取，安装包可以直接交给 SSH 上传。用户只做一次选择，AW 自动决定如何处理，无需先压缩、拆分或复制到工作区。

## 1. 用一条请求说明体验

> 查一下这份日志里昨晚第一次发布失败的原因。把旁边的安装包传到 SIT，执行检查，再把报告带回来。

| 阶段 | 用户看见什么 | 实际发生什么 |
|---|---|---|
| 拖入 | `application.log · 2.3 GB · 本地文件` 和 `trade-api.jar · 86 MB · 本地文件` | AW 登记两个文件的位置和基本信息，两张卡立即可用，无需等待数 GB 的上传 |
| 发送 | 两张卡随消息发送，仍可继续输入 | 沿用 `attachmentIds`。模型先得到附件标识、名称、大小和可用操作 |
| 查日志 | 可以查看 AI 读了哪段日志或执行了什么本机分析命令 | 读少量文本用现有附件工具。查整晚的错误由本机工具筛选，模型只处理命中片段 |
| 传安装包 | 首次实际远端操作自动展开 SIT 侧栏，显示来源、目标和已传字节 | [62](../62/README.md) 取已选附件的原文件流，经 SFTP 写入，JAR 字节不经过模型 |
| 收报告 | 对话出现一张可打开的报告卡 | 远端下载按 [62 的下载约定](../62/README.md#52-文件传输) 落入会话文件区 |

先单独交付本地文件能力。即使用户从未配置服务器，也可以在普通对话、开发对话、任务、需求计划及「再改改」中使用同一附件入口。

## 2. 哪些文件保留快照，哪些直接引用

现有[大小常量](../../packages/shared/src/constants/limits.ts)对文本、图片、JFR 采用 5 MiB，对 Word / Excel 采用 20 MiB。50 MiB 是初始化 Git 的大文件提醒。[草稿](../../apps/web/src/features/attachments/use-attachment-draft.ts)会提前拒绝超限文件，[上传服务](../../packages/server/src/modules/attachments/attachments.service.ts)会合并请求中的全部字节，生成提示词和读取文本页时又会读取整份文字。把数字调大无法解决大文件的内存和等待问题。

| 用户添加的材料 | 自动处理 | 之后读取的版本 |
|---|---|---|
| 现有解析范围内的文本、PNG / JPEG、JFR、Word、Excel | 沿用原有附件快照、预览、正文摘录、视觉输入和表格工具 | 添加时的内容 |
| 超出相应处理范围的本机文件，包括大文本、大图、大表格 | **本地文件引用**。按路径定位，不生成全文、缩略图或工作簿副本 | 每次打开时该路径上的内容 |
| JAR、ZIP、PDF 等通用附件无法解析的本机文件，任意大小 | **本地文件引用**。可定位、按格式用本地工具处理、按原字节传输 | 同上 |
| 截图、纯剪贴板图片、浏览器模式中没有本机路径的 `File` | 沿用现有字节上传和大小限制。超限时提示保存到本机后从桌面端添加 | 添加时的内容 |
| 项目文件、工作区引用、选区、知识答案、对话产物及已有受限表格 | 保持 [30](../30-attachments.md)、[39](../39-office-files.md)、[60](../60-conversation-cards.md) 各自的版本、范围和可见性规则 | 原规则决定 |

**大小决定处理方式。** 本地引用没有单文件字节上限，也没有扩展名白名单。一次输入仍共用现有 10 个资料名额。原上传、解压、工作簿单元格和模型上下文预算继续约束各自的处理步骤。添加成功仅表示可以引用该文件，卡片不能把尚未解析的表格显示成「已读表」。

## 3. 前端与桌面入口

### 3.1 一条添加链路

1. 继续用 [AttachmentBar](../../apps/web/src/features/attachments/attachment-bar.tsx) 的文件选择、拖放、粘贴和 `useAttachmentDraft.addFiles`。保留普通粘贴文字与应用内部拖放的现有分流。
2. 在 [AwBridge](../../packages/shared/src/contracts/bridge.ts) 与 [preload](../../apps/desktop/src/preload/index.ts) 增加一个只接收 `File` 的方法，调用项目所用 Electron 的 `webUtils.getPathForFile`。有实际路径时，桌面入口只把路径交给本机附件服务。无路径时才走原 `uploadAttachment(file)`。不从文件名、普通粘贴文字或浏览器的虚拟地址推算路径。
3. 复用草稿的 `track`、移除、待提交状态、发送失败保留和按会话保存。现有前端字节限制只检查无路径上传。先决定走哪条链路，再读小图预览，大图不触发 `readAsDataURL`。本地登记期间显示「正在添加」，不显示上传百分比。
4. 成功后统一得到 `AttachmentDTO`。输入框继续提交同一组 ID，发送、排队、任务交接无需另外携带路径数组。普通用户无需在「复制」与「引用」之间做选择。

### 3.2 卡片与操作

复用[草稿卡](../../apps/web/src/features/attachments/attachment-bar.tsx)、[已发卡](../../apps/web/src/features/attachments/sent-attachments.tsx)和[附件预览](../../apps/web/src/features/attachments/attachment-preview.tsx)。本地引用增加「本地文件」标识，大小为添加时的记录。同名文件分别展示。

- **草稿**直接使用选择时已有的路径，保存在当前草稿中。发送仍只提交 ID。
- **已发卡**从消息摘要显示文件名、大小和来源。仅在用户悬停、键盘聚焦或点击该卡时按 ID 查询本机位置，沿用 [`attachmentQuery`](../../apps/web/src/features/attachments/attachments.api.ts) 缓存。渲染历史列表无需逐卡请求。路径元数据可以缓存，重新打开预览时重新读内容。
- [现有消息记录](../../packages/server/src/modules/assistant/assistant.service.ts)只保存附件的 `id`、`name`。[消息契约](../../packages/shared/src/contracts/api/attempts.ts)和写入端为本地引用补充可选的 `source`、`sizeBytes`、`format`，兼容旧消息。本地大图按原件卡显示，避免根据文件名自动拉取整图。

| 操作 | 界面行为 |
|---|---|
| 点卡片 | 打开预览，显示「按当前位置读取，原文件改动后内容会更新」。文本只读一页，可继续读取。二进制展示名称、位置、大小和可用操作 |
| 在文件管理器中显示 | 复用 `revealInFinder` 定位原件，用户可在系统中打开。保持 [openPath](../../apps/desktop/src/main/index.ts) 现有的产物打开范围 |
| 原文件已移动、删除或不可读 | 在本次预览或工具调用处显示原因和「重新选择」。草稿可替换此卡，已发送消息保留旧记录，重新选择作为新附件加入当前草稿 |
| 移除草稿、删除对话或任务 | 按原附件生命周期移除引用。用户磁盘上的文件始终保留 |

历史消息上的名称和大小描述添加时的文件。重新打开本地预览时从第一页读取。首版不监听磁盘、不追踪文件改名、不计算全文件哈希。

## 4. 后端只扩展附件模块

### 4.1 登记与选择处理方式

在[附件操作清单](../../packages/shared/src/operations/attachments.ts)增加桌面界面操作 `attachments.addLocalFile`，建议为 `POST /attachments/local-file`，入参为用户选中的本机路径，返回已有附件 DTO。沿用附件操作的认证、`Write`、`assistant: false` 和 `palette: false`。只在桌面端使用，模型工具不能通过传入任意路径登记文件。

由 [AttachmentsService](../../packages/server/src/modules/attachments/attachments.service.ts) 统一决定处理方式。

1. 通过本机文件系统解析用户选中的单个普通文件，取实际名称、规范路径和大小。目录、无效路径或无读取权限沿用 `ATTACHMENT_SOURCE_INVALID`。本次选择范围止于该文件，父目录和相邻文件不随之加入。
2. **先看大小。** 沿用已有 Office 候选文件名判断和共享常量。Word / Excel 候选超过 `OFFICE_ATTACHMENT_BYTES_MAX`、其他文件超过 `ATTACHMENT_BYTES_MAX`，只登记元数据。大小判断在读取内容、生成缩略图和启动解析器之前完成。
3. **小文件共用现有识别逻辑。** 将上传服务中的格式识别与保存分开，识别结果直接决定快照或本地引用。明确用于传输的 JAR、ZIP 可直接引用。其余候选复用现有图片和 JFR 签名、[Office 识别](../../packages/server/src/modules/office/office.detect.ts)及文本解码。Word、Excel 和普通 ZIP 可能具有相同文件头，继续用现有 ZIP 目录与内容类型区分。普通二进制、未支持格式直接记录为「未解析」，不靠试上传失败来分流，也不再写一套文件头识别器。只有解析中才发现的 Office 解压量或单元格超限才切换为原件引用。真正的解析异常和读盘失败保留原错误。无路径上传保持已有格式与大小校验。
4. 只登记最终选中的一种结果。快照继续由现有保存逻辑写入原件和派生文件。本地引用只插入元数据，不创建 `attachments/<id>/original`，不把输入放进会话产物目录。

### 4.2 数据与生命周期

建议复用 [attachments 与 attachment_refs](../../packages/server/src/modules/attachments/attachments.table.ts)。本节的字段和操作已随 A 实现。

| 项目 | 本地引用的约定 |
|---|---|
| `source`、`format` | 在[附件枚举](../../packages/shared/src/enums/attachment.ts)增加 `local_file` 和表示未解析原件的 `raw`。避免把大图当已上传图片、大表当已解析工作簿 |
| `id / name / sizeBytes / createdAt` | 和原附件一致。独立选择即独立 ID，同名不同目录可以共存 |
| `origin` | 复用现有 JSON 列。按 `source` 解析本地记录 `{ localPath }`，真实路径只由附件模块保存。原项目相对路径与知识来源保持现有结构 |
| 通用摘要 | [AttachmentDTO](../../packages/shared/src/contracts/api/attachments.ts) 中本地引用的 `origin`、`meta` 均为 `null`。[仓储](../../packages/server/src/modules/attachments/attachments.repo.ts)读取时区分位置与摘要。[任务](../../packages/shared/src/contracts/api/tasks.ts)和[需求计划](../../packages/shared/src/contracts/api/initiatives.ts)详情也会进入助手工具结果，默认只带摘要 |
| 界面详情 | 仅将 `attachments.get` 的输出在现有 `attachmentSchema` 上扩展可选 `localPath`。沿用界面专用操作，不让列表、通用 `get(id)`、消息流和提示词默认携带本机路径 |
| 绑定与回收 | 沿用 `assertBindable`、`bind`、`release`、孤儿清理及现有所有者，不新增表或迁移旧附件。回收只针对附件记录和 AW 自己的附件目录，不能对 `localPath` 执行删除 |

**来源判定。** 按具体 `source` 或 `origin.kind` 区分本地文件、项目快照、知识答案与规范证据。现有 `assertBindable`、[首页知识资料](../../apps/web/src/features/home/home.page.tsx)和预览组件中依靠「含有 kind」判断知识来源的地方改用明确来源。保留项目范围校验，本地文件可正常加入项目对话。

发送、转交任务或引用到需求计划时，沿用现有可见性和所有者规则，复用同一 ID。未发草稿的 ID 不自动出现在其他会话中。应用重启后，已发送的引用从 SQLite 恢复，打开时再访问文件。旧附件仍取原快照。

### 4.3 读取与传输共用一个文件来源

在附件服务内增加按 ID 取得可读原件的方法，供分段读取和服务器上传使用。调用方先沿用原来的会话或任务归属检查。附件服务沿用现有可见性判断，按来源返回名称、可读位置和本次打开的大小。快照指向 AW 保存的原件，本地引用指向已登记的文件。真正使用时才打开，文件缺失的错误只影响这次操作。

- 登记时解析并保存用户选中文件的规范路径，后续按该位置打开可读的普通文件。同一位置的文件更新后，下次打开读取新内容。复用已有路径范围检查，无需记录软链接变化或比较历史目标。
- 读取一页就只打开所需区域，上传按流消费，完成、取消或失败都释放文件句柄。对快照沿用已有原件位置，包括 JFR 的专用原件。预览文本、转换出的 Markdown 和表格摘要不能充当上传内容。
- 在 `promptSection()` 生成正文前处理本地引用，`content()` 只服务快照。`originalPath()` 按来源取原件，避免拼出不存在的 `attachments/<id>/original`。现有 Office 编辑、图像分析与工作簿解析入口仍校验各自支持的格式。受限表格沿用原有可见范围和专用脚本入口，不能经通用读取、路径返回或 SSH 上传取得受限原件。

## 5. AI 如何实际使用

### 5.1 默认只发引用

在[附件提示词](../../packages/builtin/prompts/attachments.md)生成正文前分流。本地引用显示 ID、文件名、登记大小、来源和使用方式，不调用整文件 `textOf`，不注入图片或附件全文，不挤占小文档正文预算。示例使用虚构数据。

```xml
<attachment attachment_id="log-1" name="application.log" source="local_file" size_bytes="2300000000" />
<attachment attachment_id="pkg-2" name="trade-api.jar" source="local_file" size_bytes="86000000" />
```

正文说明「文件内容按需读取，位置指向当前版本」。普通对话和任务仍分别通过[助手工具](../../packages/server/src/modules/assistant/assistant.helpers.ts)和[执行工具](../../packages/server/src/modules/mcp/tools/attachment.tool.ts)访问自己的附件，沿用原角色与工具范围。

### 5.2 扩展现有 read_attachment

保留[现有输入](../../packages/shared/src/contracts/mcp/read-attachment.ts)的 `attachment_id`、`cursor`，可选 `mode` 默认为 `text`。只为确实需要本机脚本的场景增加 `path`。工具不接受调用方自填的磁盘路径。

| 请求 | 结果 |
|---|---|
| 原有快照，默认读取 | 原字符游标、`total_chars` 和 `next_cursor` 原样保留 |
| 本地文本，默认读取 | 从 0 或上次返回的游标读取，返回 `text`、`next_cursor`、`total_bytes`，`total_chars: null`。本地游标为下一段起始字节位置，结尾返回 `null` |
| 本地引用，`mode: "path"` | 按已有附件范围返回该文件的本机路径、名称和当前大小，供能执行本机工具的角色按需使用。只有发起本次请求才向模型返回路径 |
| 二进制请求文本 | 沿用 `ATTACHMENT_INVALID_TYPE`，提示可用本地工具或直接传输。无需为上传先试读一次 |

**返回契约。** 在 `readAttachmentOutputSchema` 使用联合类型。旧文本页字段和数值型 `total_chars` 不变。本地文本页保留 `attachment_id / name / text / next_cursor`，以 `total_chars: null` 和 `total_bytes` 标识。路径结果单独返回 `{ mode: "path", attachment_id, name, path, total_bytes }`。无需让旧调用方处理一组可选字段。

**本地分页。** 首版按 UTF-8 异步读有界字节块，沿用 `ATTACHMENT_READ_MAX_CHARS`。非文件尾若遇到未读完的字符，最多留出末尾 3 个字节从下一页重读。按实际返回文本消费的字节数推进游标，不切开中文或 emoji。当前页有非法编码、NUL 或文件末尾确实残缺时按不支持文本处理。无需扫描全文，调用方把游标原样传回。

**调用点。** 两个 MCP 入口传递实际模式和游标，等待异步读页。[文档处理员](../../packages/server/src/modules/document-processor/index.ts)只等待文本页，保持摘要与续读。[需求计划](../../packages/server/src/modules/initiatives/initiatives.service.ts)的 `assertAttachment` 只校验归属，沿用执行工具读页，不扩大异步改动范围。

界面参照已有的 `attachments.previewSheet`，在同一清单加只读的 `attachments.previewText`，传入 ID 和游标，调用相同的读页方法。原 `/content` 保持只服务快照。草稿预览不要求先发送给 AI。

### 5.3 搜索、脚本与格式能力

- **日志。** 看开头或继续读几段用 `read_attachment`。查几 GB 的日志、统计匹配数或读取尾部时，按需取得路径，复用已有本机搜索和脚本能力，模型拿到筛选后的结果。无需逐页向模型发送整份日志。
- **大表和压缩包。** 可在现有环境用本地脚本按行处理或列出归档目录。沿用当前角色、命令和目录权限，拿到路径不改变这些权限。缺少运行环境或当前角色不可执行时，如实告知可用操作。无需另建脚本执行器或自动安装依赖。
- **Excel。** [现有 Excel 脚本](../../packages/server/src/modules/excel/excel.plan.ts)会准备输入副本并检查 Office 大小。首版不把超限引用自动交给它。未解析的大表卡片明确写「本地原件，可用本机工具处理」，不提供依赖解析结果的读表按钮。已有「仅表结构」「表结构和首行表头」资料继续走原有受限流程。
- **安装包。** 直接将 `attachment_id` 传给 `ssh_upload`。模型无需先获取本机路径或读取二进制。

## 6. 与 62 的分工

| 63 · 附件 | 62 · SSH |
|---|---|
| 处理桌面选择、登记、卡片、引用归属、原件读取和释放 | 处理目标服务器、审批、传输进度、远程覆盖与取消 |
| 为已选附件提供实际文件来源。独立的手动上传也可直接用同一定位逻辑取得原件 | 对话上传按 ID 取流。个人工作台手动上传无需创建一条虚构的对话消息 |
| 复用原附件所有者与清理机制 | 下载用 `newFile()`、已有会话文件登记和文件卡片。下载不自动再导入一次附件库 |

63 不依赖 SSH。62 的连接和命令执行可以独立开发，文件上传接入 63 已有能力。首版不做目录授权、文件同步、全盘索引、独立文件中心、分片上传服务或断点续传。
