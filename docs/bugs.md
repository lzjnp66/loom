# Loom（织境）· 已知 Bug 追踪台账

> 本文档**专门记录与跟踪软件缺陷（Bug）**，与新功能路线图 [upgrade-plan.md](upgrade-plan.md) 职责分离：
> - **新功能 / 深化需求** → 走 `docs/upgrade-plan.md`
> - **故障 / 体验缺陷 / 回归问题** → 统一登记在本台账，按优先级修复并在验证后迁入「已修复归档」。

---

## 1. 待修复 Bug 清单

| 编号 | 模块 | 现象描述 | 预期行为 | 发现日期 | 状态 |
|---|---|---|---|---|---|
| **BUG-019** | §3.6 阅读器目录 | 阅读小说时打开目录抽屉，目录搜索栏（`#rdTocSearch`）无法输入文字 | 目录搜索栏可正常聚焦与输入中文/英文关键词，实时筛选章节列表 | 2026-12-14 | 🟡 已修待实测 |
| **BUG-020** | §3.5 影视播放器 | 看影视剧时点击「全屏」按钮表现异常（无法正常进入真全屏、画面/布局不对，或进入全屏后自动秒退出全屏） | 点击全屏后播放器稳定铺满屏幕（含宿主窗口全屏切换、不自动退出，按 `Esc` 或按钮可正常退出） | 2026-12-14 | 🔴 待修复 |
| **BUG-021** | §3.5 影视播放器 / 全屏 | 点击影视「全屏」进入全屏时软件直接闪退 | 点击全屏后稳定进入全屏播放且不闪退，按 `Esc` 或按钮可正常退出 | 2026-12-14 | 🔴 待修复 |
| **BUG-022** | §3.5 影视播放器 / 代理 | 影视播放几分钟会卡死，需稍微拖一下进度条才可以接着播 | 长时间连续播放流畅不断流；遇短网络抖动、广告剔除切点或分片间隙自动恢复，无需人工拖进度条 | 2026-12-15 | 🔴 待修复 |
| **BUG-025** | §3.4B 灵动岛 × §3.5 桌面投放 | 桌面投放追剧时，灵动岛切换下一集进度条不从头开始；另网页新一集默认暂停需手动点屏幕中央才能触发嗅探 | 切换下一集后灵动岛进度条正确重置并随新集进度同步；网页默认暂停状态下自动可信点击播放并稳定捕获媒体流 | 2026-12-18 | 🟡 已修待实测 |

---

## 2. 待修复详情与排查线索

### BUG-019 · 阅读小说时目录搜索栏打不了字
- **模块**：§3.6 小说/漫画阅读器（`ui/js/views-reader-page.js`、`ui/js/views-reader.js`、`ui/reader.css`）
- **现象**：阅读小说期间打开目录抽屉，点击目录搜索框「筛选章节标题…」无法输入文字。
- **修复进展**：已拆出 `PW.updateReaderTocList()` 仅增量更新 `#rdTocList`、不再整页重绘导致 `#rdTocSearch` 失焦，`.rd-input` 已加 `user-select: text` 并支持 `Esc` 先清空再关闭；已补齐单测（提交 `0698c23`），待真桌面实测后归档。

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

### BUG-025 · 桌面投放追剧切换下一集灵动岛进度条未归零 & 暂停态嗅探失败
- **模块**：§3.4B 灵动岛 × §3.5 桌面投放 / 嗅探（`ui/js/views-video-player.js`、`src/MainWindow.Video.cs`、`src/VideoSurfacePage.cs`、`src/DynamicIslandWindow.cs`、`src/VideoSniffer.cs`）
- **根因**：
  1. **切集进度残留**：`views-video-player.js` 销毁旧播放器前先重设了 `st.epIndex` 再调 `videoSaveProgressNow`，且新剧集嗅探期间未清空旧进度，导致 `MainWindow.Video.cs` / `VideoSurfacePage.cs` / `DynamicIslandWindow.cs` 沿用上一集 `currentTime` / `duration`。
  2. **暂停态嗅探失败（真机复现确认）**：部分站点在用户点击屏幕中央播放器前不加载 `<video>.src`；此前 JS `el.click()` 属于 `isTrusted=false` 合成事件、无法点击无 `.click()` 方法的 `<svg>` 按钮、点不到 `<video>` 上层兄弟遮罩，且 `playSel` 误过滤含 `pause/暂停` 字样的播放暂停复用按钮（如 `title="播放/暂停"`），同时 `isVerifyPage()` 会误命中隐藏评论验证码 DOM。
- **修复进展**：
  1. 切集进度归零闭环（提交 `07541aa`）：**真桌面实测通过**。
  2. 暂停态自动播放升级（`src/VideoSniffer.cs`）：新增 WebView2 CDP `Input.dispatchMouseEvent`（`mouseMoved` → `mousePressed` → `mouseReleased`）真实用户点击与跨源 `iframe` 递归坐标换算，放行 `play-pause` / `播放/暂停` 复用控件与 `<svg>` 控件，`hasPlaying` 放宽至 `!paused && !ended`，修复隐藏验证节点误判，并增加 `FrameCreated -> DOMContentLoaded` 兜底注入；严格守护人机验证页零触发，已补齐单测，待真桌面实测后归档。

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
| **BUG-023** | 性能 / 内存占用 | 3 套独立 WebView2 Environment 收口共享、辅窗隐藏态接入 `TrySuspendAsync()` 与 `MemoryUsageTargetLevel.Low`，并支持纯壁纸场景 `core_lazy=1` 懒启动 Node 边车 | `07541aa` | ✅ 已修复（真桌面实测通过） |
| **BUG-024** | §3.7 音游壁纸交互 | 为音游壁纸挂载轻量状态桥，面板库详情/桌面组件/灵动岛及壁纸端新增一键开启游玩引导与「需使用 Loom 内置音乐播放」提示 | `07541aa` | ✅ 已修复（真桌面实测通过） |
