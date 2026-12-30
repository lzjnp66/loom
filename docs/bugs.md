# Loom（织境）· 已知 Bug 追踪台账

> 本文档**专门记录与跟踪软件缺陷（Bug）**，与新功能路线图 [upgrade-plan.md](upgrade-plan.md) 职责分离：
> - **新功能 / 深化需求** → 走 `docs/upgrade-plan.md`
> - **故障 / 体验缺陷 / 回归问题** → 统一登记在本台账，按优先级修复并在验证后迁入「已修复归档」。

---

## 1. 待修复 Bug 清单

| 编号 | 模块 | 现象描述 | 预期行为 | 发现日期 | 状态 |
|---|---|---|---|---|---|
| **BUG-026** | 音乐播放 / 音源记忆 | 使用酷我音乐播放后，下次播放不会继续从酷我音源播放 | 仅修同一首歌重播：记住并沿用该曲上次成功播放的音源与 ID（如酷我音乐），不改动音乐页默认搜索平台与下一首逻辑 | 2026-12-30 | 已修复待真桌面验收 |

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
