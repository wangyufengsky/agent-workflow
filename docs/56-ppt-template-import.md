# 56 · 根据已有 PPTX 生成自定义 PPT 模板

**状态**　功能已实现并纳入自动化回归（2026-12-18，D240）。用户入口与兼容规则见 [23 · PPT 制作](23-ppt.md)，任务拆分见 [05](05-dev-plan.md#ppt-自定义模板导入)。本文记录约定的行为、接口、安全边界与验证覆盖。

## 1. 目标与范围

用户可以把一份已有的 16:9 `.pptx` 上传为自定义 PPT 模板。服务端从文件中提取主题调色板、参考字体名与选定幻灯片母版中的少量位图装饰，保存为可复用的模板外观。之后新建 PPT 时选择该模板，应用仍用现有十种内置版式生成可编辑页面。

功能边界如下。

- 默认模板仍是内置的浦发银行模板 `spdb_bank`。未选择其他内置主题或自定义模板的新 PPT 继续默认使用它。
- `DeckThemeId` 继续只有六个闭合值。自定义模板保存在独立的模板目录，使用 `templateId` 选择，不把任意名称或 ID 加入 `DeckThemeId`。
- 自定义模板决定调色板、字体名与母版装饰图。首版只套用现有十种内置版式，不复制任意母版坐标、动画或复杂图表布局。
- 原始 `.pptx` 只在服务端内存中解析，不保存到磁盘，不进入附件库，也不发送给模型。

## 2. 用户流程

### 2.1 新建 PPT

“做一份 PPT”页的“风格”区继续先列六套内置主题，随后列出已保存的自定义模板缩略图，并提供“添加已有 PPT 生成模板”的上传入口。文件选择器选择 `.pptx` 或对应的 OOXML 演示文稿 MIME，服务端最终只接受 `.pptx` 文件名与有效文件内容。

上传成功后，服务端返回新建的 `DeckTemplateDTO`。前端刷新模板目录并自动选中刚上传的模板，用户可以直接生成大纲。解析或保存失败时，页面显示对应错误，不创建 PPT，也不留下半成品模板。

每个自定义模板带删除按钮。确认删除只删除模板目录中的这一项。若用户正在新建页选中了它，界面回到默认浦发银行模板。

### 2.2 工作台切换

PPT 工作台页头的“风格”下拉框列出六套内置主题和当前仍存在的自定义模板。切换只改变已有页面的外观，不重新调用模型，不改变大纲、正文、讲稿或页数。

PPT 保存的是创建或切换当时的模板快照。即使用户后来删除了模板目录中的原模板，旧 PPT 仍使用快照显示、放映、打印和导出，页头也保留“模板名（已保存到这份 PPT）”的选项。其他 PPT 不能再用已删除的模板 ID 新建或切换，除非重新上传并生成新模板。

## 3. 数据模型与外观解析

### 3.1 模板目录 `deck_templates`

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | TEXT PK | 模板 ID，由服务端生成 |
| `name` | TEXT | 模板名称，来自上传文件名，最多 80 字符 |
| `palette` | TEXT(JSON) | 映射并校正后的十色 `SlidePalette` |
| `font_family` | TEXT NULL | 提取出的参考字体名，最多 80 字符；没有时为 NULL |
| `decorations` | TEXT(JSON) | `DeckTemplateDecorationDTO[]`，最多四项，含 PNG/JPEG data URL、1280×720 画布坐标与背景/前景层 |
| `created_at` | INTEGER | 创建时间，列表按它倒序 |

索引为 `(created_at)`。模板目录属于整个应用，不关联项目。最多保存 50 个自定义模板，删除后释放名额。

### 3.2 文稿快照 `decks.template`

`decks` 新增可空的 `template TEXT(JSON) NULL`。它保存不可变外观快照，内容为 `{ id, name, palette, fontFamily, decorations }`。`decks.theme` 继续保存六个闭合的 `DeckThemeId` 之一。使用自定义模板创建或切换时，`theme` 实际保存 `default`，有效外观始终由非空 `template` 覆盖。没有自定义快照且未指定内置主题时，新建文稿使用 `DEFAULT_DECK_THEME`，即 `spdb_bank`。

有效外观按以下顺序解析。

1. `template` 非空时，使用快照中的调色板、字体名与背景/前景装饰图。
2. `template` 为空时，使用 `theme` 对应的内置六套调色板与固定渲染规则。
3. 快照的 `id` 只用于识别来源。目录模板被删除或改名不会回查、重命名或改动旧文稿快照。

DTO 分为两种粒度。

- `DeckDTO.template` 为完整 `DeckTemplateSnapshotDTO`，含装饰图，供详情工作台、放映、打印与导出使用。
- `DeckSummaryDTO.template` 仅为 `DeckTemplateAppearanceDTO`，含 `id`、`name`、`palette`、`fontFamily`。列表响应不重复携带大图。
- 使用内置主题时，`DeckDTO.template` 与 `DeckSummaryDTO.template` 均为 `null`。

## 4. API 与失败语义

所有路径位于 `/api/v1` 下。模板目录的列表与删除是操作注册表中的只读与写入操作，不暴露给应用助手，也不进入命令面板。上传使用独立的原始二进制路由，不是 JSON 操作，不进入操作清单。

| 方法与路径 | 操作 | 请求与响应 |
| --- | --- | --- |
| `GET /deck-templates` | `deckTemplates.list` | 返回 `{ items: DeckTemplateDTO[] }`，按 `createdAt` 倒序，含装饰图，供新建页与工作台预览 |
| `POST /deck-templates` | 无 | 请求体为原始 PPTX 字节，`Content-Type: application/octet-stream`，请求头 `x-deck-template-name` 为 URL 编码的文件名。成功返回 201 与新建的 `DeckTemplateDTO` |
| `DELETE /deck-templates/:id` | `deckTemplates.delete` | 成功返回 204。ID 不存在返回 404 `DECK_TEMPLATE_NOT_FOUND`。只删除目录项 |

`POST /decks` 与 `PATCH /decks/:id` 增加 `templateId`。

- 创建时省略 `theme` 与 `templateId`，沿用 `DEFAULT_DECK_THEME`，即 `spdb_bank`。创建时只传 `theme`，使用对应内置主题。创建时传 `templateId`，把目录模板复制为文稿快照。
- 更新时传 `templateId`，切换到对应目录模板并存下新快照。传 `templateId: null`，清空自定义模板并回到默认浦发银行主题。传 `theme`，切换到指定内置主题并清空自定义模板快照。
- `theme` 与 `templateId` 同时提交属于请求冲突，拒绝为 `VALIDATION_FAILED`；更新请求同时提交 `templateId: null` 也属于冲突。`templateId` 不存在时返回 404 `DECK_TEMPLATE_NOT_FOUND`，不改变原 PPT。
- 没有提供 `theme` 或 `templateId` 的更新保持原外观。`decks.update` 只修改文稿标题或外观，不更改页面，也不调用 AI。

上传请求头 `x-deck-template-name` 缺失或 URL 编码非法时沿用 `VALIDATION_FAILED`（400）。模板名取文件名最后一段，先确认它以 `.pptx` 结尾，再去掉控制字符并裁剪到 80 个 UTF-16 单元。结果为空时使用 `自定义模板`。

新增错误码如下。

| 错误码 | HTTP | 触发条件 |
| --- | --- | --- |
| `DECK_TEMPLATE_NOT_FOUND` | 404 | 删除、创建或切换引用的自定义模板不存在或已删除 |
| `DECK_TEMPLATE_INVALID` | 400 | 文件不是有效的 16:9 `.pptx`，损坏、加密、为旧 `.ppt`、使用 ZIP64、ZIP 中央目录 CRC 不匹配、包含禁止的 XML 声明、必需关系断链或越界、不支持的母版图片格式或其他解析不合规 |
| `DECK_TEMPLATE_TOO_LARGE` | 413 | 压缩文件、真实解压总量、实际读取的单个 XML、去重后的母版装饰超过 4 张、单张母版装饰图或装饰图总量超过规定上限 |
| `DECK_TEMPLATE_LIMIT_REACHED` | 409 | 已保存 50 个自定义模板，继续上传被拒绝 |

上传校验失败不写入 `deck_templates`，不创建 PPT。列表、删除和上传都不发出新的 SSE 事件，前端在 mutation 成功后刷新模板查询。原有 `deck.updated` 只描述文稿变化。

## 5. 解析与安全检查

服务端在内存中读取上传字节并完成校验与提取，不把原始文件写入数据目录或临时持久文件，不创建附件记录，也不把原文、讲稿或图片发给模型。

### 5.1 格式与压缩包

- 只接受文件名以 `.pptx` 结尾且内容为有效 OOXML 演示文稿的文件。旧二进制 `.ppt`、损坏或加密文件、伪装扩展名的其他格式均返回 `DECK_TEMPLATE_INVALID`。未提供模板名请求头或其中 URL 编码非法为 `VALIDATION_FAILED`。
- 页面尺寸必须为 16:9。4:3 与其他比例拒绝为 `DECK_TEMPLATE_INVALID`。
- 拒绝 ZIP64、重复条目名、加密标记、不支持的压缩方式、异常本地文件头、ZIP 中央目录 CRC 与实际内容不符、无法解压或内容损坏的条目，以及绝对路径、盘符、反斜杠、控制字符、`..` 或经 URL 解码后越界的部件路径。上述问题返回 `DECK_TEMPLATE_INVALID`。压缩原文件不超过 20 MiB，所有条目解压后的总量不超过 200 MiB，实际读取的单个 XML 部件不超过 8 MiB。按真实解压字节判断，超过上限返回 `DECK_TEMPLATE_TOO_LARGE`，损坏、CRC 不匹配或无法解压仍为 `DECK_TEMPLATE_INVALID`。
- XML 只按合法 UTF-8 数据读取，拒绝 NUL 与控制字符。出现 `DOCTYPE`、实体声明或外部实体引用时拒绝，不解析、不展开，避免实体扩展与外部资源读取。
- 只读取模板提取所需的演示文稿、所选页、版式、母版、主题与关系部件。`slide → slideLayout` 和 `slideLayout → slideMaster` 按对应关系的类型唯一定位。必需关系缺失、重复、指向包外或外部目标时拒绝为 `DECK_TEMPLATE_INVALID`。未使用的超链接与外部关系不访问网络，也不保留。

### 5.2 提取内容的边界

允许提取的内容只有以下三类。

1. **调色板**：读取主题配色并映射到 `SlidePalette` 的十个字段 `bg`、`surface`、`ink`、`sub`、`accent`、`fill`、`onFill`、`line`、`codeBg`、`codeInk`。必需色槽 `dk1`、`lt1`、`accent1` 缺失或不是可识别的 RGB 配色时返回 `DECK_TEMPLATE_INVALID`；其余槽位可缺失并由基础色派生。结果均为不透明 `#rrggbb`，并校正 `ink` / `sub` / `accent` 在 `bg` 与 `surface` 上、`onFill` 在 `fill` 上、`codeInk` 在 `codeBg` 上的对比度至少为 4.5:1。
2. **字体名**：从主题字体方案保留一个参考字体名，优先正文东亚字体，其后为正文拉丁字体、标题东亚字体、标题拉丁字体。忽略 `+mj-` / `+mn-` 占位名并去除控制字符，最多 80 字符。没有可识别字体时为 `null`。应用只记录名称，不读取、不打包、不嵌入字体文件。本机或接收方缺少该字体时由浏览器或办公软件用系统字体替换。
3. **母版装饰图**：选定母版优先取首张幻灯片所用版式的母版，没有幻灯片时取演示文稿列出的第一位母版。只提取该母版 `spTree` 中直接放置的 PNG/JPEG 图片，以及母版背景 `blip`，不进入组合形状内部。每张有可用位置与尺寸的图片按 16:9 页面归一化到 1280×720 画布，保存为 data URL。背景 `blip` 固定为 `background` 层，其余直接图片覆盖大面积或接近整页时归为 `background` 层，小装饰归为 `foreground` 层。相同装饰去重后最多四张，出现第五张返回 `DECK_TEMPLATE_TOO_LARGE`。单张不超过 512 KiB，合计不超过 1 MiB，边长不超过 8192 且总像素不超过 16,777,216，超限返回 `DECK_TEMPLATE_TOO_LARGE`。出现 SVG、EMF 或 WMF 等不允许的图片格式或损坏的 PNG/JPEG 时返回 `DECK_TEMPLATE_INVALID`。

普通幻灯片图片、页面正文、表格、讲稿、批注、图表数据、动画时间线、宏、ActiveX、OLE 嵌入对象、外部模板与外部链接都不进入模板。布局页或普通页面里单独放置的装饰图不属于母版直接装饰，不会被复制。

## 6. 渲染、打印与导出

### 6.1 统一外观解析

列表卡片、新建页模板选项、工作台缩略图、当前页预览、协作预览、放映、打印与导出共用同一套外观解析规则：`template` 非空时取快照，否则取 `theme` 对应的内置主题。前端的调色板统一由 `deckPaletteOf({ theme, template })` 解析。详情完整快照提供调色板、字体名与装饰图；列表摘要 `DeckSummaryDTO.template` 只含 `id`、`name`、`palette`、`fontFamily`，不携带或绘制母版大图。

列表卡片使用摘要的调色板与字体名渲染首张缩略图。新建页模板选项、工作台缩略图、当前页预览、协作预览、放映、打印与导出使用完整快照，并向 `SlideView` 或导出器提供 `decorations`。装饰 `background` 位于内置版式正文下层，`foreground` 位于正文上层。正文仍按十种内置版式的固定结构排版。自定义模板不会启用浦发银行专用的 `.spdbBank` 几何、固定安全区或内嵌品牌素材，避免把浦发样式套到导入模板上。原有六套内置主题继续按各自分支渲染，默认浦发模板的视觉不变。

助手调用 `decks.get`、`decks.create`、`decks.update` 等开放操作时，合同中的 `assistantOutput` 投影会把 `template.decorations` 置为空数组，只保留模板 ID、名称、调色板与字体名；REST 响应和界面仍收到完整快照。这样母版图片不会进入 MCP 工具结果、确认记录、助手会话或下一轮模型请求。

提取出的自定义字体名在预览中作为普通文本的首选字体并保留系统回退；代码版式继续使用等宽字体栈。字体缺失、替换与换行差异属于显示环境差异，模板不携带字体数据。

### 6.2 打印与 PDF

打印视图渲染每个已制作页面，等待 `document.fonts.ready`，以及 `img[data-spdb-asset]` 和 `img[data-deck-asset]` 全部加载并解码成功后再允许打印。任一装饰图加载或解码失败，或 PPT 读取失败，向 Electron main 报告 `printSettled({ ok: false, error })`，不让缺图页面进入 PDF。成功时仍由同一打印视图输出矢量文字与 1280×720 页面。

### 6.3 PowerPoint 导出

导出使用快照调色板、字体名与母版装饰图。`background` 装饰放入自定义母版，`foreground` 装饰在每页的正文和原生对象之后按幻灯片顺序追加，使前景图保持在原生内容之上。重复的装饰图共享同一个媒体部件。标题、正文、表格、流程、数字和其他形状继续由 `pptxgenjs` 写成 PowerPoint 原生可编辑对象，讲稿写入备注页；代码块保持 Consolas。没有自定义装饰时不为装饰增加图片媒体。

PowerPoint 文件只写入字体名，不嵌入字体文件。接收方缺少字体时由 PowerPoint、Keynote 或 WPS 替换，换行可能略有差异。要在本机保持与预览像素一致，使用 PDF。

## 7. 失败与删除语义

- 上传失败时不保存任何目录模板。超出数量上限时返回 `DECK_TEMPLATE_LIMIT_REACHED`，不解析或覆盖已有模板。
- 删除目录模板成功即释放一个名额。已有 PPT 的 `decks.template` 是独立快照，不随目录删除而清空或改变。
- 删除正在工作台使用的目录模板后，当前 PPT 继续使用快照。工作台页头显示保存在此 PPT 中的旧名称。切换到任意外观或新建其他 PPT 时，不能再引用该模板 ID。
- 更新为内置主题或 `templateId: null` 会丢弃当前自定义快照。回到默认后有效外观为 `spdb_bank`。旧 PPT 的已保存数据在显式切换前保持不变。
- 删除 PPT 只删除该文稿及其页面、资料和工作记录，不删除目录模板。目录模板也不引用项目，删除项目不影响它。

## 8. 验证范围与结果

以下按测试文件列出自动覆盖范围。自定义模板的桌面 PDF、工作台预览与 PowerPoint 真实导出专项已并入 `e2e/ppt-export.electron.spec.ts`，不再单列发布前待办。

| 层 | 当前文件与覆盖 |
| --- | --- |
| 共享契约单元 | `packages/shared/src/contracts/api/decks.test.ts`：默认仍为 `spdb_bank` 且 `DeckThemeId` 保持六项。创建与更新请求接受 `templateId`、更新接受 `templateId: null`。模板快照接受不透明调色板、PNG 装饰与画布内坐标，并拒绝 SVG 和越界坐标 |
| 模板解析单元 | `packages/server/src/modules/decks/ppt-template.parser.test.ts`：主题色解析、必需色槽校验、十色不透明输出与文字/填充/代码至少 4.5:1 对比度。字体优先序、占位名过滤与长度限制。文件名规范化。按 `.rels` 定位母版、无幻灯片时回退、16:9 容差与 4:3 拒绝。损坏、加密、旧 `.ppt`、ZIP64、CRC 不匹配、路径穿越、重复部件、不支持的压缩、损坏 XML、禁止的 `DOCTYPE`/实体、缺失/错误/外部/越界关系。压缩原件、真实解压总量、单 XML 的实际字节上限，含中央目录低报大小。装饰图提取、裁剪、去重与分层，忽略组合内图片和普通 slide 图片关系，拒绝 SVG/EMF/WMF、损坏 PNG/JPEG、断链与外部媒体关系，并校验数量、单张和总量上限 |
| 模板服务集成 | `packages/server/src/modules/decks/deck-templates.int.test.ts`：原始二进制上传返回 201 与模板，列表按创建时间倒序，超过 Fastify 默认限制但未超过模板上限的文件可上传。非法后缀、非 16:9、SVG、单图或原件超限、缺名称头与未认证请求返回约定错误且不写目录。第 51 个模板返回 409，删除后释放名额并可按时间列出。上传不写 `.pptx` 或原始字节，附件表为 0，FakeOpencode 无会话与提示。重复删除返回 404。创建省略外观默认浦发，传 `templateId` 保存快照，列表摘要不带 `decorations`，只改标题保留外观，更新可在内置主题与模板间切换，`templateId: null` 回到默认浦发，`theme` 与 `templateId` 同时提交被拒，引用不存在或已删除模板返回 404 且不改原稿。目录删除后旧稿及其摘要仍保留快照 |
| 前端导出单元 | `apps/web/src/features/ppt/export/pptx.test.ts`：内置浦发与旧主题回归。自定义模板把调色板和字体名写入预览所依据的原生对象，`background` 装饰进入自定义母版，`foreground` 在每页正文和原生对象之后追加，重复媒体共享部件。标题、正文、表格、形状与代码块保持原生，自定义字体与代码 `Consolas` 并存。无装饰模板保留底色和字体且不增加图片媒体 |
| 打印资源单元 | `apps/web/src/features/ppt/print-assets.test.ts`：等待尚未加载的图片并解码，已加载图片直接解码，加载失败与解码失败均显式拒绝。打印页用这套公共实现处理 `img[data-spdb-asset]` 与 `img[data-deck-asset]` |
| 浏览器 E2E | `e2e/ppt.browser.spec.ts` 的 J20b：无效上传显示错误且不改目录，有效上传后自动选中并在模板卡片渲染背景/前景装饰、调色板和字体。新建文稿后快照写入详情，刷新仍保留外观。在内置主题与已保存模板间切换，预览按背景、正文、前景的层次绘制。导出 PPTX 读回原生文字、表格、字体、背景/前景装饰和两个共享媒体部件，讲稿仍在备注页。打印视图渲染每页装饰并等待图片解码。在新页面删除选中模板后回到默认浦发，原文稿继续显示已保存快照及保存态选项。J20 继续覆盖内置浦发与旧主题回归 |
| Electron 桌面专项 | `e2e/ppt-export.electron.spec.ts`：真实打包应用内验证旧 `claude_code`、默认 `spdb_bank` 与自定义模板稿件的 PDF 导出及不存在文稿的错误返回。自定义模板 PDF 为 5 页，两个装饰图片对象被每页同时引用；打印视图按 1280×720 CSS 像素渲染。工作台预览确认模板 ID、背景/前景装饰与风格选项；点击“导出 PowerPoint”并经真实保存对话框写盘。读回 PPTX 核对一套共享母版、命名版式、背景与前景装饰分层、每页前景图片位于正文和原生对象之后、调色板与字体、原生文本/表格/形状、讲稿备注，以及 PNG/JPEG 两个媒体部件去重。无需模型或外部服务 |

实现遵循单一来源与最小扩展。模板外观只在共享契约定义一次，服务端存快照，前端预览、打印与导出消费同一结构。`DeckThemeId` 保持闭合，自定义模板不改应用主题与旧稿字段，安全解析限制在独立模块。
