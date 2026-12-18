# Loom（织境）· 已知 Bug 追踪台账

> 本文档**专门记录与跟踪软件缺陷（Bug）**，与新功能路线图 [upgrade-plan.md](upgrade-plan.md) 职责分离：
> - **新功能 / 深化需求** → 走 `docs/upgrade-plan.md`
> - **故障 / 体验缺陷 / 回归问题** → 统一登记在本台账，按优先级修复并在验证后迁入「已修复归档」。

---

## 1. 待修复 Bug 清单

| 编号 | 模块 | 现象描述 | 预期行为 | 发现日期 | 状态 |
|---|---|---|---|---|---|
| **BUG-019** | §3.6 阅读器目录 | 阅读小说时打开目录抽屉，目录搜索栏（`#rdTocSearch`）无法输入文字 | 目录搜索栏可正常聚焦与输入中文/英文关键词，实时筛选章节列表 | 2026-12-14 | 🔴 待修复 |
| **BUG-020** | §3.5 影视播放器 | 看影视剧时点击「全屏」按钮表现异常（无法正常进入真全屏、画面/布局不对，或进入全屏后自动秒退出全屏） | 点击全屏后播放器稳定铺满屏幕（含宿主窗口全屏切换、不自动退出，按 `Esc` 或按钮可正常退出） | 2026-12-14 | 🔴 待修复 |
| **BUG-021** | §3.5 影视播放器 / 全屏 | 点击影视「全屏」进入全屏时软件直接闪退 | 点击全屏后稳定进入全屏播放且不闪退，按 `Esc` 或按钮可正常退出 | 2026-12-14 | 🔴 待修复 |
| **BUG-022** | §3.5 影视播放器 / 代理 | 影视播放几分钟会卡死，需稍微拖一下进度条才可以接着播 | 长时间连续播放流畅不断流；遇短网络抖动、广告剔除切点或分片间隙自动恢复，无需人工拖进度条 | 2026-12-15 | 🔴 待修复 |
| **BUG-023** | 性能 / 内存占用 | 多处创建独立 `CoreWebView2Environment`（白吃 150–300 MB），辅窗隐藏态未休眠，且纯壁纸场景 Node 边车常驻 | 合并共享 WebView2 Environment（隔离场景按需创建、用完释放），隐藏态调用 `TrySuspendAsync()`，纯壁纸不听歌时 Node 边车按需懒启动 | 2026-12-18 | 🔴 待修复 |
| **BUG-024** | §3.7 音游壁纸交互 | 切到音游壁纸时默认 `rhythm_enabled=0` 且无清晰交互引导，未用内置播放器放歌时看似“假死/无反应” | 面板或壁纸右下角提供“一键开启并进入游玩”引导，未放歌时明确提示“需使用 Loom 内置音乐播放” | 2026-12-18 | 🔴 待修复 |
| **BUG-025** | §3.4B 灵动岛 × §3.5 桌面投放 | 桌面投放追剧时，灵动岛切换下一集进度条不从头开始；另需排查网页新一集默认暂停是否导致嗅探失败 | 切换下一集后灵动岛进度条正确重置并随新集进度同步；网页默认暂停状态下嗅探仍能稳定捕获媒体流 | 2026-12-18 | 🔴 待修复 |

---

## 2. 待修复详情与排查线索

### BUG-019 · 阅读小说时目录搜索栏打不了字
- **模块**：§3.6 小说/漫画阅读器（`ui/js/views-reader-page.js`）
- **现象**：阅读小说期间打开目录抽屉，点击目录搜索框「筛选章节标题…」无法输入文字。
- **排查线索**：
  - `ui/js/views-reader-page.js` `tocDrawerHtml()` 渲染了 `<input class="rd-input" id="rdTocSearch" ...>`，需排查 `input` 事件绑定、每次输入是否触发整页重绘导致失焦/重置 `value`，以及全局快捷键或抽屉焦点/样式拦截问题。

