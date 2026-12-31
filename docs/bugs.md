# Loom（织境）· 已知 Bug 追踪台账

> 本文档**专门记录与跟踪软件缺陷（Bug）**，与新功能路线图 [upgrade-plan.md](upgrade-plan.md) 职责分离：
> - **新功能 / 深化需求** → 走 `docs/upgrade-plan.md`
> - **故障 / 体验缺陷 / 回归问题** → 统一登记在本台账，按优先级修复并在验证后迁入「已修复归档」。

---

## 1. 待修复 Bug 清单

| 编号 | 模块 | 现象描述 | 预期行为 | 发现日期 | 状态 |
|---|---|---|---|---|---|
| **BUG-026** | 音乐播放 / 音源记忆 | 使用酷我音乐播放后，下次播放不会继续从酷我音源播放 | 仅修同一首歌重播：记住并沿用该曲上次成功播放的音源与 ID（如酷我音乐），不改动音乐页默认搜索平台与下一首逻辑 | 2026-12-30 | 已修复待真桌面验收 |
| **BUG-027** | 音乐搜索 / 起播耗时 | 歌曲搜索偏慢；点击播放一首歌等待很久，超时/耗时过长后触发自动换源 | 搜索响应与单曲起播保持在正常延迟内，避免因等待过长而误触发自动换源 | 2026-12-30 | 已修复待真桌面验收 |
| **BUG-028** | 音乐播放 / 音源兼容 | 长青音源无法播放 | 正常解析并播放长青音源（具体脚本报错与兼容性待排查） | 2026-12-30 | 已修复待真桌面验收 |
| **BUG-029** | 音乐架构 / 播放源与歌词获取 | 音乐播放来源与歌词获取逻辑过于混乱，亟需重构 | 统一并理顺播放来源选择/回退与歌词获取链路（待重构规划） | 2026-12-30 | 已修复待真桌面验收 |
| **BUG-030** | §3.5 影视播放 / 快捷键 | 影视播放时空格暂停、方向键快进/快退快捷键问题（缺失或未生效） | 影视播放支持空格键暂停/继续、方向键快进/快退（具体失效范围待排查） | 2026-12-30 | 待排查 |

---

## 2. 待修复详情与排查线索

### BUG-026：使用酷我播放后，下次播放不从酷我播放
- **发现日期**：2026-12-30
- **现象描述**：在 Loom 中使用酷我播放音乐后，下次播放同一首歌不会从酷我播放。
- **预期行为**：仅针对同一首歌重播，记住并沿用上次成功播放的酷我（或其他平台）音源与曲目 ID；不改动音乐页默认搜索平台与下一首未记忆歌曲的播放逻辑。
- **根因定位**：
  1. 自动换源（`TrySwitchSource`）切到酷我并成功播放后，从未写入 `source_prefs.json`。
  2. 音乐页搜索结果点播（`listKind === "results"`）未写入偏好，且可能被旧偏好反向劫持。
  3. 单曲偏好仅存平台名未存曲目 ID，重播需重新搜索且 `onMissing` 回调未标记 `skipPreferred` 会触发无限递归；`ManualSwitchSource` 提前返回漏调 `onMissing`、纯数字歌名误拦、在取流成功前就污染偏好；`playSource` 命令漏调 `_engine.EnsureCoreStarted("music")`；本地音频 `source == "file"` 会被在线偏好误劫持；`TrySwitchSource` 在 `attempt == 0` 排除了 `origSource` 导致偏好源临时失败无法回退原平台。
  4. `PrefKey` 缺少 `track:<source>:<id>` 精确键，且歌手顺序/分隔符/艺名前缀差异会导致跨平台失配。
