# Quire

Windows 上的 Markdown 编辑器。逐字节保真的文档内核、本地知识库、技能编辑器，界面用 Tauri 2 与 TypeScript 重写。

下载现成的安装包与便携版：[Releases](https://github.com/longteng-H/Quire/releases/latest)。

> 对外名 **Quire**，内部代号仍是 `vellora`：crate 名、`tech.mirad.vellora` 标识符、`vel-` 样式前缀、`text/vellora-path` 拖拽 MIME 全部保留。改名只动展示层，迁移成本大于收益。

## 核心来源

**文档内核不是在这个仓库里实现的。它来自 [Vellora](https://github.com/mirad-tech/vellora) `0.1.7`（MIT License，Copyright (c) 2026 mirad-tech），本仓库是它的另一个界面。**

| 层 | 来自哪里 | 负责什么 |
| --- | --- | --- |
| `vellora-core` | Vellora 0.1.7 | 文件会话、路径校验与安全策略、拖拽路径编码，无 UI |
| `vellora-md` | Vellora 0.1.7 | Markdown 文档模型，改写后仍逐字节保真的往返 |
| 界面与集成 | 本仓库 `src/`、`src-tauri/src/` | Tauri 2 + TypeScript 实现的 WebView 界面、导出、知识库、技能工作区 |
| 界面规格 | 本仓库外的 `vellora-qt-spec/` | 原 Qt 版的像素级规格：断点、颜色、间距、控件尺寸（未随仓库分发） |

两个内核 crate 以 **Cargo 路径依赖**从 `kernel/` 引入。`kernel/` 是上游 0.1.7 的裁剪副本（只留 `core` 与 `md`），随仓库一起分发，因此 clone 下来就能编译：

```toml
vellora-core = { path = "../kernel/core" }
vellora-md   = { path = "../kernel/md" }
```

**注意 `kernel/` 并不等于上游 `v0.1.7` 标签的原始代码**：Quire 用到的内核在上游基础上做过修改（`md/src/export.rs` 本地 453 行、上游 v0.1.7 是 369 行），这份副本正是被验证过的那份。上游后来已经走到 0.2.x，不要直接用标签替换。同步方式与风险见 [kernel/README.md](kernel/README.md)。

### 上游与第三方依赖

| 项目 | 用途 | 许可 |
| --- | --- | --- |
| [Vellora](https://github.com/mirad-tech/vellora) 0.1.7 | 文档内核（core / md） | MIT |
| [Tauri](https://tauri.app/) 2 | 应用外壳、窗口、IPC | MIT / Apache-2.0 |
| [pulldown-cmark](https://github.com/raphlinus/pulldown-cmark) 0.13 | Markdown 解析（由内核使用） | MIT |
| [html5ever](https://github.com/servo/html5ever) 0.38 | HTML 片段解析（由内核使用） | MIT / Apache-2.0 |
| [docx](https://github.com/dolanmiu/docx) | Word 导出 | MIT |

### 许可

MIT，与上游一致，见 [LICENSE](LICENSE)。

## 结构

```
src/                 前端（Vite + TypeScript，无框架）
  ipc.ts             命令契约（与 bridge.h 一一对应）
  render.ts          plan -> DOM，含图片经 core 解析
  highlight.ts       代码块词法分析（三类 token，对齐 code_highlight.cpp）
  css-highlight.ts   CSS Custom Highlight 注册表（代码着色 + 查找高亮共用）
  extract.ts         编辑中的段 -> block JSON（只对脏段执行）
  history.ts         撤销栈：以段的 innerHTML 快照为一步，自带光标快照
  context-menu.ts    统一的主题化右键菜单（图标 / 快捷键提示 / 分隔线 / 危险项）
  main.ts            文档生命周期、保存链路、文件树、搜索、快捷键、窗口
  library.ts         知识库视图：多库搜索、跳转、反向链接、延迟重建
  skills.ts          技能工作区：列表（含手动来源）、元数据表单、正文编辑与预览
  settings-ui.ts     设置弹窗（即时生效）
  styles/            tokens.css 由 01 号文档逐值转录
src-tauri/src/
  lib.rs             建窗、45 个命令注册、单实例转交
  commands.rs        29 个文档与文件命令，调用 vellora-core / vellora-md
  clipboard.rs       原生剪贴板读写（CF_UNICODETEXT），供自定义菜单使用
  plan.rs            plan JSON 与 JSON->Block（复用 md::export）+ 往返测试
  scan.rs            目录遍历（跳过 node_modules/target 等），两个新功能共用
  index.rs           倒排索引：CJK bigram、候选复核、片段与反向链接
  library.rs         知识库命令层（多库合并、登记校验、索引缓存）
  skills.rs          frontmatter 行区间编辑 + SKILL.md 读写与校验
  settings.rs        QSettings 语义的 JSON 存储 + 旧 INI 一次性迁移
  state.rs           SessionState（冻结核心的会话规则）
src-tauri/tests/fixtures/document.md   回归夹具（测试与手测共用）
kernel/              文档内核（上游 0.1.7 的裁剪副本：core/ + md/）
tools/               图标生成器、zip 打包器、exe 内图标校验器
installer/           Inno Setup 脚本
```

`src-tauri/Cargo.toml` 通过路径依赖复用 `../kernel/core` 与 `../kernel/md`，内核源码在 `kernel/` 里逐字未改。`bridge` 那个 C ABI crate 不在本仓库内，也不被引用。

## 图标

`src-tauri/icons/` 下：`quire.svg` 是**唯一母版**（1024×1024），`icon.ico` 由它生成，含 16/20/24/32/40/48/64/96/128/256 十帧。改图标只改 SVG，再跑生成器，别直接改 `.ico`：

```bash
node tools/icon-build-from-svg.mjs src-tauri/icons/quire.svg src-tauri/icons   # 母版 -> ico + 全部 png
node tools/verify-ico-in-exe.mjs src-tauri/target/release/vellora-tauri.exe    # 确认帧真的进了 exe
```

生成器用无头 Edge 光栅化，临时文件走系统临时目录；Edge 装在别处时设 `EDGE_PATH`。

- 造型（2026-12-08 换代）：**圆头笔画的 `#`**——两竖两横，上横朱色。`#` 是 Markdown 的标题符号，朱色那一横是「被点亮的一行」，既是功能说明也是唯一的高饱和色。上一版（深色纸 + 折角 + 三行字）因为「又是一张纸」被否掉，纸 / 折角 / 叠页这一族整体退役。
- 笔画 `stroke-width=140`、`linecap=round`；两竖间距 280、两横间距 264——间隙要明显宽于笔画，16px 才不糊成一团。实测 148 偏紧、160 以上在 24px 就开始粘连，所以定在 140 的疏朗版。
- 底是 squircle `rx=232`（边长 22.7%），配色仍取自旧图标采样：`#FDF8EF` 底、`#373736` 墨、`#D55D36` 朱。换成别的色会和界面（`tokens.css` 那套暖白）脱节。
- 探索过程留在 `icons/candidates3/`、`icons/candidates4/`、`icons/hash-tests/`，都是独立可打开的 SVG，别当成品用。
- 光栅化用无头 Edge，不用应用窗口：`--headless=new --force-device-scale-factor=1 --window-size=S,S --default-background-color=00000000`，SVG 必须写成**固定像素尺寸**（`--window-size` 在无头模式下不可靠地等于 CSS 视口，用 `100vw` 会被放大再裁切）。
- `.ico` 帧是 **PNG 载荷**（Vista 之后的 shell 都认），不是 DIB，所以打包器只需拼 6 字节头 + 每帧 16 字节目录。
- **改完图标要 `touch src-tauri/build.rs` 再构建**：`tauri_build` 没声明 `rerun-if-changed` 指到 `icons/icon.ico`，cargo 会复用上次 `resource.rc`，exe 里仍是旧图标（第一次就踩了，二进制里搜旧帧还在）。校验方式：在 exe 里搜 ico 第 256 帧的字节，命中即嵌入成功。

## 运行

需要 Rust MSVC 工具链、Node 20+、WebView2 Runtime。文档内核已随仓库放在 `kernel/`，不需要另外获取上游。

```text
vellora-tauri/        本仓库，clone 下来就是完整可编译的树
  kernel/             文档内核（core 与 md，路径依赖的目标）
  src/                前端（Vite + TypeScript）
  src-tauri/          Rust 侧与 Tauri 配置
  tools/              发布用脚本
  installer/          Inno Setup 脚本
```

```powershell
npm install
npm run tauri dev                  # 开发（Vite HMR）
npm run tauri build -- --no-bundle # 只出 exe，安装包交给 Inno（见下）
```

`.cargo/config.toml` 与 `.npmrc` 把 cargo / npm 指向国内镜像；网络直连可用时删掉即可。

**如果窗口一片空白**：WebView2 的渲染进程沙箱在部分虚拟机、无 GPU 会话里起不来，表现是窗口出现但没有内容（Rust 侧建窗调用一直不返回）。用
`set WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--no-sandbox` 再启动即可确认是这个问题。这是环境问题，不要让发布版长期关着沙箱。

同一种「窗口出现、内容空白、连 `msedgewebview2.exe` 子进程都没有」还可能来自上层进程管控：从受限的父进程（自动化代理、受限 shell）启动时，GPU 子进程被拦掉，`EBWebView\Crashpad\reports` 里是 `GPU process isn't usable. Goodbye.`，主进程随后卡在建窗调用上。对照办法是从资源管理器、计划任务这类干净父进程启动同一个 exe；能出内容就说明代码没问题，别去改渲染参数。

## 安装包

安装包用 **Inno Setup 7** 打，不走 Tauri 自带的 NSIS：

```powershell
npx tauri build --no-bundle                          # 先出 exe
& "D:\Inno Setup 7\ISCC.exe" installer\Quire.iss     # 再出安装包
```

产物 `dist-installer\Quire-0.1.7-setup-x64.exe`，约 4 MB（exe 本体 8.5 MB，lzma2 压缩）。

- 装到 `%LOCALAPPDATA%\Programs\Quire`，`PrivilegesRequired=lowest`，不弹 UAC，与 Tauri NSIS 的 `currentUser` 一致。升级时沿用上次目录。
- **包里只有一个文件**：主程序静态链接，实测把 `Quire.exe` 单独放进空目录能正常启动，不依赖同目录的 `vellora_tauri_lib.dll`。
- **绝不能带 `portable.txt`**：内核看到它就把设置写进程序目录，装到 `Program Files` 之类位置会因无写权限而失败。安装版就该让配置落到 `%APPDATA%\tech.mirad.vellora\`。
- 安装前读注册表 `EdgeUpdate\Clients\{F3017226-…}` 的 `pv` 查 WebView2，缺失时弹提示而不是硬拦（Win11 与多数 Win10 已预装）。
- 桌面图标是默认不勾选的可选任务；文件关联仍未做。
- 已验证（2026-12-08）：静默安装到临时目录 → `Quire.exe` 字节与源文件一致 → 启动后标题为 `Quire`、配置落在 `%APPDATA%` → 静默卸载后目录删净。

## 便携版（zip）

与安装包同一份 exe，只是旁边多放一个 `portable.txt`，内核看到它就把设置写在程序目录：

```powershell
node tools\portable-zip.mjs dist-portable\Quire-0.1.7-portable-win-x64 dist-portable\Quire-0.1.7-portable-win-x64.zip Quire-0.1.7-portable-win-x64
```

产物 `dist-portable\Quire-0.1.7-portable-win-x64.zip`，2.82 MB（exe 8.5 MB）。解压后四个文件：`Quire.exe`、`portable.txt`、`README.txt`、`LICENSE`。

- **打包器是自己写的**（`tools/portable-zip.mjs`，约 120 行、只依赖 `zlib`）。PowerShell 5.1 的 `Compress-Archive` 会把条目名里的 `/` 写成 `\`，第三方解压工具会把它当成文件名的一部分；Windows 自带的 bsdtar 反过来用正斜杠，但把非 ASCII 名按 GBK 写入且不设 UTF-8 标志，别人解压就是乱码。所以目录里的文件名一律 ASCII，打包器固定写正斜杠，遇到非 ASCII 名才置 bit 11。
- 已验证（2026-12-08）：zip 解压后 `Quire.exe` 与源文件 SHA-256 一致；从解压目录启动，`load_settings` 返回 `portable: true`、`configPath` 指向同目录 `settings.json`，写入成功，而 `%APPDATA%\tech.mirad.vellora\settings.json` 的时间戳未变。
- 便携版**不要**和安装版混用同一个文件夹：`portable.txt` 一旦存在，配置就从 `%APPDATA%` 转到程序目录。

## 窗口与会话

- 窗口在 Rust 里手动创建：先按 `settings.json` 的 `geometry` 以逻辑像素设好尺寸与位置，再 `show()`，所以没有缩放闪跳；关闭时由前端 `saveWorkspace()` 回写几何。
- 几何里另存 `maximized`：最大化时只记下标记、保留上一次的普通尺寸，下次启动先摆好普通窗口再 `maximize()`，取消最大化就回到原尺寸——`restoreGeometry` 对「窗口框 + 状态位」的同一套分法。
- 命令行第一个非 `-` 参数按路径处理：`.md` / `.markdown` 直接打开，目录设为工作区根（`Open with` 能用）；带 `--source` 时以源码模式打开。
- 单实例：用 `tauri-plugin-single-instance` 替代 QLocalServer。已在运行时第二次启动会把「路径 + 是否源码模式」转交给首个实例（`request_from_args` 跳过 `argv[0]`），第二个进程随即退出；首个实例把窗口提到前台再打开目标。
- 拖放：目录设为工作区根，Markdown 文件直接打开，与 Qt 的 `dropEvent` 一致。
- 关闭窗口时有未保存更改会拦一次，三个选项：保存并退出 / 不保存并退出 / 继续编辑。
- 每个入口只有一个位置：左侧图标栏是视图开关（文件 / 大纲，分隔线以下是查找），侧栏顶部只写当前视图名和关闭按钮；顶栏左侧是一组文件动作「新建 / 打开 / 保存 / 导出」（`Ctrl+N` / `Ctrl+O` / `Ctrl+S`），分隔线之后是文档名与状态，右侧只留工具面板开关。同一功能不再出现第二个按钮，视图快捷键（`Ctrl+\` 侧栏、`Ctrl+Shift+E` 文件视图、`Ctrl+F` 查找）也不依赖按钮是否存在。
- 「新建」按 Word 的语义但落成真实文件：内核只认路径，所以先在「当前站立的地方」建一个 `未命名.md` 并打开它——选中的是文件夹就用它，选中的是文件就用它所在的文件夹，什么都没选才用工作区根（`targetDirectory()`，树面板的 `+` 与顶栏走同一处，两者不会分叉）。目标目录若是折叠的，先由 `expandToDirectory()` 把每级祖先塞进 `state.tree.expanded`，否则刷新后新行根本不在 DOM 里、重命名框无处可挂。树行立刻换成重命名输入框（默认只选中主文件名，输入不带扩展名时自动补回原扩展名）；没有工作区时先弹目录选择。尚未改名的空文件在切走时仍会被核心回收。
- 保存按钮就是「一键保存」：没有未保存内容时是普通文字按钮，文档一脏立刻变成实心主态（`data-primary`），保存后回到普通态；`Ctrl+S` 与它同一条链路。

## 导出

顶栏「导出」在宽窗是文字按钮，`<1024` 收成图标（与工具面板开关同尺寸，让文件名保住原来的空间）。点开是一个自有弹窗，左边设置、右边实时预览：格式（Word / PDF）、纸张（A3 / A4 / A5 / A6、B4 / B5 / B6、Letter / Legal / Tabloid / Executive、16 开 / 32 开，再加「自定义尺寸」的宽高输入框）、方向、页边距（常规 25.4 / 窄 12.7 / 宽 31.8 / 自定义输入框）、「文档标题」开关（默认关，免得和正文里已有的一级标题重复）。确认后先弹系统保存对话框——默认文件名取当前文档名，起始目录是文档所在目录——再生成文件。

- **纸张是下拉而不是一排胶囊**：14 个条目排一行会把对话框撑爆，也读不出各自的尺寸；收起时显示「A4 · 210 × 297 毫米」。
- **预览不是示意图**：宽高、方向、边距都取自 `resolvePage()`——和真正交给打印器的是同一个函数，所以纸上是什么比例，右边就是什么比例。边距带按「毫米 ÷ 纸宽」折算成**像素**写进 `padding`：CSS 百分比 padding 是相对包含块（舞台）而不是自身宽度，第一版按百分比写，A4 的 25.4 毫米被画成了 16%。
- **自定义尺寸**：只在选中「自定义」时出现输入行，切过去时会继承当前纸张的尺寸，预览不会先跳到一个占位值。输入过程中只钳制模型（20–1200 毫米），不改用户正在敲的那几个字符，失焦或 `change` 时才把值回写到框里；边距上限收在「短边一半减 1 毫米」，怎么输都还剩版心。
- **窄窗把预览移到设置下面**（`<760` 单栏，预览高度 160），弹窗最高 640，超出部分由 body 滚动，卡片本身不撑破。

- **Word** 走 `src/docx-export.ts`，直接遍历内核给的 plan，所以与屏幕同源：标题层级、加粗/斜体/删除线/链接/文字颜色、段落对齐、无序与有序列表、表格（列对齐、表头底色）、代码块（Consolas 9pt + 浅灰底）、引用（左边框 + 缩进）、分隔线（段落下边框）、图片（`resolve_image` 的 data URL 先量原始尺寸，再按版心宽度缩放）。**每个有序列表各自从 1 开始**：`numbering.instance` 逐列表递增，否则第二个列表会接着第一个往下数。字节由前端 `Packer.toBase64String` 生成，`export_docx` 只负责写盘。
- **PDF** 走 WebView2 自己的打印器（`ICoreWebView2_7::PrintToPdf`，`src-tauri/src/export.rs`）：文字是矢量的、可选中，纸张/边距/方向来自 `ICoreWebView2Environment6::CreatePrintSettings`。所以 `@media print` 里**不能写 `@page { margin }`**——CSS 的页边距会盖过 PrintSettings，第一版就这么把 25.4 毫米吃成了 0（实测文本块从 x=8px 开始，删掉 `@page` 后是 x=72pt）。`with_webview` 从非 UI 线程调用时是「投递后立即返回」，所以完成结果要经 channel 等回来，不能用一次性的共享槽位。
- **打印样式只留正文**：工具栏、图标栏、侧栏、工具面板、查找面板、浮层全部 `display: none`；`.vel-window` / `.vel-body` / `.vel-content` / `.vel-doc` 改成 `display: block; height: auto; overflow: visible`，文档列去掉 `max-width` 与内距。标题 `break-after: avoid`（否则「代码」这种小标题会孤零零留在页脚、正文跑到下一页），段落 / 表格行 / 代码块 `break-inside: avoid`。
- **导出永远读当前内容**：`collectDraft()` → `plan_for`，不复用缓存的 plan——未保存的段落只存在于 DOM 里，用缓存会导出上一次保存的样子。
- **源码模式下导 PDF 会先切到文档视图**（打印器拍的是屏幕上的东西，源码模式下来的是空白列），导出完成后切回源码模式；Word 不需要切换，源码文本照样能生成。
- 失败留在弹窗里：错误显示在说明文字下方，纸张与格式的选择不丢，改完再点一次即可。

## 知识库

侧栏的第三个视图（`Ctrl+Shift+F`，紧挨在「文件 / 大纲」下面），用于登记多个库并做跨文件全文搜索。库不是一个「当前工作区」的别名：`settings.json` 里的 `libraries` 是一个列表，每个库有自己的名字和根路径，工作区根在迁移时被提升成第一个库（`librariesMigrated` 守卫，删光之后不会再自己长回来）。

- **库 id 由根路径算出**：FNV-1a 64 位哈希小写路径，`format!("{hash:016x}")`。同一目录无论第几次登记、排在列表第几，id 都一样，索引文件也就不会被复制成两份。索引落在 `<config>/index/<id>.json`，带 `schema` 与 `root` 两个校验字段——版本或根路径对不上就重建，不做「猜测性兼容」。
- **中文不引分词库**：`tokens()` 把 CJK 连续串切成 bigram（`税务处理` → `税务`/务处/处理），ASCII 连续字母数字长度到 2 才成词。查询走同一套切法，取 posting 交集得到候选，再**回读候选文件做子串复核**——bigram 交集会带出「税」和「处理」都出现但不相邻的文件，不复核就会给出假命中。
- **单字 CJK 必须走线性兜底**：索引里没有单字 token（正文里的单字永远被包在 bigram 里），所以查「税」在倒排里必然是 0 条。`search()` 开头判断「查询里有长度 1 的 CJK 词」就整库扫。这条是压测暴露出来的真 bug，不是理论问题：`税` 原本查不到 `税务处理`。
- **候选截断在回读之前**：先按标题命中、路径命中、新鲜度算一个 `prescore`（纯内存、无 IO），取前 `VERIFY_BUDGET`（120）个才去读盘。压测里 240 每个查询读 240 个文件、77–82ms，降到 120 后约 40ms；再往上加收益不明显，因为 Windows 上每次读都被杀软算一遍成本。
- **索引不是每次都重建**：打开库视图时只 `load`（10ms 级），`index_rebuild` 才是全量。保存文档后 2.5 秒合并重建该库（`scheduleIndexRefresh`），随后刷新当前文档的反向链接。`ensure_index` 先 `Arc` 克隆再放锁，不在跨 IO 时持锁。
- **结果点击能落到行**：`index_search` 返回首个命中行号与单行片段（180 字，超长截断），点击后 `openAtLine` 开文档再滚到那一行，段落闪一下（`data-flash`，1.2 秒后自动清除）。行数换算踩过一个坑：`source.split("\n").length` 把块尾换行也算成新行（`"# Title\n\n"` 数出 3 行），要 `endsWith("\n") ? count - 1 : count`。
- **反向链接用的就是建索引时抽的 links**：`extract_links` 同时认 `[t](x)` 与 `[[wiki]]`，跳过 `://` 外链与 `#` 锚点，相对路径按文件所在目录归一成绝对路径。`[[知识库设计笔记]]` 这种没有路径的写法按文件名/标题匹配，所以两种写法都能进反向链接。面板在工具面板尾部，只读内存索引——`index_backlinks` 如果调 `ensure_index`，每开一篇文档都会全量重建一次。
- **路径要归一才能比**：内核回传的是 canonical `\\?\C:\…`，索引里存的是 `C:\…`，所以前端比较走 `samePath`、Rust 侧走 `plain_path`；`is_inside` 还要额外检查分隔符，否则 `notes2` 会被判成在 `notes` 里面。
- 登记时拒绝重复与父子嵌套（把 `notes/sub` 和 `notes` 都登记进来，同一篇会被索引两次、搜索结果重复）。
- **压测（release，3000 篇 / 6.4MB）**：建索引 1097ms、落盘 21ms（3.2MB）、加载 10ms、单查询 77–82ms（降 budget 后约 40ms）、backlinks 1ms。千篇级用单 JSON 倒排完全够，不必上 SQLite——省掉一个原生依赖，索引文件还能直接看。

## 技能编辑

侧栏图标栏的第四个按钮（`Ctrl+Shift+K`）打开的不是面板，而是**把整个内容区换成技能工作区**：左边技能列表、右边表单与正文。文档区被藏起来（`#app[data-skill="true"]`），打开或新建文档时自动退出技能视图。

- **来源不止 WorkBuddy**：内置扫四个位置（`~/.workbuddy/skills`、`~/.claude/skills`、`<工作区>/.workbuddy/skills`、`<工作区>/.claude/skills`），另外右上角「＋」可以手动添加**任意文件夹或 Markdown 文件**，写进 `settings.json` 的 `skillPaths`。列表按「项目技能 / 用户技能 / 手动添加」分组，来源用徽章标出。
- **内置根与手动目录的规则不同**：内置根只认 `SKILL.md`（否则 `references/` 里的资料会全部涌进列表，26 个技能变几百条）；手动目录读得松——含 `SKILL.md` 的目录算一个技能、它下面的文件都归这个技能，其余 `.md` 各自成为条目。所以指一个笔记文件夹进去，列出的是笔记；指一个技能包进去，看到的是那一个技能。
- **条目路径与登记路径是两回事**：条目 `path` 是它自己的位置（可能是一个笔记文件），`root` 才是用户登记的那个文件夹或文件。移除按钮删的是 `root`——第一版按 `path` 匹配，点了没反应。
- **路径要归一才认得出是同一个**：选择器返回 `C:/…`，目录遍历返回 `C:\…`，不归一的话同一个技能会同时出现在「项目技能」和「手动添加」两组。Rust 侧 `path_key`、前端 `samePath` 都做「去 `\\?\`、统一分隔符、忽略大小写」。
- **frontmatter 用行区间手术，不用 YAML 序列化器**：`parse_frontmatter` 把每个键记成 `KeySpan{key,start,end}`（行号，闭合 `---` 是最后一行），改一个值只替换它自己那几行，注释、空行、键的顺序、引号风格全部原样。用 `serde_yaml` 重新生成会把 `# 说明` 这类注释和手写格式全吃掉——那是改元数据，不是重排文件。
- **多行值写成字面块**：原来用 `|` 块或缩进写下的值，改完继续写 `key: |` 加缩进行；值里含 `": "` 才加双引号（全角冒号不触发），避免把普通文本变成需要转义的样子。
- **新增键插在闭合 `---` 之前**，按名字排序，用递增的插入位置保持顺序（第一版每个块都插在 `close` 原位，顺序反了）。
- 可编辑的只有 `name` / `description` / `description_zh` / `version` / `category` 与正文；其他键（`tags`、`examples_zh` 之类不认识的）只读展示，不提交、不改动。表单只提交**与基线不同**的字段，没动过的键连碰都不碰。
- **`name` 只有 `SKILL.md` 才锁死**：技能是按文件夹被发现的，名字必须与文件夹一致；普通 `.md` 没有这条规则，名字可以随便改。基线取的是表单里实际显示的值，否则没有 frontmatter 的文件一打开就显示「有未保存的更改」。
- **正文两种视图**：默认编辑（纯 textarea，指令文件里的缩进与代码围栏必须逐字保留），切到「预览」就用文档渲染器（`plan_for` → `renderPlan`）画成和文档一样的排版——同一套标题、列表、表格、代码块，没有第二套 Markdown 实现需要同步。预览容器把 `--vel-body-size` / `--vel-body-line-height` 调小，标题按比例缩放，不会在 500px 的列里显得过大。
- **预览借用了文档渲染器，所以要还回去**：`render.ts` 的高亮区间存在模块级 `codeRanges` 里，渲染预览会把它清空。关闭技能视图时若处在预览态，`resetCodeHighlights(#doc-render)` 把文档的代码块重新着色，否则回到文档会看到代码块掉色。
- 正文提交原样文本，不走 markdown 序列化——技能正文里的表格、代码块、特殊缩进都不会被重排。
- **保存前三条校验**：`description` 不能为空；`SKILL.md` 的 `name` 必须与目录名一致（否则 `NAME_MISMATCH`）；写盘前后各解析一次 frontmatter，原有键少一个就报 `LOST_KEY` 并拒绝落盘。CRLF 保留，写盘走 `atomic_write`（`.tmp` → rename）。
- textarea 会把 CRLF 归一成 LF，所以基线也要归一，否则 CRLF 文件一打开就是脏的（实测 `crlf-note.md`：修前「有未保存的更改」，修后「已保存」）。
- `Ctrl+S` 在技能视图内被拦下并转给 `saveSkill`（`stopPropagation`），不会去存后面的文档；`Esc` 先关技能视图，再轮到查找面板之类。

## 保存链路

1. 打开时 `open_document` 返回原文、plan、行结束符；每个块带 `segment` 与 `source`。
2. 编辑只把所在段标脏，未触碰的段永远用打开时的原文字节。
3. 保存时脏段由 `extract.ts` 还原成 block JSON，`serialize_blocks` 调用 `vellora_md::serialize_block` 生成 Markdown，再由 `splice_segments` 换回原文。
4. `save_document` 走核心的会话与冲突检查；`FILE_CHANGED` 返回冲突令牌，界面按两步确认提供「覆盖外部版本 / 重新加载」。
5. 行结束符按 Qt 的规则处理（`main_window.cpp:605`）：源码框内容归一后等于基线时返回**原始字节**；有改动则归一为 LF 再按 `lineEnding` 转回。所以 CRLF 文件只改一个字，其余行仍是 CRLF。

Markdown 生成没有第二套实现：前端不拼语法，只交结构。`cargo test --lib` 里的往返测试会遍历夹具的每个块，断言「plan -> block -> Markdown」与原文字节一致，防止这条链悄悄漂移。

## 撤销与重做

浏览器的撤销栈看不到结构改动（`innerHTML` 直改、`replaceWith`、勾选状态写在块 JSON 里），所以这里自己维护一条栈，单位与序列化一致——「段」：

- 一步 = 一个或多个段改动前后的 `innerHTML` 快照，外加光标的前后快照（子节点索引路径 + offset，恢复时按长度钳制）。
- 连续输入按 900ms 合并成一步（`beginTyping`），命令类改动一律 `beginCommand` 单独成步：加粗/斜体/删除线/行内代码、标题与正文、列表、引用、代码块、任务勾选、链接、图片、分隔线、剪切、回车与 Tab 缩进、粘贴。
- `Ctrl+Z` / `Ctrl+Shift+Z` / `Ctrl+Y` 全部走这条栈；恢复后重新给代码块着色，并重算脏标记——撤销回保存点时标题栏会自动回到「已保存」。
- 栈上限 200 步，切换文档或进入源码模式时清空。
- `document.execCommand` 只在两处保留：内联包裹/解包与追加兄弟块（图片、分隔线），因为这条路能产出正确的浏览器撤销项；替换整个段容器会清空既有历史，所以结构性命令一律「DOM 直改 + 段快照」。
- 源码模式仍是原生 textarea 撤销。

## 浮动工具条与右键菜单

- 划词后出现的工具条会在 `mousedown` 阶段 `preventDefault`，按钮不再抢走选区，于是同一个按钮可以连续点击来加粗、取消、再加粗；当前已应用的标记用 `[data-active]` 与 `aria-pressed` 标出来。
- 取消标记时不再依赖被移除节点上的边界点：先把选区换算成段内字符偏移，替换完节点再按偏移还原，所以点掉加粗后选区仍在、工具条不消失。
- 右键菜单 `context-menu.ts` 是唯一实现（文档区、文件树、输入框共用）：图标列 + 标签 + 右对齐快捷键 + 分隔线 + 危险项配色，边缘自动收进视口，支持上下键、`Esc`、点击外部/滚动/失焦关闭。文档区的项由命令表生成（见下节），共 22 项：剪切/复制/粘贴/全选，四种内联样式 + 文字颜色 + 清除格式，标题 1/2 与正文、代码块、分隔线，项目/编号/任务列表与引用，链接、图片、表格。3–6 级标题只放在面板与快捷键里——六种级别全塞进菜单会让它比窗口还高。
- 右键会先把光标落到点击处（`caretRangeFromPoint`），所以接着粘贴就粘在那一点上。
- 剪切/复制/粘贴走 Rust 侧的原生剪贴板（`clipboard.rs`），不依赖浏览器自己的复制行为——否则列表项会把标记字符一起带走。

## 命令表与格式面

`src/commands.ts` 是这份实现的单一来源：每个命令有 id、标签、快捷键、图标或字形、分组，是否进右键菜单。**工具面板、浮动工具条、右键菜单、键盘** 四处都从这张表取定义，所以一个命令不会「按钮上有、菜单里没有、快捷键又是另一套」。

- 快捷键在 `onEditorKey` 里对着表匹配，**先比 `code`**：同一物理键在中文/德文布局下产出的 `key` 不同，按 `key` 判会漏掉。
- 标题有两种语义：面板按钮 `h1…h6` 直接设定级别，快捷键 `Ctrl+Alt+1…6` 是**切换**（同级再按回正文）。这是 Qt 版的行为，不是在两处实现同一个功能。
- 对齐（左/中/右/默认）只出现在面板，写 `data-align`；`extract` 读它、`serialize_aligned` 写成 `<p align="…">`、`<h1 align="…">`，GitHub 认这两个属性，所以在白名单内。
- 文字颜色不限于预设色板：`color-picker.ts` 是 HSV 取色 + hex 输入 + 最近使用 8 格。内核 `Marks.color` 本来就存任意颜色，`normalize_hex` 只接受 `#rgb`/`#rrggbb`（`rgb()` 与颜色名会被丢掉），所以拾色器**只输出 hex**，`extract` 再把浏览器规范化后的 `rgb()` 折算回 hex。
- 改色只影响选中的那几个字：与选区**部分**相交的旧色段会先被拆开，选中段换新色，两侧按原色重包（`applyColor` 里的 `orphans` / `repaint`）。首版是「相交就整条 unwrap」，于是把一格里两个字中的一个改成绿色，另一个也跟着掉色。
- 一切偏移都在**最近的块容器**里算（`blockHost`：`td`/`th`/`p`/`h1…h6`/`li`/`blockquote`/`pre`/`.vel-seg`），不是整段。`Range` 边界落在元素上时 `offset` 是**子节点序号**，不是字符数——`offsetIn` 先把这一段展开成字符数再相加；`unwrapMark` 还原选区、`markSegment` 找段也用同一套，否则单元格里的操作会把 span 插进 `<tr>`。
- 插入表格用行列选择器（8 × 8），插入后光标落在首格，可直接打字；`Ctrl+Alt+T` 同效。
- 表格在工具面板有独立分区（`表格`），16 条命令：插入/删除整表，行上方/下方插入、删行、行上移/下移，列左/右插入、删列、列左移/右移，本列居左/居中/居右/默认。这些正好是 GFM 表格的全部自由度（`header` / `rows` / `align`），一条越界的都没有——合并单元格、列宽、单元格底色都没有 Markdown 写法，所以 `data-complex` 的表只读，命令会拒绝并说明原因。
- 分区按钮随光标：不在表内全部 `disabled`，状态行写 `行 2/3 · 列 2/3`；进表格时面板自己滚到该区（只滚 `.vel-tools`，不用 `scrollIntoView`，免得连带滚外层），只在「进/出」瞬间滚一次，用户手动滚过之后不再抢。
- 单元格里 `Tab` / `Shift+Tab` 走格（选中整格内容，直接打字即替换），`Enter` 被拦下并提示：GFM 一行就是一行，`<br>` 导出成 `\` + 换行会把这一行劈成两行，是真正的数据损坏，所以宁可拒绝。
- 表头行不能删、不能移，最后一行/最后一列不能被删——拒绝时给一句 toast，且**不占撤销记录**（先判后开步，否则 `Ctrl+Z` 会吃到一条空步）。

## 已验证

- `cargo check` / `cargo test --lib` 通过；`tsc --noEmit` 通过。
- 四列布局在 1030 × 650 下与规格一致：图标栏 48、侧栏 232、工具侧栏 188、顶栏 52 与三处断点。
- 界面入口去重（2026-12-04）：删掉顶栏与图标栏镜像的「侧栏」「查找」两个按钮、侧栏内的「文件 / 大纲」文字 tab。侧栏头部改成「当前视图名 + 关闭」，图标栏的 checked 态随侧栏开合与 tab 走；连点同一个视图按钮仍是收起/展开。快捷键回归：`Ctrl+\` 收起→`Ctrl+Shift+E` 展开文件视图→`Ctrl+F` 开查找→`Esc` 关，四步的 `data-open` / `data-tab` / 面板可见性全部正确。左边缘按像素核对：视图名、根目录名、文件树首行文字都在 x=64，关闭按钮与文件头图标右边缘都在 x=264（`scrollWidth == clientWidth`，无溢出）。
- 顶栏文件动作（2026-12-04）：`新建 / 打开 / 保存` 在左、文档名与状态在中、工具面板开关在右，顶栏只有一个保存入口。三个宽度实测：820（默认窗口）文件名 15 字刚好占满 99px 不截断、`文档/源码` 居中偏移 0；900 与 1030 下状态文字回来、名字仍不截断；三档 `scrollWidth == clientWidth`，无溢出无截字。窄窗（<900）状态文字让位给文件名，未保存状态由保存按钮的实心主态表达。
- 窄窗浮动面板（2026-12-04 修）：<1024 时侧栏与工具面板都是浮层，但它们原来**盖在正文上**——900px 宽的窗口里正文恰好整段落在 232px 的浮层底下，看上去就是「内容不见了」；工具面板更直接，`@media (max-width: 979px)` 里 `display: none`，按钮还亮着却永远不出现。现在浮层照样浮起（圆角 + 阴影），但正文按 `#app` 上的 `data-side-open` / `data-tools-open` 让出 `padding-left: 240px` / `padding-right: 196px`，正文永远露在面板之外，面板读作「浮在上面」而不是「挖掉一块」。实测 900 / 979 / 800：正文宽 341 / 420 / 241，`content.scrollWidth == clientWidth`；关侧栏 `padding-left` 归 0、侧栏滑到 x=-196，关工具面板 `padding-right` 归 0、面板滑到 x=912，再开都回来；1100（docked）四栏并排、padding 为 0。620 宽三栏塞不下，工具面板在那里改回覆盖（`@media (max-width: 779px)` 取消它的 padding），正文保住 281px，而不是被两侧挤压到 85px。
- 新建到重开的端到端：点「新建」→ 树行出现重命名框且只选中主名 → 输入「回归」（不带扩展名）→ 变成 `回归.md`、标题栏同步 → 打字后保存按钮转为实心 → 保存后落盘、按钮回落 → 切到别的文件再切回，内容还在；`Ctrl+N` 同效。脏文档下点「新建」先弹「未保存更改」，选取消不会在磁盘上留下文件。
- 打开夹具文档、渲染标题 / 段落 / 任务列表 / 嵌套列表 / 图片 / 引用 / 表格 / 代码块 / 行内图片，文件树与大纲正常。
- 代码块按 `code_highlight.cpp` 的三类 token 着色；语言标签不显示。着色走 CSS Custom Highlight API，DOM 不被改写，所以光标不受影响，代码块里打字立即重着色。
- 查找/替换：`Ctrl+F` 带入选中的单行文本、`Ctrl+H` 带出替换行、Enter 逐个跳转（当前命中为实心高亮）、`全部替换` 一次完成且每处各占一条撤销记录、`Esc` 关闭面板但保留查询词、切换文件时清空面板。
- 块结构快捷键与 Qt 版一致：`Ctrl+Alt+0…6` 标题级别（同级再按回正文）、`Ctrl+Shift+7/8` 有序/无序列表（同类再按退出列表）、`Ctrl+Shift+B` 引用进出一层、`Ctrl+Alt+C` 代码块往返。标题进列表时降为正文，对应内存模型里「列表项是正文字角色」；列表标记种类属于整个列表，所以异类切换改的是整表。序列化实测：`- 文本`、`1. 文本`、`> 文本`、返回正文后与原文逐字一致。
- 勾选任务项：点击标记在 `☑` / `☐` 之间切换、标记成为选区，状态写进块 JSON（不是改字符），保存后与原文逐字往返。
- 撤销覆盖面实测（真实 WebView2 窗口，CDP 驱动）：加粗 → 再点取消 → `Ctrl+Z` 回加粗 → `Ctrl+Shift+Z` 再取消；段落 → 标题 2 → 撤销回段落 → 重做回标题；插入分隔线 → 撤销消失；任务勾选 `☐ → ☑ → 撤销 ☐ → 重做 ☑`。每一步的段 HTML 与预期一致。
- 新增命令逐个实测（同一窗口）：H1/H4/H6/正文设定、居左/居中/居右/默认四态、插入 2×3 表格、任意色 `#1f6fb2`——每一步 `Ctrl+Z` 都能回退，对齐是「居中 → 居右 → 撤销回居中 → 再撤销回默认」，表格是「插入 1 张 → 撤销 0 张 → 重做 1 张」。
- 格式落的 md（落盘后直接读文件）：颜色写 `<span style="color:#0a7d5a">`（hex，不是 `rgb()`）、任务写 `- [ ]`、3×2 表格写三行管道表、居中写 `<p align="center">`；重新打开后颜色/任务/表格/对齐全部还原，再存一次文件字节不变。
- 表格分区逐条实测（真实窗口 + CDP，每条都跟着一次 `Ctrl+Z`）：`3×3` 起点，列右插 → `3×4` 且新列无对齐、原 `left/center/right` 未移位，撤销回 `3×3`；列左插、行下插、表头处"上方插入"（落在首条表体行，不会长成第二个表头）、行下移、列右移、本列居中，全部撤销可逆。守卫三条：`表头行不能删除`、`表格至少保留一行`、`表格至少保留一列`、`表头行不能移动`，均只出 toast、形状不变，随后的 `Ctrl+Z` 撤的是上一条真改动（不是空步）。新行会继承本列的 `data-align`——首版漏了，编辑器画成左对齐而重开文件是居中，属真 bug 已修。
- 浮动工具条：划词后出现并定位在选区上方，`[data-active]`/`aria-pressed` 跟随选区当前标记；连续两次点同一个按钮即为「加粗 → 取消」，两次之后选区仍在（取消时按字符偏移还原选区），工具条不会消失。
- 右键菜单：文档区 22 项按 6 组分隔，每项都有图标/字形与快捷键提示，白底 / 10px 圆角 / `--vel-shadow-modal`；`Esc` 与点击外部都能关闭；右键会先把光标落到点击处。
- 剪贴板：划词 → 菜单「复制」→ 在别处右键「粘贴」，文字按点击处插入（`write_clipboard` / `read_clipboard` 往返正常），复制后菜单自动关闭。
- 表格键盘与落盘：`Tab` 走格 `1/0 → 1/1 → 1/2`、`Shift+Tab` 回 `1/1`；单元格里按 `Enter` 只出提示、格内 HTML 未变、全表 `<br>` 数为 0。加一列填「新列」、加一行填「底行」后保存，磁盘上是 `| 名称 | 数量 |  | 备注 |` / `| :--- | :---: | --- | ---: |`——空单元格写两个空格、新列写 `---`、原有三列的对齐一个不差；重载窗口后 `4×4`、逐格文本与对齐与编辑器完全一致、状态「已保存」；进一格打 `Z` 再删掉（段变脏、文本不变）再存，文件 md5 不变。删整表 → `.vel-tablewrap` 归 0、表后段落还在、该段补一个空段落占位（否则这一段的块数会少一个），撤销可整张恢复。
- 表格区布局按像素核过：四行按钮在 137px 内 `clientWidth == scrollWidth`（无溢出），三键行 35×30、四键行 26×30，逐个 `scrollWidth == clientWidth`（无截字）；「对齐」的当前列按钮带 `[data-active]` 高亮；居中列的字形中心偏差实测 0px（左 −22 / 右 +22），不是只有计算样式对。
- 脏标记跟随撤销：撤销回保存点时状态自动回到「已保存」，保存按钮退回普通态。
- 单元格里的竖线（2026-12-04，内核改动后实测）：在单元格里打 `5|6`，DOM 保留半角竖线、不弹 toast、表仍是 `3×3`；保存后磁盘是 `| 香蕉 | 5\|6 | 一般 |`，颜色 span 里同理写 `a\|b`；重载后逐格文本 `a|b` / `5|6`、`computed` 颜色仍是 `rgb(192, 57, 43)`、状态「已保存」；再弄脏一次并保存，文件 md5 不变（`\|` 不会被二次转义成 `\\|`）。
- 单元格里的格式操作（同一窗口，每步核对 `3×3` 未变）：整格加粗 → `<strong>新鲜</strong>`；再点一次取消 → 文本还原、选区仍在格里、`strong` 计数为 0；整格上色红 → 首字改绿 → `<span 绿>新</span><span 红>鲜</span>`（邻居保色）；清除首字颜色 → `新<span 红>鲜</span>`；`Ctrl+Z` 回到整格红。跨格选区点色板被拒绝，颜色数与结构都不变。
- 源码模式：只读打开 CRLF 文件不报脏；未修改保存后文件字节不变；改一个字保存后换行符仍是 CRLF。
- 单实例转交：首实例打开 `document.md`，第二实例带 `code.md` 启动 → 第二个进程退出，首实例切到 `code.md`；带 `--source` 转交会切到源码模式。
- 新建文件：按钮落在选中的文件夹，选中的是文件就落在它所在的目录（没有选中时落在工作区根，不再把根当成文件去截断路径）；建好后立刻进入重命名。三种情况实测：选中 `sub/`、选中 `sub/note.md`、什么都不选，分别落在 `sub/` 与工作区根，重命名框都出现，改完名标题栏与磁盘一致。
- 导出 PDF（2026-12-04，真实窗口 + CDP 直连 `export_pdf`）：A4 纵向出 595×842pt、首个文本块 x=72pt（25.4 毫米边距生效）、无页眉页码；同一文档换 Letter 横向后 792×612pt、边距 36pt（12.7 毫米）；长文档 6 页，每个小节标题都与它的首段同页（页尾没有孤立标题），第 2 页首行是「第 3 节」。逐页渲染看过：标题、列表、引用竖线、表格、代码块灰底、行内颜色都在，没有被裁切或溢出。
- 导出 Word（同一轮）：`buildDocx` 的产物用 python-docx 读回——页面 210×297 毫米、四边 25.4 毫米、`Heading 1/2/3` 样式正确、表格 4 行 3 列且单元格里的 `5|6` 原样、代码 Consolas 9pt、加粗/斜体/颜色都在；两个有序列表的 `numId` 分别是 2 与 3，各自从 1 开始。`export_docx` 写盘的 10203 字节与源文件逐字节一致。
- 导出弹窗：900 / 620 两个宽度下完整落在窗口内（`scrollWidth == clientWidth`），选项行不换行错位；`<1024` 顶栏的导出按钮只留图标，文件名与状态仍完整；点「导出」后按钮变「导出中…」并禁用，说明走到了系统保存对话框。
- 撤销栈跨保存与跨模式：真实按键（CDP `Input.insertText`，不是 `execCommand`——后者不派发 `beforeinput`，历史根本不会入栈）打一个字符 → `Ctrl+S` → `Ctrl+Z` 回到保存前的文本、状态变「有未保存的更改」→ `Ctrl+Shift+Z` 回到保存后的文本、状态自动变回「已保存」；源码模式往返但没改字，回来 `Ctrl+Z` 仍能撤销；在源码框里真的改了字，回来时栈按预期清空（不会把早先的编辑撤成乱序）。
- 新建即用即弃：刚建出的空文件在切走或关闭时被核心删掉（`removeEmptyMarkdown` 只删仍是空的普通文件），重命名过的不再算“新文件”。实测「新建 → 切到别的文件 → 磁盘上消失」与「新建后打字但未保存 → 选不保存并切换 → 磁盘上消失」。
- 便携模式：exe 旁放 `portable.txt` 后设置写到同目录 `settings.json`，关闭时落盘。
- 知识库视图（2026-12-06，1100 × 800 真窗口）：`Ctrl+Shift+F` 切到 pane、图标栏 checked 跟着走；筛选胶囊「全部 / 笔记 / 项目 / ＋」渲染成 `2 个知识库 · 5 篇`；查「索引」5 条 2ms，首条片段带 1 个 `<mark>`；点「项目」后只剩 2 条；查「量子退火」走空态；单字「库」仍是 5 条——线性兜底真的在跑。压测同一份语料 3000 篇：建索引 1097ms、单查询约 40ms、backlinks 1ms。
- 搜索结果跳转：点结果后 `data-jump = "hit:3:1"`、目标段落闪一次并在 1.2 秒后自动清除、侧栏保持打开、工具面板不会被顶掉。
- 反向链接（同一窗口）：`索引设计.md` 被两篇引用，面板读作「2 篇」并列出「导出链路」「项目约定」（一篇用 `[t](path)`、一篇用 `[[wiki]]`），点第一条跳到 `导出链路.md`、`data-state` 仍是 `document`。
- 技能视图（2026-12-06）：26 个技能按「项目技能 / 用户技能」分组，探针技能读出 `name` / `description` / `version` / `category`，正文含表格与代码块，未知键 `examples_zh` / `tags` 只读展示、`2 个文件`、来源徽章「项目」。改一个字段立刻 `data-primary=true` + 「有未保存的更改」，保存后回 `false` + 「已保存」，切走再切回是从磁盘重读（`reloaded: true`）。
- 技能写回逐项比对（Python 读盘 10 项全 PASS）：注释行、`name`、`version`、`category`、`examples_zh` 的两行列表、未知键 `tags`、正文的表格/代码块/标题全部原样，只有被改的 `description` 那一行变化。
- 技能视图窄窗（740 / 900）：表单与列表都不溢出，`scrollWidth == clientWidth`。顺手修掉一个既有 bug——浮层侧栏收起时只平移了 `-100%`，没算它左边那 48px 图标栏，740 宽下右缘还有 36px 留在屏内，技能视图左侧就露出一条残片。改成 `translateX(calc(-100% - 64px))` 后实测 `sidebar.x = -240`、宽 232，右缘 `-8`（完全在屏外），截图里左边缘干净。
- 手动来源（2026-12-06 第二轮）：三种形态同时登记——`notes/`（3 篇笔记，各自一条）、两个单独文件（`single-note.md` / `crlf-note.md`）、`<ws>/.workbuddy/skills`（与内置项目根**去重成 1 条**，不再两组各一份）。分组「项目技能 / 用户技能 / 手动添加」正确，技能包里的 `references/notes.md` 没有漏进列表；`settings.json` 的 `skillPaths` 与列表一一对应。
- 移除手动来源：点「导出链路」那行的 ×，三篇笔记同时从列表消失、`settings.json` 里 `C:/vellora-probe/notes` 被摘掉，而磁盘上的三个文件一个不少。
- 正文预览：`single-note.md` 渲染成 2 个标题 / 1 张表 / 1 个代码块 / 1 个列表，代码块里没有残留的 ``` 围栏；探针技能正文同样渲染出表格、代码、列表。「编辑 / 预览」互斥，切回来 textarea 立即可编辑。
- 预览会借用文档渲染器，所以关闭技能视图后要还回去：文档里有 1 个代码块、`CSS.highlights` 的 `vel-code-strong` 有 2 段 → 进预览（`codeRanges` 被清空）→ 关闭视图 → 仍是 2 段，`restored: true`。不调 `resetCodeHighlights` 的话回到文档会看到代码块掉色。
- CRLF 文件（`crlf-note.md`，11 个 CRLF）：打开即「已保存」，不是「有未保存的更改」；正文里是 LF（textarea 归一），保存后磁盘仍是 CRLF。
- 没有 frontmatter 的文件改一个字段：保存后补出 `--- / description: … / ---`，正文逐字不动，闭合标记后只多一个空行（和技能包同一套规则）。
- 740 宽：右上「＋」弹出 236×73 的菜单，两行「添加文件夹… / 添加 Markdown 文件…」完整落在窗口内；「编辑 / 预览」右缘 722 < 740，不挤压标题行。
- **原生选择框不可自动化**（和系统保存框一样，「＋ → 选择」这一段只能人工点）：验证走「预置 `settings.json` 的 `skillPaths` → 列表正确」+「点 × 移除 → 设置与列表同步」，外加点击「＋」确认菜单两行都在。
- 图标（2026-12-08 换代）：`icon.ico` 10 帧（16…256）全部为 PNG 载荷，解包后逐帧尺寸正确；母版是圆头笔画的 `#`、上横朱色，256 帧在浅/深任务栏底上都能读出「井字 + 一道朱色横」，32px 仍可辨笔画间隙，16px 退化为圆角深块加一道亮线（这个尺寸只能保轮廓）。**嵌入校验**：用 `tools/verify-ico-in-exe.mjs` 拿 `icon.ico` 的实际帧数据去 `vellora-tauri.exe` 里搜，16/32/48/256 各命中 1 次——说明新图标真的进了资源段，而不是只换了磁盘上的文件。

## 尚未接完

- **文件关联**：注册表 / 安装包层面未做，`Open with` 手动传参可用。
- **IME 与读屏**：离屏回归无法覆盖，需要在真机验收（规格 07）。
- **打包**：`tauri.conf.json` 已配 NSIS 与便携模式，但安装包、卸载、SmartScreen 未实测。
- **文档未覆盖的取舍**：松散引用（`>` 空行）被重新序列化时会收紧，这是 `md` 模型没有 loose 标记导致的，Qt 版同样如此；复杂表格（合并单元格）在 Web 端只读，避免丢失 `spans`。
- **表格单元格里的 `|`**：`export::write_table` 原来把单元格内联原样拼进管道表，`escape_text` 也不转义 `|`（Qt 版同样），「a|b」存盘会变成三列并在重开时丢字。2026-12-04 改了内核：`write_table` 走新的 `write_cell`，把序列化结果里的 `|` 一律写成 `\|`（GFM 在行内解析之前就按未转义的管道切格，所以代码段里的 `|` 也必须转义）。解析端 `pulldown-cmark 0.13` 本来就把 `\|` 还原成 `|`，文本、代码段、颜色 span 三种情形都实测往返一致。前端那段把 `|` 换成全角 `｜` 的兜底已撤掉。
- **对齐的历史包袱**：`serialize_blocks` 原来只调 `serialize_block`，`align` 在保存时被丢掉（屏幕上看着是居中的，存盘就没了）。现在按 `plan::alignment_field` 走 `serialize_aligned`，与 `commit_edits` 一致。
- **源码模式的撤销**：文本框里仍是 textarea 的原生行为，文档模式的段快照与它互不相通。切过去看一眼再回来，文档模式的栈保留（`state.sourceEntry` 记着进入时的文本，回来的文本与它相同就视为没编辑，走 `renderDocument({ preserveHistory: true })`）；真在框里改了字，两套编辑就无法线性合并，栈按预期清空，而不是把早先的步骤撤成乱序。
- **新建后的重命名框曾经完全不出现**（2026-12-04 修）：`adoptDocument` 里那次 `void loadTree(...)` 先把 `#file-tree` 清空、再异步填回来，`createFile` 紧跟其后的 `findRow` 正好落在空窗里，拿到的是占位节点（`isConnected` 为假），于是重命名被静默跳过，只留下一个 `未命名.md`。现在 `adoptDocument` 返回 Promise 并 `await` 树刷新，`discardFreshFiles` 的刷新也改成等待；顺带把重命名输入框改成只选中主文件名，并在用户没写扩展名时补回原扩展名——内核的 `validate_new_name` 要求 `.md`，否则输入「周报」会直接报 INVALID_NAME。
- **保存会清空撤销栈**（2026-12-04 修）：`saveDoc` 成功后重跑 `renderDocument` 更新基线，历史却按段索引存，所以那句无条件 `history.reset()` 让保存前的编辑再也撤不回来。现在 `renderDocument({ preserveHistory: true })` 只在**段结构完全一致**（`.vel-seg` 的 `data-seg` 与标签名逐个相同）时才保留栈——索引一旦错位就会恢复错段落，所以宁可清空；保存本身不改结构，于是保存后 `Ctrl+Z`、`Ctrl+Shift+Z` 都正常，撤销时 `reconcileDirty` 还能把状态自动切回「已保存」。
- **`keepExpanded` 曾经是个空参数**（2026-12-04 修）：`loadTree(root, true)` 只是不清空 `state.tree.expanded`，但 `appendDirectory` 从头到尾没读过这个集合，所以每次刷新（打开文件、新建、重命名）都把目录折叠回去。现在渲染时遇到 `expanded` 里的目录就递归展开并补上 `data-expanded` 与 holder，`expandToDirectory()` 才有意义，新建在子目录里也能直接看到行。
- **知识库索引是「打开时加载 + 保存后重建」，不做增量**：改一个文件会重建整个库（3000 篇 1.1 秒）。千篇级可以接受，再大就要按 mtime 只重算变化的那几篇、或者把 posting 存成分块文件，那样 JSON 单文件的路子就走不下去了。
- **技能视图只编辑 `SKILL.md`**：包里的 `.py` / `.json` 只列出文件名（`2 个文件`），不给编辑器——它们不是 markdown，`read_markdown_file` 也会按后缀拒掉。
- **只认 `SKILL.md` 这一种布局**：单个 `.skill` 文件、`skill.yaml` 之类别的命名都没有扫。要扩就得在 `skills.rs::skill_roots` 旁边加一份「候选文件名 → 解析器」的表，别在这里长 `if`。
- **命令面板 / 斜杠命令 / 块上下移动 / 字数统计**：还没做。`commands.ts` 已经是它们的底座，加的时候不要再写第二套分发。
- **窄于 780 时工具面板会盖住正文右侧**：三栏在 620px 的窗口里无法共存，取舍是「侧栏让位、工具面板覆盖」——正文至少可读，工具面板是一次性的、顶栏一按就收。真要做到两边都不挡，得把窄窗的浮层改成抽屉 + 互斥（打开一个自动收起另一个），那是交互层的改动，先记在这里。
- **表格的模型边界**：表格不能「不带表头」——GFM 管道表必须有表头行，所以表头行只能改字不能删，UI 也就不提供「切换表头」这种会产出非法 Markdown 的开关。