### BUG-020 · 看影视剧时点击全屏不对 / 自动秒退出全屏
- **模块**：§3.5 影视播放器（`ui/js/views-video-player.js` / `ui/js/views-video-overlay.js` / `ui/video.css` / `src/MainWindow.cs` / `src/MainWindow.Video.cs`）
- **现象**：观看影视剧时点击全屏按钮，全屏效果不对，且进入全屏后会自动秒退出全屏。
- **根因**：
  - `WebView2CompositionControl` + `AllowsTransparency` + `WindowChrome` 宿主在 `ContainsFullScreenElementChanged` 内调整窗口尺寸/边框后，Chromium 内部会判定失去聚焦或布局重排从而立即撤回 DOM `requestFullscreen()`，形成进入即秒退循环。
  - 此前 `src/MainWindow.cs` `ScheduleSaveBounds()` 的 400ms 定时器及 `ui/app.js` 后台状态推送重建 `<video>` DOM 也会导致退出全屏。
- **修复进展**：改由宿主主导全屏协议（前端发 `{ cmd: "video", action: "setFullscreen" }` 并切换 `.vid-host-fullscreen` 样式铺满视口，宿主置入全屏并在 `_hostFullScreenOwned` 期间屏蔽 WebView2 DOM 全屏反控、支持 `PreviewKeyDown` `Esc` 退出并回传 `videoFullscreenState`）；已补齐单测，待真桌面实测后归档。

### BUG-021 · 影视全屏时软件闪退
- **模块**：§3.5 影视播放器 / WPF WebView2 全屏切换（`src/MainWindow.Video.cs`、`src/MainWindow.cs`、`ui/js/views-video-player.js`）
- **现象**：观看影视剧点击「全屏」时，软件直接闪退。
- **修复进展**：`OnContainsFullScreenElementChanged` 与 `RestoreFromWebFullScreen` 已补充全链路 `try/catch` 兜底、进入全屏前停掉 `_boundsTimer`，并对 `_preFullscreenBounds` 做 `NaN`/`Infinity` 防护；待真桌面实测验证后归档。

### BUG-022 · 影视播放几分钟卡死、拖一下进度条恢复
- **模块**：§3.5 影视代理与播放内核（`core/index.mjs`、`core/video-proxy.mjs`、`ui/js/views-video-overlay.js`、`ui/js/views-video-player.js`、`src/VideoSurfacePage.cs`）
- **现象**：影视剧正常播放几分钟后会突然卡死不动，手动稍微拖动一下进度条即可接着播。
- **根因**：
  1. `core/index.mjs` 未放开 Node 18+ 默认 `server.requestTimeout = 300000`（5 分钟强制断开长连接）；且 `core/video-proxy.mjs` 在收到响应头后未 `req.setTimeout(0)`，上游暂停读取超过 15 秒会被断开，且缺失 `upstream.stream` 的 `error`/`aborted` 下游清理、`filterM3u8Ads` 内联 `patterns` 剔除片段也未插入 `#EXT-X-DISCONTINUITY`。
  2. 前端 `Hls.js` 未设置点播缓冲与容洞参数（`backBufferLength` / `maxBufferHole` / `nudgeMaxRetry`），且 `NETWORK_ERROR` / `bufferStalledError` 与长期 `waiting` 卡死缺少跳洞/重拉/看门狗自愈。
- **修复状态**：已修复代码并补齐单测，待真桌面实测后归档。

### BUG-023 · 多套 WebView2 进程树与常驻服务内存偏高
- **模块**：性能 / 内存专项（`src/MainWindow.cs`、`src/Sources.cs`、`src/VideoCastWallpaper.cs`、`src/LyricOverlay.cs`、`src/ReaderFloat.cs`、`src/Core.cs`）
- **现象**：`MainWindow.cs`、`Sources.cs`、`VideoCastWallpaper.cs` 创建了 3 套独立的 `CoreWebView2Environment`，多拉起多套 Chromium 浏览器 + GPU + 网络进程（额外占用约 150–300 MB 内存）；控制面板隐藏到托盘或歌词/阅读器等辅窗不用时未主动休眠；仅用壁纸不听歌时 Node 边车仍常驻占用约 50 MB 内存。
- **优化方向**：
  1. 合并共享 `CoreWebView2Environment`（确实需要隔离的场景才按需创建、用完释放）。
  2. 控制面板隐藏到托盘、歌词/阅读器等辅窗不用时，主动调用 WebView2 `TrySuspendAsync()` 让渲染进程休眠。
  3. 只用壁纸不听歌时，支持 Node 边车按需懒启动。