- **修复内容**：
  - 新增 [SourcePrefs.cs](file:///e:/workspace/loom/src/SourcePrefs.cs)：兼容旧版字符串与新版 `{source,id,mediaMid,durationMs}` 持久化格式，支持 `track:<source>:<id>` 精确键、归一化歌名+排序去重歌手键、旧版直连键与宽松歌手匹配，忽略本地文件，临时文件原子落盘。
  - 更新 [MainWindow.Playback.cs](file:///e:/workspace/loom/src/MainWindow.Playback.cs)：`PlayFromPanel`/`PlayAt` 识别 `listKind === "results"` 并克隆曲目隔离临时标志；`PlayTrack` 跳过 `file`/显式搜索/已切换/已跳过场景，命中 `pref.Id` 直接快路径起播，旧版无 ID 偏好走 `skipPreferred=true` 防死循环回退；`FinishOpenTrack` 在非试听流成功打开后统一落盘偏好；`TrySwitchSource` 仅在 `attempt > 0` 排除 `origSource`/`switchFrom` 并透传 `fromPreferred`；`ManualSwitchSource` 补齐全部早退 `onMissing`、仅在 `name == id` 时拦截纯数字占位名、移除取流前预写偏好；`SameSong` 升级优先匹配歌手。
  - 更新 [MainWindow.Commands.cs](file:///e:/workspace/loom/src/MainWindow.Commands.cs)：`playSource` 补调 `_engine.EnsureCoreStarted("music")`。
  - 更新 [app.js](file:///e:/workspace/loom/ui/app.js)：`data-music-play` 透传 `listKind`（0 新增行）。
  - 新增离线回归单测 [bug-026.test.mjs](file:///e:/workspace/loom/core/test/bug-026.test.mjs)。
- **状态**：已修复待真桌面验收。

### BUG-027：歌曲搜索偏慢，播放一首歌等待很久并触发自动换源
- **发现日期**：2026-12-30
- **现象描述**：在 Loom 中搜索歌曲响应偏慢；点击播放一首歌后需要等待很久，耗时过长又会导致触发自动换源。
- **预期行为**：歌曲搜索与起播响应正常，不因等待过长而触发自动换源。
- **根因定位**：
  1. `http.mjs` / `proxy.mjs` / `qq-account.mjs` / `netease-account.mjs` / `lx.mjs` 各自散落短连接请求，未复用 Keep-Alive 连接池与 `PENGUIN_HTTP_PROXY`，且单次请求与 LX `AskTimeoutMs`（18s）及重试预算叠加，失败或慢请求长耗时后才进入串行跨平台搜换；`qq-account.mjs` 的 `fetchMediaMid` 无缓存且未对 `104001`/`104002` 无版权码短路。
  2. 切歌时 C# 端仅递增 `_playGen` 丢弃回调，未同步 `Abort()` 在途 HTTP 请求，Node 侧也未绑定 `AbortController` 取消在途脚本/试探。
  3. 酷狗/QQ 等多平台搜索缺少 `inflight` 去重、6s 并发超时控制及「全平台」并发聚合搜索；汽水歌词第三方中转 `yy1.zddyr.top` 故障时缺少熔断，持续拖慢取词。
- **修复内容**：
  - 新增统一传输层 [net-transport.mjs](file:///e:/workspace/loom/core/net-transport.mjs)：复用 Keep-Alive Agent、支持 `PENGUIN_HTTP_PROXY`（含 HTTPS `CONNECT`）、`AbortSignal`、重定向、`gzip/deflate/br` 解压与 DoH/SSRF 防护；收紧 `http.mjs`（8s）、`proxy.mjs`（8s + `probeAudioUrl` 4s `Range` 探活）、`qq-account.mjs`/`netease-account.mjs`（6s + `fetchMediaMid` 30 分钟缓存与 `104001`/`104002` 短路）、`lx.mjs`（10s 超时 + 60s 失败熔断）与 `qs-lyric.mjs`（8s 总预算 + `yy1.zddyr.top` 2 次失败 10 分钟熔断）。
  - 新增统一解析器 [music-resolver.mjs](file:///e:/workspace/loom/core/music-resolver.mjs) 与 [PlaybackSession.cs](file:///e:/workspace/loom/src/PlaybackSession.cs)：主源解析后立即 `probeAudioUrl` 验活（60s 正缓存 + 死链熔断），Step B 用 `Promise.allSettled` 并行搜索候选平台，切歌时 C# `HttpWebRequest.Abort()` 联动 Node `AbortController` 实时取消在途请求。
  - 更新 [search.mjs](file:///e:/workspace/loom/core/search.mjs) 与 UI（[views-music.js](file:///e:/workspace/loom/ui/js/views-music.js)、[app.js](file:///e:/workspace/loom/ui/app.js)）：新增 `inflight` 去重、6s 超时与「全平台（`all`）」并发聚合搜索，点切平台芯片自动重搜并展示解析中状态。
- **状态**：已修复待真桌面验收。

### BUG-028：长青音源播放不了
- **发现日期**：2026-12-30
- **现象描述**：使用「长青」音源时无法正常播放歌曲。
- **预期行为**：长青音源能够正常取址并播放。
- **根因定位**：
  1. `lx-host.mjs` 对 LX User API v2 支持不完整：缺少 `lx.version`/`lx.env`/`lx.currentScriptInfo`、`lx.utils.crypto`（`md5`/`aesEncrypt` 含 ECB 空 `iv`/`rsaEncrypt`/`randomBytes`）与 `lx.utils.zlib`（`inflate`/`deflate`），`plainOptions()` 缺失 `form`/`formData`/对象 `body` JSON 化/`follow_max` 与 `statusMessage`/`raw` 回传，`lx.utils.buffer.from` 对非字符串传编码触发 `TypeError`。
  2. `fallback.mjs` L48 `work.finally(...)` 未接 `.catch()` 导致上游返回 522/403 时触发 `unhandledRejection` 使 Node 边车崩溃重启，且上游 HTTP 错仍反复调用 `ffmpeg` 重试；`Music.cs` 对网络/HTTP 错误也会多走一次无效 `/fallback`。
  3. `LxScripts.cs` 的脚本识别仅匹配 `globalThis.lx`，未兼容裸 `lx.on`/`lx.send`/`lx.EVENT_NAMES`；`lx.mjs` 缺少 `actions` 过滤与多脚本顺序回退/熔断，主脚本不可达（如长青上游 HTTP 522）时无法平滑切换备用脚本。
- **修复内容**：
  - 补齐 [lx-host.mjs](file:///e:/workspace/loom/core/lx-host.mjs) LX User API v2 宿主能力与元信息解析；升级 [lx.mjs](file:///e:/workspace/loom/core/lx.mjs) 为多脚本调度（`supports`、`candidates`、`askScript`、`reportOutcome` 60s 冷却与逐请求 SSRF/回环白名单）。
  - 修复 [fallback.mjs](file:///e:/workspace/loom/core/fallback.mjs) `unhandledRejection` 并禁止上游 HTTP/网络失败时再起 `ffmpeg` 重试；更新 [LxScripts.cs](file:///e:/workspace/loom/src/LxScripts.cs) `LooksLikeLxScript` 兼容裸 `lx` 写法；更新 [Music.cs](file:///e:/workspace/loom/src/Music.cs) 区分网络/HTTP 错误与解码错误并暴露 `MediaOpened`/`MediaFailed` 事件；在 [music-resolver.mjs](file:///e:/workspace/loom/core/music-resolver.mjs) 中支持长青 522 自动回退第二脚本并输出明确上游不可达提示。
- **状态**：已修复待真桌面验收。

### BUG-029：音乐播放来源与歌词获取逻辑混乱，需要重构
- **发现日期**：2026-12-30
- **现象描述**：当前音乐播放来源选择/切换/回退以及歌词获取的整体逻辑过于混乱（可与 BUG-026~028 一并梳理）。
- **预期行为**：重构并收口音乐播放来源与歌词获取链路，职责清晰、规则可预期。
- **根因定位**：
  1. 播放解析与换源分散在 `MainWindow.Playback.cs` 多层嵌套回调（账号直链、LX、`TrySwitchSource` 串行搜索）中，缺少显式状态机；偏好记忆在 `MediaPlayer.Open` 之前即落盘，遇到 403/522 死链或超时页仍会污染 `source_prefs.json`；音质字符串在 C#/JS 两端各自转换。
  2. `/v1/lyric` 管线直接内联在 `api.mjs` 路由处理器中，手工歌词、`yrc`/`krc` 缓存、LX 跨源取词、汽水增强策略交织，换源后缺少本地缓存高保真逐字（`yrc`/`krc`）跨源复用，也会盲目调用不支持 `lyric` 动作的 LX 脚本。
- **修复内容**：
  - 播放链路收口至 [music-resolver.mjs](file:///e:/workspace/loom/core/music-resolver.mjs) + [PlaybackSession.cs](file:///e:/workspace/loom/src/PlaybackSession.cs) + [Core.cs](file:///e:/workspace/loom/src/Core.cs) (`ResolveMusic`) + [MainWindow.Playback.cs](file:///e:/workspace/loom/src/MainWindow.Playback.cs)：建立 `Idle -> Resolving -> Opening -> Playing / Failed / Cancelled` 状态机，保留 BUG-026 记忆规则并将 `SourcePrefs().Remember` 严格延后至 `OnMusicMediaOpened` 真正开播成功时幂等落盘，`OnMusicMediaFailed` 将死链加入排除列表并自动重试 1 次；同步在 [views-player.js](file:///e:/workspace/loom/ui/js/views-player.js) 展示解析状态、可读音源名与换源来源。
  - 歌词管线抽离至独立 4 阶段服务 [lyric-service.mjs](file:///e:/workspace/loom/core/lyric-service.mjs) 并由 [api.mjs](file:///e:/workspace/loom/core/api.mjs) 委托调用：收口手工优先（含 4 条防覆写红线）、缓存与 `<= 5s` 跨源逐字复用、`lx.supports(source, 'lyric')` 过滤与 `kw`/`tx` 行级 LRC 升级、`resolveQsPolicy` 汽水优先级统一。
- **状态**：已修复待真桌面验收。

### BUG-030：影视播放空格暂停、方向键快进快捷键
- **发现日期**：2026-12-30
- **现象描述**：影视播放场景下空格暂停、方向键快进快捷键异常或缺失。
- **预期行为**：播放影视时可用空格键暂停/播放、方向键快进/快退。
- **状态**：待排查（仅登记现象，未定位代码与根因）。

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
| **BUG-019** | §3.6 阅读器目录 | 拆出 `PW.updateReaderTocList()` 增量更新 `#rdTocList`，防止输入期间整页重绘失焦并支持 `Esc` 清空 | `0698c23` | ✅ 已修复（真桌面实测通过） |
| **BUG-020** | §3.5 影视播放器全屏 | 改由宿主主导全屏协议（`.vid-host-fullscreen` + `_hostFullScreenOwned` 屏蔽 DOM 全屏反控与 `Esc` 退出） | `0698c23` / `f53faff` / `76c8d2f` | ✅ 已修复（真桌面实测通过） |
| **BUG-021** | §3.5 影视全屏闪退 | 为全屏进入/退出链路补齐 `try/catch` 兜底、进入前停用 `_boundsTimer` 并校验 `_preFullscreenBounds` | `f53faff` | ✅ 已修复（真桌面实测通过） |
| **BUG-022** | §3.5 影视长播卡死 | 放开边车长连接超时、`req.setTimeout(0)`、流清理与 `#EXT-X-DISCONTINUITY` 对齐，并加强 Hls.js 缓冲/自愈看门狗 | `f53faff` | ✅ 已修复（真桌面实测通过） |
| **BUG-023** | 性能 / 内存占用 | 3 套独立 WebView2 Environment 收口共享、辅窗隐藏态接入 `TrySuspendAsync()` 与 `MemoryUsageTargetLevel.Low`，并支持纯壁纸场景 `core_lazy=1` 懒启动 Node 边车 | `07541aa` | ✅ 已修复（真桌面实测通过） |
| **BUG-024** | §3.7 音游壁纸交互 | 为音游壁纸挂载轻量状态桥，面板库详情/桌面组件/灵动岛及壁纸端新增一键开启游玩引导与「需使用 Loom 内置音乐播放」提示 | `07541aa` | ✅ 已修复（真桌面实测通过） |
| **BUG-025** | §3.4B 灵动岛 × §3.5 桌面投放 | 4 层切集进度归零同步 + WebView2 CDP 可信点击/跨源 `iframe` 坐标换算实现默认暂停态自动嗅探起播 | `07541aa` / `e108c84` | ✅ 已修复（真桌面实测通过） |
