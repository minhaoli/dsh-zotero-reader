# dsh-zotero-reader — Zotero 伴读

**中文** | [English](README.en.md) | [GitHub](https://github.com/minhaoli/dsh-zotero-reader) | [npm](https://www.npmjs.com/package/dsh-zotero-reader)

图文插件介绍（独立成篇，含截图）：[插件介绍与图文使用指南](docs/INTRO.zh.md) · [Illustrated introduction](docs/INTRO.md)

在 DSH 里直接读你 Zotero 库里的 PDF——右侧栏看原文，问答带可点页码，划词翻译或解释，高亮与批注还能写回 Zotero。多数人零配置就能用：本机装有 Zotero 桌面版且文献库在默认位置、DSH 已有可用模型即可。

![PDF 阅读器：顶部一行工具栏（返回跳转前的位置、翻页、缩放、刷新、便签、配色、MinerU、目录、批注、查找、主题），下方为论文正文页面](https://raw.githubusercontent.com/minhaoli/dsh-zotero-reader/main/docs/images/reader.png)

## 解决什么问题

在 DSH 里做研究时，文献都在 Zotero 里，但读的时候要在两个应用之间来回切：想引用某段话，得手动记页码；想知道某篇讲了什么，得先自己翻一遍；在 Zotero 里划过的高亮，在别处读时又看不到。

这个插件让 AI 能直接读你 Zotero 库里的 PDF，并把内容按页对上：

- 让 AI 搜你的 Zotero 库，它返回的每篇都带 `itemKey`，在回答里写成 `zotero://<key>` 就能点开读
- 右侧栏打开 PDF，问答时能精确引用「第 N 页」，点页码跳回原文并高亮
- 大纲从 PDF 文本层按字号提取，章节结构原样呈现
- 在 PDF 里划词可以翻译、解释，或写回 Zotero 变成高亮、下划线与批注

## 功能

| 功能 | 说明 |
|---|---|
| 文献检索工具 | 32 个 `zotero_*` 工具：本地检索、本次已读检索、全文与图片、批注、云端元数据写入、导出与引用、语义检索/索引、学术图谱与元数据导入；旧 `search_zotero_library` / `read_zotero_paper` / `ask_zotero_paper` 已迁移，见下文「文献工具」 |
| 右侧栏阅读器 | pdf.js 渲染，支持缩放、跳页、连续滚动 |
| 文献库浏览 | 按 Zotero 专题树分组，可搜索、排序、刷新；另有「Zotero PDF」「本次已读」两个视图 |
| 带页码问答 | 片段来自文本层，页码即真实页码；回答里的页码可点击跳转 |
| 大纲 | 按字号判标题层级（比按行长/词表可靠），一键跳到章节 |
| 划词动作 | 翻译 / 解释 / 询问 / 高亮 / 下划线 / 便签 |
| 批注互通 | 读取并显示 Zotero 已有批注；划词可写回 Zotero |
| 多 PDF 并行 | 每篇单独一个右栏 tab，页码/缩放各自独立 |
| MinerU（可选） | 扫描件或公式乱码时用它重解析，默认关闭 |
| 语义检索与索引 | 可选；支持迁移旧 Zoteus 向量、设置页确认首次构建、后台增量更新与自建索引状态 |

## 界面与使用说明

右侧栏打开「Zotero」标签后，顶部有三个 tab：**全部文献库 / Zotero PDF / 本次已读**。下面分三块介绍界面上的按钮和控件：文献库、PDF 阅读器工具栏、本次已读。

> 下面的界面截图拍摄于旧版，第三个标签当时名为「本次搜索」；现在已改为「本次已读」，功能范围也以本文为准。

### 文献库（全部文献库）

想知道 Zotero 里有哪些能读的 PDF、按专题快速找或排序时看这里。「全部文献库」是打开后的默认视图。

![文献库：顶部是「全部文献库」「Zotero PDF」「本次搜索」三个 tab；搜索框右侧有排序 ⇅ 与刷新 ⟳ 两个图标；下方显示「共 596 篇有 PDF」，并按 Zotero 专题分组列出各专题的篇数](https://raw.githubusercontent.com/minhaoli/dsh-zotero-reader/main/docs/images/library.png)

**顶部三个 tab**

- **全部文献库**：按 Zotero 专题树浏览库中所有带 PDF 的文献；搜索、排序、刷新都在这一栏（本节以下也主要讲这一栏）。
- **Zotero PDF**：汇总这次会话里打开过的 PDF。点某个标题切换过去，点标题上的 ✕ 关闭该篇；一篇都没打开过时会提示「还没有打开任何 PDF。到「Zotero」栏里点一篇，它就会出现在这里。」
- **本次已读**：只看当前对话里实际读过的文献，见下文「本次已读」。

**搜索框：按关键词筛文献**

- 可搜 **标题、作者、期刊**（发表刊物），也能搜文献所属的**专题名**。
- 输入即筛：停止输入约 260ms 后自动按关键词过滤列表，不用按回车；输入多个关键词时，全部命中的文献才显示。
- 没有匹配时显示「没有匹配的文献」；清空关键词回到完整列表。搜索框只在「全部文献库」里。

**排序图标 `⇅`：换个顺序看列表**

- 它紧挨搜索框右侧、在刷新按钮 `⟳` 左边。点开是一个下拉菜单，可按 **标题 / 作者 / 年份 / 期刊 / 添加时间** 排序。
- 默认不排序，保持 Zotero 的原始顺序（最近修改的在前）。
- 点当前已选的字段，会在升序 `↑` 和降序 `↓` 之间切换（例如先按年份从旧到新 `↑`，再点一次变成从新到旧 `↓`）；选中字段的行尾会显示当前箭头。点菜单里的其他字段则改按该字段排序，方向沿用当前的升/降选择（第一次选字段时为升序）。
- 选过字段后，菜单底部会出现「清除排序」，点它回到默认顺序。
- 排序只改变显示顺序，不会改动 Zotero 里的数据；选择会保存在本机，下次打开沿用。
- **添加时间**：这篇文献被加入 Zotero 文献库的时间（Zotero 条目里的 Date Added），不是发表年份。按它降序可以看最近收录的文献；旧数据或没有这个时间的条目排在最后。

**刷新按钮 `⟳`：重新读取 Zotero 文献库**

- 在 Zotero 里新加了文献，或改过题名、作者、期刊等元数据后，点 `⟳` 让右侧栏重新读取文献库，列表与专题分组随之更新（仍按当前关键词筛选）。
- 它和阅读器工具栏里的 `⟳` 不是一回事：这里的刷新读的是 Zotero 库，阅读器里的刷新只重新加载当前那篇 PDF。

**专题分组与文献条目**

- 列表按你在 Zotero 里建的专题树分组，子专题按层级缩进；没有归入任何专题的文献放在「未分类」里。
- 顶部「共 N 篇有 PDF」：这个列表只收**有 PDF 附件**的文献，N 是库中带 PDF 的文献总数；没有 PDF 的条目不在此出现。
- 每个专题标题左侧有 `▸`（收起）或 `▾`（展开），点标题即可折叠或展开；折叠状态会被记住，下次打开保持原样。
- 专题标题右侧的数字是该专题（含子专题）下**有 PDF 的文献篇数**，同一篇只计一次。
- 点任一文献条目，就会在右侧阅读器打开它的 PDF；条目第二行是作者、年份、期刊。同一篇属于多个专题时会在各处出现。

### PDF 阅读器工具栏

点开一篇文献后，右侧是 PDF 阅读器：上方是标题栏与工具栏，下方是 PDF 正文。工具栏按钮从左到右排列；截图宽度下排成一行，窗口更窄时会继续折行，但按钮的相对顺序不变。

![PDF 阅读器：上方是标题栏与一行工具按钮，下方是论文正文页面](https://raw.githubusercontent.com/minhaoli/dsh-zotero-reader/main/docs/images/reader.png)

![PDF 阅读器工具栏原图：从左到右依次是返回跳转前的位置、上一页、页码输入框、总页数、下一页、放大、缩小、适应宽度、刷新当前 PDF、便签、一排颜色色块、MinerU、目录与批注、文档内查找与主题](https://raw.githubusercontent.com/minhaoli/dsh-zotero-reader/main/docs/images/reader-toolbar.png)

下面这张图给每个按钮标了编号：从左到右依次是 1–16（编号只覆盖工具栏；标题栏最左的返回 `←` 另见表格后的说明）。

![PDF 阅读器工具栏编号图：一行按钮从左到右依次标着 1 到 16，15 是文档内查找、16 是主题](https://raw.githubusercontent.com/minhaoli/dsh-zotero-reader/main/docs/images/reader-toolbar-annotated.png)

| 编号 | 名称 | 作用 |
|---|---|---|
| 1 | 返回跳转前的位置（`↩`） | 沿**跳转历史**后退一步，回到上一次跳转前读到的位置。它不是在翻到上一页：普通滚动不记入历史，真正发生页跳转的操作（在页码框里跳页、上一页/下一页、点目录或批注条目、点会话里的页码链接等）才会记一步，点它可以退回去。没有可退的历史时按钮变灰；有历史时，鼠标悬停的提示会显示还能回退几步（「返回跳转前的位置（可回退 N 步）」）。 |
| 2 | 上一页（`‹`） | 翻到当前页的前一页；已在第一页时不可用。 |
| 3 | 页码输入框 | 显示当前页码。输入页码后按回车（或点一下别处）即可跳到该页；按 Esc 取消编辑。 |
| 4 | 总页数（`/ N`） | 只读显示当前 PDF 的总页数，例如 `/ 25` 表示全文共 25 页。 |
| 5 | 下一页（`›`） | 翻到当前页的后一页；已在最后一页时不可用。 |
| 6 | 放大（`+`） | 把页面放大一档；也可以按住 Ctrl 再滚鼠标滚轮，或在触控板上双指捏合缩放。 |
| 7 | 缩小（`−`） | 把页面缩小一档；同样支持 Ctrl+滚轮 / 双指捏合。 |
| 8 | 适应宽度（`⤢`） | 按阅读器栏宽自动调整缩放，让页面宽度贴合栏宽、不用横向滚动；手动缩放后会退出适应宽度。 |
| 9 | 刷新当前 PDF（`⟳`） | 重新读取并渲染当前这一篇 PDF，刷新前会先记下当前页和位置，所以刷新后仍停在原处。适合 PDF 显示异常或想重建阅读视图时用；它不会重新读取 Zotero 文献库（那是文献库的 `⟳`）。 |
| 10 | 便签工具（`🗨`） | 点亮后进入便签模式，再在 PDF 页面任意位置点一下，就在落点处放一条便签（与 Zotero 同样式的 22pt 位置标记）；落完会自动退出该模式，再点一次按钮也可以取消。它只负责放置新便签，查看已有批注请用 14。 |
| 11 | 批注颜色（一排 8 个色块） | 常显的调色板，从左到右是黄（默认选中，带高亮外环）、红、绿、蓝、紫、洋红、橙、灰。先选颜色，再划词点「高亮」「下划线」或在页面落便签，新批注就用这个颜色。 |
| 12 | MinerU | 让 MinerU 重新解析当前 PDF，两种时候用得上：没有文字层的扫描件，或文本层把公式拆乱时。空闲时按钮显示「MinerU」；解析期间显示转圈和「MinerU 解析中…」。完成后看标题栏最右的来源标签：会变成「本地 MinerU」或「云端 MinerU」，同时页码是估算值、界面标上 `≈`。需要先在设置里启用 MinerU（本地服务或云端 API），默认关闭；普通 PDF 用自带的本地文本层即可。 |
| 13 | 目录 / 大纲（`☰`） | 打开或收起目录面板。条目是当前 PDF 的大纲：书签，或从文本层按字号识别出的章节；每条前带页码，点一下跳到对应章节，面板不会随正文滚走，点面板上的 × 才关闭。当前 PDF 没有任何大纲条目不显示这个按钮。 |
| 14 | 批注（`✎ N`） | 当前这一篇的批注入口：点一下打开或收起批注面板。图标旁的 N 是这篇文献在 Zotero 里的批注数量（没有批注时只显示 `✎`，不显示数字）。面板列出已有批注并显示页码、正文摘录和备注，点条目跳到所在页。工具栏里只有这一个批注面板入口。 |
| 15 | 文档内查找（`🔍`） | 打开或收起当前 PDF 的查找条，也可以按 `Ctrl+F`（在 Mac 上为 `Cmd+F`）。输入关键词后会在全文各页查找并高亮命中：`Enter` 或 `∨` 跳到下一个，`Shift+Enter` 或 `∧` 跳到上一个，`F3` / `Shift+F3` 也可以在命中之间移动；`Esc` 或 `×` 关闭。可勾选「高亮所有」（默认开）、「区分大小写」、「整词」；计数显示「第 n 个 / 共 m 个」，没有命中会明确显示「0/0 · 无匹配」，长文档扫描期间显示进度。PDF 加载完成前按钮不可用。 |
| 16 | 主题 | 按钮上同时显示当前主题的图标和名字（如 `☀ 亮`、`☾ 暗`）。点一下按 **亮 `☀` → 暗 `☾` → 暖 `☕` → 跟随系统 `🖥`** 循环切换；默认是「暗」。选择会保存在本机，下次打开仍生效。 |

**标题栏上的返回 `←`（不在编号图里）**

工具栏上方的标题栏最左是 `←`，作用是返回上一级浏览视图（标题提示为「浏览文献库」）。它既不是翻到上一页，也不同于 1 的跳转历史后退。标题栏中间是论文标题，靠右显示当前文本来源：「本地文本层」「本地 MinerU」或「云端 MinerU」，页码为估算值时来源后会带 `· ≈`。

**选中文字后出现的划词工具条**

10 是常驻工具栏上的便签工具；针对选中文字的动作不占工具栏位置，而是在正文里拖选文字后，在选区旁浮出一个小工具条，从左到右是：

![划词工具条：在阅读器正文中拖选文字后，选区旁浮出一条深色小工具条，从左到右依次是「翻译」「解释」「询问」，分隔线后是带黄色色块的「高亮」、带黄色下划线的「下划线」和「便签」](https://raw.githubusercontent.com/minhaoli/dsh-zotero-reader/main/docs/images/selection-toolbar.png)

| 按钮 | 作用 |
|---|---|
| 翻译 | 翻译选中的段落，结果显示在旁边的浮窗里；默认用当前会话的模型。 |
| 解释 | 让模型解释选中的概念或段落，同样显示在浮窗里；默认跟随当前会话模型。 |
| 询问 | 把选中的原文连同论文标题和页码放进当前对话的输入框，光标停在末尾，等你补充问题再发送；会话输入框暂时不可用时改为复制到剪贴板并提示。 |
| 高亮 | 把选区写回 Zotero，存为一条高亮，颜色取 11 当前选中的颜色。 |
| 下划线 | 把选区写回 Zotero，存为一条下划线，颜色取 11 当前选中的颜色。 |
| 便签 | 在选区处落一条便签，选中的文字作为便签备注写回 Zotero。 |

这里只有翻译和解释两种模型动作，不会把全文翻译或生成另一份文档。写回批注（高亮、下划线、便签）需要 Zotero 10+ 并开启本地 API，首次写入要在 Zotero 弹窗里允许；本机写不了且配置了云端 key 时会自动走云端。不满足写入条件时，划词条里的三个批注按钮不会写入，而是弹窗说明原因。

**悬停预览浮窗：图、公式、表格不用来回翻页**

- 鼠标在正文里指向**图、公式或表格**的 PDF 内部链接（例如引用里的「Fig 2.」这类图号、公式号、表号）停约半秒，旁边会浮出一个预览窗，直接把目标页的那一段画出来并放大——不用先跳过去再翻回来。
- 预览窗画的是目标页按窗宽缩放后的连续区域；浮窗本身可以滚动，能上下查看目标附近的内容。它只负责预览，不会改变你当前所在的页和滚动位置。
- 预览窗跟随当前主题配色（暗色下同样做反色并压掉彩边）；鼠标移开链接，浮窗随即消失。
- 指向参考文献等其它具名目标的内部链接不出位图，而是显示目标处的文字摘录与「第 N 页 · 目标名」；指向外部网址的链接显示地址。插件会去掉浏览器自带的链接提示，避免两个提示框叠在一起。

![悬停预览浮窗：在阅读器里把鼠标悬停在指向插图的 PDF 内部链接上，页面旁浮出一个圆角预览窗，里面是该论文中「图 2」的四个象限示意图（A、B、C、D 与 H 标注）；预览窗覆盖在正文之上，可单独滚动查看](https://raw.githubusercontent.com/minhaoli/dsh-zotero-reader/main/docs/images/link-hover-preview.png)

### 本次已读

「本次已读」回答的是：**这场对话里，我实际读过哪些文献**。只列出当前对话中真正读过的文章：在右侧栏打开过 PDF，或 AI 调用 `zotero_get_fulltext` / `zotero_ask_paper` / `zotero_pdf_images` / `zotero_fulltext get` 读过正文的文章。普通搜索（`zotero_search_items`、`zotero_semantic_search`）的命中不会进入这份清单，避免把无关文章混进来。记录按会话隔离，重启后仍在；旧版只记录搜索命中的 `searched.json` 不会迁移为已读。

![本次已读：顶部三个 tab 中本次已读高亮；工具栏右侧是移除记录按钮和排序图标；下方按行列出这场对话中实际读过的文献，每行显示标题与作者、年份、期刊](https://raw.githubusercontent.com/minhaoli/dsh-zotero-reader/main/docs/images/session-search.png)

- **空状态**：如果这次对话还没读过任何 Zotero 文章，这里提示先在右侧打开 PDF，或让 AI 读取全文/问答/看图；点条目即可打开阅读。
- **排序**：工具栏最右侧是排序图标 `⇅`，紧挨在「移除记录」按钮右边。可按标题 / 作者 / 年份 / 期刊 / 添加时间 / 阅读时间排序，点当前字段切换升序 `↑` / 降序 `↓`，选过后菜单底部有「清除排序」。它和「全部文献库」共用同一套字段与方向选择。**阅读时间**是最近一次真正读这篇文章的时间；降序时最近读过的排最前，没有时间戳的旧记录排在最后。
- **范围只限本会话、只限已读**：想在对话里按关键词查这批已读文章时，让助手调用 `zotero_search_read_items`（用 `q` 只在已读范围内过滤，`limit` 控制条数）；普通 `zotero_search_items` 仍搜整个文献库，但不会再往这份清单添加任何文章。

**移除记录：只删这份清单，不删 Zotero 里的文献**

1. 点工具栏里的「移除记录」，进入选择模式：每个条目左侧出现复选框，工具栏变成「全选」、移除按钮和「取消」。
2. 逐条勾选要移除的记录，或点「全选」。选择模式下点整行也是切换勾选，不会顺带打开 PDF。
3. 点「从本次已读移除 (N)」确认移除，N 是已勾选的条数；移除中按钮显示「移除中…」，完成后列表自动重新读取。全部移除后会回到空状态；中途点「取消」则退出选择模式、不删任何记录。

> **只从「本次已读」这份记录里移除，不会删除 Zotero 库里的文献。** 原文条目、PDF 附件、Zotero 里的高亮与批注都原封不动，仍可在「全部文献库」或 Zotero 中正常打开；移除的只是「这场对话读过它」这条记录。之后重新在阅读器打开或让 AI 再读同一篇，它会再次记入这里。
## 安装

插件已发布到 npm，包名 `dsh-zotero-reader`。用 DSH 自带的插件命令安装，把 `web` 换成你实际使用的 profile 名（桌面版通常是 `desktop`）：

```bash
dsh plugin --profile web add dsh-zotero-reader
```

等价写法是 `dsh plugin --profile web add dsh-zotero-reader@latest`；想固定版本就写 `dsh-zotero-reader@0.2.4`。命令会把插件和它的依赖（`pdfjs-dist`）装进那个 profile 的 `node_modules`；它只是把参数转发给 pnpm，所以不会自动登记 bundle，还需要把包名加进同一个 profile 的 `package.json`：

```json
{
  "dsh": { "profile": { "bundles": ["...已有的...", "dsh-zotero-reader"] } }
}
```

重启 DSH，右栏「开始」页会出现「Zotero 伴读」卡片。

升级到新版本：重跑同一条 `dsh plugin ...` 命令即可。也可以直接在 GitHub 上装（`add github:minhaoli/dsh-zotero-reader`），版本跟随 `main`；推荐优先用 npm 命令。

> 刚发布不到 24 小时的版本，pnpm 可能仍解析到上一版；要立刻装最新版，请像上面那样显式写 `dsh-zotero-reader@0.2.4`。

### 从本地目录开发

要改代码时，用 link 指向源码目录，改完重载插件就生效：

```json
{ "dependencies": { "dsh-zotero-reader": "link:D:/path/to/dsh-zotero-reader" } }
```

这种方式下依赖要自己在插件目录里装一次：`npm i`。

## 配置

**多数人零配置就能用。** 只有这些情况才需要动设置页（左侧栏「Zotero 伴读」打开）：

- Zotero 装在非默认位置、提示找不到库 → 填「Zotero 数据目录」
- 想让翻译或解释固定用别的模型 → 设置「翻译与解释用哪个模型」
- 需要读扫描件或修复公式乱码 → 开启 MinerU（本地服务或云端 API + token）
- 想在不打开 Zotero 或本机写不了批注时仍能读写批注 → 配置 Zotero 云端 API key
- 想按意思检索文献或 PDF 正文 → 配置 embedding API key，建立自建语义索引

设置页在左侧栏「Zotero 伴读」菜单打开的整页里（不是组合包详情页）；保存后写入当前 profile 的 `cordis.patch.yml`，宿主会重载插件使其生效。

设置页左上角的「返回会话」回到当前对话，不切换会话。常用字段和连接状态直接显示，较长的解释收在 `?` 帮助图标里（悬停或键盘聚焦可见），校验错误仍在行内。页面跟随宿主当前的亮/暗主题；PDF 的纸张色调只影响阅读区，不会给工具栏染色。模型下拉列出所选服务商的全部模型，不按输入文字过滤，也可以手动输入。

语义检索的索引区会直接显示自建索引状态。已存在兼容的旧 Zoteus 索引时，可点「迁移旧索引到自建索引」并确认：它把与当前 Zotero 元数据匹配的向量导入新的 `index.sqlite`，旧文件保持只读、不调用 embedding。旧全文仅在当前正文仍包含全部旧分段时按原分段复用；其他正文、新增文献不会在迁移中嵌入。首次构建和增量更新也需要在设置页确认，任务在后台继续，离开页面不取消；若已开启自动更新，下一轮会补齐缺失条目和已过期的全文，可能消耗 embedding 额度。

API key **只存环境变量名**，值放在 `~/.dsh/.env`（DSH 启动时加载）。MinerU、Zotero 云端、语义检索三处凭据都是「变量名｜密码框」：右侧密码框不显示已保存的值，保存时自动写入 `~/.dsh/.env` 并清空密码框；新写入的值重启 DSH 后生效。默认不覆盖已有同名变量，勾选替换并确认后才会覆盖；系统或项目环境已经提供的同名变量不会被 `.env` 遮蔽，请修改原来源或换一个变量名。写入只改目标行、保留注释和其他变量，配置、日志和响应只出现变量名与状态。也可以手动编辑 `.env`，例如写 `MINERU_API_TOKEN=你的token`，再在设置页把 `mineruTokenEnv` 指向它。

| 项 | 默认 | 是否必需 | 说明 |
|---|---|---|---|
| `zoteroDataDir` | 自动探测 | 通常不用；自动探测失败时必填 | Zotero 数据目录（含 `zotero.sqlite`） |
| `dataDir` | 空（用 `~/.dsh-zotero-reader`） | 可选 | 插件数据根目录：PDF 解析缓存、已读记录、批注授权与默认语义索引；一般不用改，修改不会自动迁移旧数据 |
| `mineruMode` | `none` | 可选 | 扫描件/公式乱码增强：`none` / `local` / `cloud`，默认关闭 |
| `mineruLocalUrl` | `http://127.0.0.1:8000` | 仅 `local` 时需要 | 本地 MinerU 服务地址 |
| `mineruTokenEnv` | `MINERU_API_TOKEN` | 仅 `cloud` 时需要 | MinerU token 的**环境变量名** |
| `mineruAutoOnScanned` | `true` | 可选 | 遇到扫描件自动改用 MinerU |
| `cloudApiKeyEnv` | `ZOTERO_API_KEY` | 可选（本地正常时不需要） | Zotero 云端 key 的环境变量名 |
| `cloudUserID` | 空（自动识别） | 可选 | Zotero 云端 userID，一般留空 |
| `embeddingApiKeyEnv` | `SILICONFLOW_API_KEY` | 仅语义检索需要 | 向量检索 key 的环境变量名；可在设置页直接粘贴值保存到 `~/.dsh/.env`，默认不覆盖已有同名变量 |
| `embeddingModel` / `embeddingBaseUrl` / `embeddingBatchSize` | `BAAI/bge-m3` / `https://api.siliconflow.cn/v1` / `32` | 可选 | OpenAI 兼容 embedding 模型、接口地址、每批文本数 |
| `semanticIndexDir` / `semanticIndexFulltext` | 空（插件数据目录下 `semantic-index`） / `false` | 可选 | 自建索引目录；是否同时嵌入 PDF 正文。更改模型、维度或索引位置后需重建 |
| `semanticIndexPath` | 空 | 高级兼容 | 指向旧 Zoteus 索引文件做只读复用；设置页不再提供入口，留空以使用自建索引与迁移 |
| `semanticAutoUpdate` | `false` | 可选 | 按 `semanticAutoUpdateInterval` 对已建成的自建索引做后台增量更新（默认间隔 `1h`；计算和 SQLite 在专用 worker 线程，不阻塞主线程）；未变化内容只检查轻量摘要和指纹，不预载全文；不会自动首次构建、重建或修改旧 Zoteus 索引，可能消耗额度 |
| `semanticAutoUpdateInterval` | `1h` | 可选（仅自动更新开启时生效） | 自动更新检查间隔：支持 `s` / `m` / `h` / `d` 组合（如 `30m`、`2h`、`1d`、`1h30m`，最小 `1s`）；`inf` 表示仅在启动后检查一次，不再定时。可在设置页「检查间隔」修改，保存并重载插件后生效 |
| `features.translate` / `features.explain` | 空（跟随会话模型） | 可选 | 划词翻译 / 解释固定使用的 `provider` + `model`，可选 `reasoningEffort`；模型两项都填才生效。指定模型时，思考程度按该模型公布的档位选择；留空使用模型默认，不公布档位的模型会标注通用兜底。 |
| `toolsAllowPermanentDelete` | `false` | 可选（危险） | 只控制是否允许插件调用 `zotero_delete_items`；只有实际调用且 `confirm:true` 才检查，当前版本仍拒绝永久清除并建议用回收站。不会清空缓存或设置；在 Zotero 客户端手动清空回收站仍可能永久删除 |
| `toolDisclosure` | `eager` | 可选 | `eager` 直接列出全部工具；`on-demand` 先只提供 `zotero_load_tools`，模型按需把工具加载到当前会话，不影响其他会话；已加载选择按会话保存，宿主重建会话、插件重载或 DSH 重启后自动恢复；重载插件后生效 |


### 关于批注写入

写回 Zotero 走的是 [Zotero 本地 API](https://www.zotero.org/support/dev/web_api/v3/local_api)，需要：

1. **Zotero 10 或更高**（7/8 的本地 API 只读）
2. 打开 Zotero，在 设置 → 高级 里勾选「允许此计算机上的其他应用程序与 Zotero 通信」
3. 第一次写入时 Zotero 会弹框确认，选「Allow」或「Always Allow」

读取已有批注不受这些限制，用数据库快照即可，Zotero 开着也能读。

## 数据落在哪

- 设置：写入当前 profile 的 `cordis.patch.yml`；`~/.dsh-zotero-reader/settings.json` 仅作旧版只读回退（保存一次后会被改名为 `.migrated-*`）
- 缓存与批注授权：`~/.dsh-zotero-reader/`（`cache/` 等）
- 按需披露的工具选择：插件数据目录下的 `tool-disclosure.json`，只记录会话 ID 和已加载工具名，不保存对话内容
- 本次已读：插件数据目录下的 `read-items.json` / `read-at.json`，按会话只记录读过文章的 itemKey 与最近阅读时间，不保存正文内容
- 不会改动 Zotero 的数据库；写入一律经 Zotero 本地 API，由 Zotero 自己完成索引与同步

## 开发

```bash
node --check index.js          # 语法检查
node test/host-e2e.mjs         # 主机侧端到端（需要本机有 Zotero 库）
```

`test/host-e2e.mjs` 走真实代码路径：用最小 proxy ctx 跑 `apply()`，抓到 `webServer.register` 的 handler 再用假 req/res 调用。

## 文献工具

### 从 Zoteus 迁移

`zotero_*` 工具迁移自 [Zoteus](https://github.com/oscardvs/zoteus)（作者 Oscar Devos，MIT 许可，参考版本 `1.25.3`），并适配到 DSH 的插件工具接口；并非全部由本阅读器从零实现。阅读器原有的三个工具保留，运行时不需要安装 Zoteus；复用或迁移它的索引是可选的。这套统一工具从 0.2.0 起包含，更早版本没有。

旧工具名已统一为：`search_zotero_library` → `zotero_search_items`，`read_zotero_paper` → `zotero_get_fulltext`，`ask_zotero_paper` → `zotero_ask_paper`。在对话里直接让助手使用新工具名即可。

**工具可按需披露。** 在设置页「Zotero 工具权限」勾选「按需披露 Zotero 工具」（或设 `toolDisclosure: on-demand`）。模型最初只看到 `zotero_load_tools`，系统提示目录列出全部可用 Zotero 工具及一句话说明；模型调用加载器后，该工具注册到当前会话的 scoped 上下文，并从本会话的待加载目录隐藏，其他会话不受影响。已加载工具不会重复注册；选择按会话 ID 保存到插件数据目录的 `tool-disclosure.json`（只记录会话 ID 和工具名，不保存对话内容），宿主释放并重建 agent、插件重载或 DSH 重启后自动恢复。旧 agent 的 scoped 注册仍会释放，恢复的是原会话的选择。关闭按需披露后记录保留，重新开启时恢复。保存容量只淘汰未在运行的历史会话，仍存活的会话（即使超过 256 个）不会被逐出。失效名称或无效会话行会告警；读入有损坏的选择文件时只使用有效项、原文件保持不动，不自动重写，当前进程仍可加载工具并记住新选择（不覆盖坏文件，修复或移走后再保存）；普通写入失败同样不阻止加载。默认 `eager` 直接列出全部工具；宿主缺少按需披露所需的 scoped 工具或 guidance 机制时记录警告并安全退回 `eager`，不影响阅读器。

### 工具一览（32 个）

| 分组 | 工具 | 用途 |
|---|---|---|
| 本地只读与库信息（9） | `zotero_whoami` / `zotero_search_items` / `zotero_search_read_items` / `zotero_get_item` / `zotero_list_collections` / `zotero_list_tags` / `zotero_saved_searches` / `zotero_schema` / `zotero_sync` | 读取个人库 SQLite 快照：关键词、类型、精确标签、专题（含子专题）、since、排序、分页；`zotero_search_items` 搜整个库且不写已读记录，`zotero_search_read_items` 只查当前会话已读文章（`q` 在已读范围内过滤，`limit` 分页）；`saved_searches` 的创建/删除走云端并需写权限；`sync` 只映射本地版本；`zotero_schema` 查询 Zotero 条目字段模型 |
| 全文与阅读（4） | `zotero_fulltext` / `zotero_get_fulltext` / `zotero_pdf_images` / `zotero_ask_paper` | Zotero 已抽取文本缓存（get/since 分页）；PDF 文本按 query、page_range、outline 查询；整页渲染 PNG 或列出内嵌图；带页码依据的问答 |
| 批注（1） | `zotero_annotate` | 添加或删除高亮、下划线、便签；优先 Zotero 10+ 本地 API，仅本地通道不存在时才走云端回退；支持文本转位置或手填 rects；不支持图片批注 |
| 云端元数据写入（9） | `zotero_create_items` / `zotero_update_item` / `zotero_trash_items` / `zotero_delete_items` / `zotero_merge_items` / `zotero_manage_collections` / `zotero_manage_tags` / `zotero_tag_audit` / `zotero_attachment` | 写入需有写权限的 `ZOTERO_API_KEY`（`tag_audit`、`attachment` 和 list 动作只读）；仅个人库元数据，不上传/下载附件，不占 Zotero 文件存储额度；`delete` 默认关闭并保守拒绝；`merge` 有子项时只预览并拒绝，需在 Zotero 桌面端处理；`attachment` 只列本地元数据 |
| 导出与引用（5） | `zotero_export` / `zotero_styles` / `zotero_format_bibliography` / `zotero_bibliography` / `zotero_evidence_table` | BibTeX/biblatex/RIS/CSL-JSON/CSV 导出（简化格式，不是完整 CSL 引擎）；引用样式别名；参考文献表；带空引文警告和 CSV 公式注入防护的 Markdown/CSV 证据表 |
| 语义（2） | `zotero_semantic_search` / `zotero_index` | 需要 embedding key；hybrid/auto 用 RRF 融合，另有 semantic、keyword；支持 build/update/refresh/status/pause/resume/stop/libraries；可只读复用 Zoteus 索引；模型或维度不匹配会提示或降级 |
| 外部服务（2） | `zotero_scholar` / `zotero_import` | `scholar`：OpenAlex/Crossref 元数据、参考文献、被引、相关文献、撤稿/更新通知（与“本作品是通知”分开）；`import`：从 DOI/arXiv 或 BibTeX/RIS/CSL-JSON 文本解析元数据，不保存；不支持 by_url/by_pdf/ISBN/PMID |

### 语义检索与索引

设置页的索引区直接显示**本插件自建索引**的真实状态：尚未建立、已建成（含条目/段落数与路径）、空索引、嵌入器或维度不匹配、文件损坏；自建索引固定为 `semanticIndexDir/index.sqlite`。旧 Zoteus 索引即使放在同一目录，或通过高级配置 `semanticIndexPath` 只读复用，也单独列出，不会冒充自建索引已建成。`GET /config` 返回只读 `semanticIndex` 快照。

**迁移旧索引。** 尚无已建成的自建索引、且配置目录里存在兼容的旧 Zoteus 库（如 `zoteus-search-index.sqlite`）时，设置页提供「迁移旧索引到自建索引」，需要确认。迁移核对每篇旧文献的题名、年份、期刊和摘要与当前 Zotero 元数据是否匹配，只导入元数据向量，以及当前 Zotero 正文仍包含全部旧分段的旧全文向量；已删除文献、笔记/批注向量、过期全文不导入。旧文件只读打开，不修改；新索引先写临时文件，校验后才替换。迁移不调用 embedding 服务。

迁移不等于完整重建：当前 Zotero 中可能还有未迁移条目，或正文无法复用；已开启自动更新时，下一轮会补齐这些内容，可能消耗额度；关闭自动更新时，可在设置页确认「增量更新自建索引」。旧全文保留原分段，元数据或正文变化时对应条目会按当前分段重新嵌入，未变化时不重复调用 embedding。

**首次构建、增量更新与后台状态。** 首次构建和增量更新都需要在设置页确认，并显示调用 embedding、可能耗时和消耗额度的说明；构建在后台继续，离开页面不会取消。重启宿主会中断正在运行的任务，但已提交的批次会保留，再次构建或更新可从断点续建。`POST /zotero-reader/index` 接受 `build`、`update`、`migrate-legacy`，沿用宿主鉴权；迁移不需要 embedding key，构建与更新需要。

**自动增量更新。** 在「语义检索与索引」勾选「自动增量更新自建索引」（或设 `semanticAutoUpdate: true`，默认关闭）并重载插件。启动时检查一次，之后按「检查间隔」`semanticAutoUpdateInterval` 周期检查，默认 1h；该字段也在设置页显示并可自定义，支持 `s` / `m` / `h` / `d` 组合（如 `30m`、`2h`、`1d`、`1h30m`，最小 `1s`）。填 `inf` 表示只在启动后检查一次，完成后不再安排下次检查，也不自动重试。每次检查读取只读 Zotero 数据库快照，只嵌入新增或变化的内容并清理已删除条目；未变内容只检查轻量摘要和 `item_state` 指纹，不读取全部段落正文，也不调用 embedding。索引计算、SQLite 读写和向量检索运行在专用 worker 线程，不阻塞 DSH 主线程；只对实际需要重嵌的条目懒加载旧段落。首次构建、重建、更改嵌入器或开启全文不会自动执行，需在设置页或对话里手动确认。只读复用的 Zoteus 索引永不自动更新；手动 `stop` 不会被自动撤销，`pause`/`resume` 也会暂停或恢复后台更新。有限间隔运行失败或遇到其他索引任务占用时，1 分钟后重试；`inf` 不重试。`zotero_index action:"status"` 与设置接口的 `autoUpdate` 字段可查看当前间隔、状态和下次检查时间。需要 embedding key；插件不直接写 Zotero 数据库或只读 Zoteus 索引，对自建索引的写入串行执行。

## npm 发布后自动同步 GitHub Release

[GitHub Actions 工作流](.github/workflows/sync-npm-releases.yml) 每小时检查一次 npm registry，也可在 Actions 页手动运行。仓库的 **Settings → Actions → General → Workflow permissions** 需选择 **Read and write permissions**，并确认工作流允许 `contents: write`；使用 Actions 自带的临时 `GITHUB_TOKEN`，无需配置 npm token 或 PAT。工作流不执行 `npm publish`，也不重新发布撤回的版本。

同步 npm 上每个已发布的稳定版本，不只取最新版。tag 指向该版本 npm 元数据中的 `gitHead`，Release 标题为版本号，正文取该提交的变更记录，附 npm 版本链接。缺 `gitHead` 或完整 git 历史中找不到对应提交时，拒绝该版本。

已有同名 tag 指向正确提交但缺 Release 时，只补 Release，不修改 tag 或既有 Release。指向其他提交则拒绝；草稿不自动覆盖。重复运行会跳过已完成项，中断后可补齐缺失的 Release。预发布版本和已撤回版本不同步；不靠猜测历史补发。

需要手动运行时可指定某个版本（例如 `0.1.4`），也可勾选 `dry_run` 只预览。日常发布流程：更新版本号与变更记录 → `npm publish` → 等定时检查或手动运行同步。第一轮同步前的本地预览（只读）：

```bash
node scripts/sync-npm-releases.mjs --dry-run
node test/check-npm-release-sync.mjs  # 离线测试，不操作真实仓库
```

### 语义索引的迁移与手动操作

设置页的「迁移旧索引到自建索引」只在尚无已建成的自建索引、且配置目录中存在兼容的旧 Zoteus 库（`zoteus-search-index.sqlite` 等）时出现。迁移会核对每篇旧文献的题名、年份、期刊与当前 Zotero 元数据；只复制元数据向量，以及当前正文仍包含全部旧分段的全文向量，不复制已删文献、笔记/批注向量或过期全文。旧文件以 `immutable=1` 只读打开，不会修改；新索引先写临时文件，校验通过后替换。

迁移不是全量重建：它保留旧分段 ID 和文本，因此可能留下部分未导入文献或待补齐正文。迁移后若已开启自动更新，下一轮会为这些内容调用 embedding 服务（可能消耗额度）；关闭自动更新时，可在设置页点「增量更新自建索引」并确认后补齐。旧全文按原分段保留，不强制重嵌；元数据变化时该条目会按当前分段方式重新嵌入。首次构建与增量更新都会在设置页显示确认说明；后台进度来自内存任务状态，重启宿主会中断进行中的任务，已提交的批次会保留，可再次构建或更新续建。

## 已知限制

- 页码：原生文本层路径页码精确；经 MinerU 重排的文件页码是估算值，界面会标「≈」
- 跨页选择只取第一页那部分（Zotero 的批注本身按页存）
- 批注写入依赖 Zotero 10+ 的本地 API；不满足时点划词条里的「高亮」「下划线」「便签」会弹窗说明原因，不会写入
- 大纲对极端排版（标题与正文同字号）会退化为按章节词识别

## 致谢与来源

本插件在实现方式上参考了 [@ggboy123/dsh-paper-reader](https://github.com/GGboya/dsh-paper-reader)（作者 GGboya，MIT 许可）。它是我在本插件之前实际使用的论文阅读插件，卸载它之后才有了重做一份的想法。

本仓库**未复制该项目的源代码**（不含来自它的任何文件）。参考之处：工具声明的规整形态（`host/define-tool.js`）、右栏 tab 的注册方式与 `guide` 入口卡片（`client.js`）、以及 pdf.js 的取用思路。

依据 MIT 许可证「须在副本或实质部分中保留版权声明与许可声明」的要求，下面原样收录其版权声明与完整许可证文本；第三方依赖 pdf.js（Apache-2.0）的声明见 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)。

**Upstream**: https://github.com/GGboya/dsh-paper-reader
**Version referenced**: 1.7.0
**License**: MIT

```text
Copyright (c) 2026 GGboya

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## License

本插件采用 [MIT + NO CLAUDE License（MITNC-1.0）](LICENSE)。它对未被排除的各方提供 MIT 式的使用、修改、分发和商业使用许可，但明确排除 Anthropic, PBC 及其关联方（包括 Claude 及由其控制的自动化系统），并保留针对这些排除方的全部权利。这是 source-available 许可证，不是 OSI 开源许可证，也不是非商业使用限制。许可证原文来自 [the-shop/mitnc](https://github.com/the-shop/mitnc/blob/main/versions/MITNC-1.0/LICENSE)。第三方组件仍遵循各自许可证。

本插件在运行时使用 [pdf.js](https://github.com/mozilla/pdf.js)（Apache-2.0，作为 `pdfjs-dist` 依赖由 npm 安装，不随本仓库分发）。