### BUG-024 · 音游壁纸“假死”交互体验
- **模块**：§3.7 音游壁纸与宿主引导（`src/RhythmEngine.cs`、`wallpapers/音游-霓虹轨道/index.html`、`wallpapers/音游-歌词律动/index.html`、`ui/`）
- **现象**：用户切到音游壁纸时，因 `rhythm_enabled` 默认为 `0` 且需要二次进入游玩态，叠加未使用 Loom 内置播放器放歌时无明显提示，导致内测用户误以为音游壁纸无反应或功能损坏。
- **预期与排查线索**：
  1. 当 `rhythm_enabled=0` 且切到支持音游的壁纸时，在面板或壁纸右下角提供清晰的**一键开启并进入游玩**引导（而非静态提示）。
  2. 未播放音乐时明确提示“需使用 Loom 内置音乐播放”，杜绝“以为坏了”的反馈。

### BUG-025 · 桌面投放追剧切换下一集灵动岛进度条未归零 & 暂停态嗅探排查
- **模块**：§3.4B 灵动岛 × §3.5 桌面投放 / 嗅探（`src/VideoCastWallpaper.cs`、`src/DynamicIsland.cs`、`src/DynamicIslandWindow.cs`、`src/VideoSniffer.cs`、`src/MainWindow.Video.cs`）
- **现象**：
  1. 桌面投放追剧时，在灵动岛切换下一集后，进度条没有从头开始归零。
  2. 怀疑此前部分影视网页嗅探失败的原因，可能是网页打开/切换新一集后默认处于暂停状态、未触发播放请求或媒体事件。
- **排查线索**：
  - 核查桌面投放切集时灵动岛播放状态快照（`positionMs` / `durationMs`）的重置与推送时机。
  - 核查 `VideoSniffer.cs` 离屏加载网页嗅探时，对默认暂停（未自动 `play()`）页面的触发与监听逻辑。

---

## 3. 已修复归档（近期）

| 编号 | 模块 | 问题描述 | 修复提交 | 状态 |
|---|---|---|---|---|
| **BUG-000a** | 歌词渲染层 | 桌面运行状态下屏幕中央出现连续横向栅栏/拖尾状残影 | `7768b69` | ✅ 已修复 |
| **BUG-000b** | 面板 UI | 主窗口外框右上角/左下角边框线断裂、音乐库内层列表缺圆角、子标签行位置偏上 | `7768b69` | ✅ 已修复 |
| **BUG-000c** | AI 歌词动画排版 | AI 生成歌词动画字号过大（演职员/长行）与超屏裁切问题 | `dae7fad` | ✅ 已修复 |
| **BUG-001** | 弹窗 / 通知层级 | 软件报错弹窗与提示通知被主控制面板遮挡（已通过 `Dialogs.cs` `MB_TOPMOST`/`IWin32Window` 置顶与 Owner 绑定、托盘告警兜底及 `.toast` 高层级修复） | `671c514` | ✅ 已修复 |
| **BUG-002** | §3.4A 玻璃收纳盒 | 玻璃收纳盒展开 / 收起动画节奏过快（已延长至 260–420ms 含子项交错入场与 60fps GPU 合成） | `ae8b1f9` | ✅ 已修复 |
| **BUG-003** | §3.4A / §3.4B 滚动条 | 收纳盒与灵动岛 `ScrollViewer` 使用系统默认亮色宽滚动条（已替换为 7px 无箭头暗色半透明玻璃细滚动条） | `ae8b1f9` | ✅ 已修复 |
| **BUG-004** | §3.4A / §3.4B 清晰度 | 收纳盒与灵动岛在高 DPI 下文字、描边与图标发虚（已分离光晕层、启用 Display 文本模式并升级 `SHIL_JUMBO`/`EXTRALARGE`） | `ae8b1f9` | ✅ 已修复 |
| **BUG-005** | §3.4A / §3.4B UI 交互 | 一级入口形态、自适应扇形展开与灵动岛大卡片视觉重做（已完成纯图标总入口、5 象限扇形展开、4 动画二级分类及灵动岛大卡片中转搁板） | `ae8b1f9` | ✅ 已修复 |
| **BUG-006** | §3.4B 顶部灵动岛 | 灵动岛缺少微信等消息提醒能力（已支持微信 3.x/4.x `Weixin.exe` 多路监听、隐私遮罩、点击拉起窗口与零开销开关） | `ae8b1f9` / `a48cab6` | ✅ 已修复 |
| **BUG-007** | §3.4B 顶部灵动岛 | 灵动岛来消息时的提示动效不够明显（已增强弹出、呼吸微光与弹性脉冲过渡） | `d21cb8f` | ✅ 已修复 |
| **BUG-008** | §3.4B 顶部灵动岛 | 全屏状态下灵动岛隐身导致新消息无法弹出提醒（已支持不抢焦点临时置顶弹出与超时退回隐身） | `d21cb8f` | ✅ 已修复 |
| **BUG-009** | §3.4B 顶部灵动岛 | 灵动岛展开大岛中「常用应用」占比过小（已调整为与文件中转搁板约各占一半空间） | `d21cb8f` | ✅ 已修复 |
| **BUG-010** | §3.4B / §3.4A 常用应用 | 灵动岛与收纳体系「常用应用」列表不支持自行编辑（已支持添加、删除、排序与持久化保存） | `d21cb8f` | ✅ 已修复 |
| **BUG-011** | §3.4B / §3.4A 灵动岛与收纳盒 | 从灵动岛与收纳盒打开软件触发进程内外壳扩展崩溃、鼠标失控且目标软件打不开（已改为进程外 `explorer.exe` 拉起、`450ms` 去抖与 12px 拖出阈值） | `ff63bc9` | ✅ 已修复 |
| **BUG-012** | 阅读器 & 影视源调试器 | 写源工作台与调试器点击按钮无响应（已补全 `ui/app.js` 全局 click `closest(...)` 白名单，并加固 `runDebug()` JSON 校验提示与 `.catch` 兜底） | `508f6c4` | ✅ 已修复 |
| **BUG-013** | §3.6 阅读器目录分页 | 长篇目录被截断在 200 章 / 前端 120 章（已提升至 200 页上限、支持多页并发/缓存与完整目录展示） | `b5b104c` | ✅ 已修复 |
| **BUG-014** | §3.5 影视嗅探 / HLS 播放 | 解析页 `?url=...m3u8` 被误嗅探导致 `HLS 播放失败：manifestParsingError`（已收口为按 URL 路径与响应 MIME 校验媒体流） | `acd1c30` | ✅ 已修复 |
| **BUG-015** | §3.5 影视源过盾 / 人机验证 | 影视模块未接入手过人机验证且不识别 HTTP 200 `<title>人机验证</title>` 页面（已全链路接入 WebView2 过盾桥、双端人机验证识别，及离屏 `isPrimaryTarget` 隔离第三方子资源误拦截） | `1b26dc2` | ✅ 已修复 |
| **BUG-016** | AI 工作台 / 写源入口 | 阅读器与影视写源 AI 能力未统一收口到一级导航「AI 工作台」（已统一整合到「AI 工作台」页面，并与阅读器/影视源管理联动） | `7d4f96f` | ✅ 已修复 |
| **BUG-017** | §3.6 阅读器进度持久化 | 阅读小说/漫画后无法可靠保存章节与页内位置（已修复进度持久化、`scrollRatio` 恢复及 `core/reader.mjs` 落库逻辑） | `7d4f96f` | ✅ 已修复 |
| **BUG-018** | §3.4B 灵动岛 × §3.5 桌面投屏 | 影视投屏桌面及小窗时灵动岛缺少可拖动进度条（已新增灵动岛影视进度条展示与 `seek` 实时控制） | `7d4f96f` | ✅ 已修复 |
