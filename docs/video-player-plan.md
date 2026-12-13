# 企鹅壁纸 2 · 影视播放器栏目设计规格（V1–V4）

> 本文档为 [upgrade-plan.md](upgrade-plan.md) §3.5「影视播放器栏目（🎬 第二优先，排在 §3.4.5 音乐平台扫码直连之后）」的权威设计规格与影视源 JSON 规范草案（2026-12-06 经 `/grill-me` 14 项拍板定稿；共享规则底座同时服务 §3.6 阅读栏目，见 [reader-plan.md](reader-plan.md)）。

---

## §0 定位与边界

- **定位**：在企鹅壁纸左侧栏新增「影视」栏目，提供基于本地/订阅影视源 JSON 的聚合搜索、发现、选集播放、置顶小窗、桌面壁纸层投放与灵动岛联动能力。
- **做 / 不做边界**：
  - ✅ 做：类开源阅读（Legado）范式的结构化源 JSON + 混合规则引擎、独立子进程沙箱与严格静态白名单、m3u8 代理与去插播广告、隐藏 WebView2 嗅探兜底、外挂字幕、双通道弹幕、片头片尾跳过、置顶小窗、桌面投放（接管并释放原壁纸层）、灵动岛/托盘/热键遥控、可视化源编辑器与 AI 写/修源。
  - ❌ 不做：离线缓存 / 视频下载；不内置任何第三方影视源；不破坏既有音乐与壁纸主链路（未开启或未进入影视栏目时零额外进程与数据库开销）。

---

## §1 架构总览

```mermaid
flowchart LR
  subgraph Panel["面板 WebView2 · ui/js/views-video.js"]
    UI["影视栏目 / 源调试器"] --> V["video + hls.js"]
  end
  subgraph Core["Node 边车 core/"]
    API["/v1/video/* 路由"] --> ENG["video.mjs 影视编排"]
    ENG --> RE["rule-engine.mjs 规则解析（共享）"]
    RE --> HOST["rule-host.mjs 子进程 vm 沙箱（共享）"]
    PX["video-proxy · m3u8 改写/去广告"]
    WL{"allowedHosts 静态白名单"}
    HOST --> WL
    PX --> WL
  end
  subgraph Kernel["C# 内核 src/"]
    SN["VideoSniffer.cs 隐藏 WebView2"] --> WL2{"同一份白名单"}
    CAST["桌面投放 · Engine 表面接管"]
    ISL["灵动岛 / 托盘 / 热键"]
  end
  UI -- "HTTP + token" --> API
  V -- 视频流 --> PX
  UI -- postMessage --> SN
  UI -- postMessage --> CAST
  CAST --> ISL
```

与现有模块的接点：
- **边车（`core/`）**：V1 新建的 `core/rule-engine.mjs` 与 `core/rule-host.mjs` 作为**共享规则底座**同时服务 §3.6 阅读栏目；复用 [core/index.mjs](file:///e:/workspace/penguin-wall2/core/index.mjs)、[core/api.mjs](file:///e:/workspace/penguin-wall2/core/api.mjs) 的路由与 token 鉴权，复用 [core/proxy.mjs](file:///e:/workspace/penguin-wall2/core/proxy.mjs) 的 Range/防盗链头转发能力，沙箱模型沿用 [core/lx.mjs](file:///e:/workspace/penguin-wall2/core/lx.mjs) + [core/lx-host.mjs](file:///e:/workspace/penguin-wall2/core/lx-host.mjs)，AI 写/修源复用 [core/llm.mjs](file:///e:/workspace/penguin-wall2/core/llm.mjs)。
- **内核（`src/`）**：复用 `Engine.cs` 表面管理与 `PauseOnFullscreen` 全屏检测、复用 `DynamicIsland*.cs` 与 `TrayIcon.cs` / `Hotkeys.cs`、复用 `LlmConfig.cs` 密钥与模型配置。
- **面板（`ui/`）**：沿用 `ui/index.html` + `ui/js/views-*.js` + `MainWindow.Flatten()` 内联机制；播放内核引入 `ui/vendor/hls.min.js`（唯一获批的第三方前端单文件，Apache-2.0，零 npm）。

---

## §2 企鹅影视源 JSON 草案（`penguin.video.source/1`）

- **导入形态**：支持单条 JSON 对象、批量 JSON 数组、剪贴板粘贴、本地 `.json` 文件、远程订阅 URL 更新；支持分组、启停、测速、导出备份。
- **零内置源红线**：仓库与发行包内**不内置任何第三方可用影视源**，仅随包附带本规范文档与指向 `example.com` 的示例模板。

```json
{
  "schema": "penguin.video.source/1",
  "id": "example-cms",
  "name": "示例采集站",
  "group": "采集站",
  "enabled": true,
  "baseUrl": "https://api.example.com",
  "allowedHosts": ["api.example.com", "*.cdn.example.com"],
  "headers": {
    "Referer": "https://www.example.com/"
  },
  "explore": {
    "url": "{{baseUrl}}/api.php/provide/vod/?ac=list",
    "categories": "$.class[*]",
    "categoryName": "$.type_name",
    "categoryId": "$.type_id",
    "listUrl": "{{baseUrl}}/api.php/provide/vod/?ac=detail&t={{categoryId}}&pg={{page}}",
    "list": "$.list[*]",
    "name": "$.vod_name",
    "cover": "$.vod_pic",
    "remark": "$.vod_remarks",
    "detailId": "$.vod_id"
  },
  "search": {
    "url": "{{baseUrl}}/api.php/provide/vod/?ac=detail&wd={{key}}&pg={{page}}",
    "list": "$.list[*]",
    "name": "$.vod_name",
    "cover": "$.vod_pic",
    "remark": "$.vod_remarks",
    "detailId": "$.vod_id"
  },
  "detail": {
    "url": "{{baseUrl}}/api.php/provide/vod/?ac=detail&ids={{detailId}}",
    "intro": "$.list[0].vod_content##<[^>]+>##",
    "lines": "@js: result.list[0].vod_play_from.split('$$$')",
    "episodes": "@js: result.list[0].vod_play_url.split('$$$').map(l => l.split('#').map(e => { const [n, u] = e.split('$'); return { name: n, url: u }; }))"
  },
  "play": {
    "mode": "direct"
  },
  "adFilter": {
    "discontinuity": true,
    "patterns": []
  },
  "danmaku": null
}
```

---

## §3 规则语法（共享底座通用能力）

规则字符串按前缀识别执行引擎（零第三方 npm 依赖，全部在 `core/` 内手写实现）：

| 语法前缀 / 形式 | 含义与能力 |
|---|---|
| `$.` 或 `@json:` | JSONPath 提取（支持对象字段、数组下标 `[0]`、`[*]` 通配） |
| `@css:` | 轻量手写 HTML/CSS 选择器，支持 `tag`、`.class`、`#id`、`[attr]`、后代空格、直接子代 `>`、`:nth-child(n)`；尾部可接 `@text` / `@html` / `@href` / `@attr:<name>` 取值 |
| `@regex:` | 正则提取（默认取分组 1，无分组取全匹配） |
| `@js:` 或 `<js>...</js>` | 在独立子进程 `vm` 沙箱中执行脚本，返回值作为提取结果 |
| `\|\|` | 备选回退链（左式为空时尝试右式） |
| `{{var}}` | 模板变量替换（如 `{{baseUrl}}`、`{{key}}`、`{{page}}`、`{{categoryId}}`、`{{detailId}}`、`{{episodeUrl}}`） |
| `##正则##替换` | 尾部正则替换清洗（支持空替换删标签/空白） |

---

## §4 `@js:` 沙箱 API（共享底座通用能力）

沿用 `lx.mjs` + `lx-host.mjs` 进程隔离架构，单条源/脚本运行在独立子进程 `vm` 上下文中，禁止 `fs`、`process`、`require`、`fetch`：

- **注入变量**：`result`（当前上下文数据/响应文本）、`baseUrl`、`key`、`page`、`categoryId`、`detailId`、`episodeUrl`。
- **宿主能力对象 `pw`**：
  - `pw.http.get(url, opts)` / `pw.http.post(url, body, opts)`：异步经 IPC 由父进程代理发起，**强制过 `allowedHosts` 白名单**。
  - `pw.html.select(html, selector)`：调用轻量 HTML/CSS 解析器。
  - `pw.crypto.md5(s)` / `pw.crypto.sha256(s)` / `pw.crypto.aesDecrypt(data, key, iv, mode)`：由宿主 Node `crypto` 代算。
  - `pw.base64.encode(s)` / `pw.base64.decode(s)`。
- **超时保护**：同步执行上限 `10s`，单次询问上限 `25s`，超时强杀子进程并在下次请求时重启，绝不拖垮边车或壁纸。

---

## §5 白名单执行点（共享底座通用能力 · 静态白名单 + 方案 A 嗅探确认加白）

每条源必须在 JSON 中通过 `allowedHosts` 显式声明允许访问的域名（自动包含 `baseUrl` 主域，支持 `*.domain` 通配符；**通配符不匹配私网/回环 IP**，仅当字面量写进白名单才放行）。其中：
- 规则引擎（`rule-host`）、播放代理（`/v1/video/hls`）与弹幕接口严格执行静态白名单拦截；
- `VideoSniffer.cs` 嗅探页面加载阶段**永远硬拦截私网/回环 IP 与非 `http/https` 协议**，仅放行公网播放器脚本/解析页子资源以正常跑出视频流；若嗅探命中的流域名或代理遇到的切片 CDN 域名尚未写入 `allowedHosts`，由播放器横幅展示「**加入本源白名单并重试**」，经用户显式点击确认后持久化写回该源 JSON（仍禁止私网/回环 IP 加入）。

| 序号 | 执行点 | 校验时机 | 拦截表现 |
|---|---|---|---|
| 1 | `rule-host` 子进程 HTTP 回调 | 每次 `pw.http.*` 与源规则发起的请求及 302 跳转 | 拒绝请求，日志输出 `video: blocked host <h> (source <id>)` |
| 2 | `/v1/video/hls` 与流代理入口 | 代理入口校验 + 每一跳 302 重定向 + m3u8 内解析出的分片/Key URL | 返回 403/502 并在面板提示被拦 CDN 域名（支持确认后加白重试） |
| 3 | `VideoSniffer.cs` 隐藏 WebView2 | `NavigationStarting` 与 `WebResourceRequested` 硬拦截私网/回环；命中媒体流后校验 `allowedHosts` | 私网/回环直接拦截；新公网播放域名回传 `{blockedHost, url, headers}` 供用户一键加白 |
| 4 | 弹幕请求 | 源自带 `danmaku` 规则走源的 `allowedHosts`；第三方弹幕 API 仅在用户设置填写并开启后允许访问该设定域名 | 未开启或域名不符时零出网 |

---

## §6 播放链路与代理去广告

- **播放内核**：WebView2 原生 `<video>` + `ui/vendor/hls.min.js`。
- **会话代理（`/v1/video/session` + `/v1/video/hls`）**：
  - 为避免 `Cookie`/`Referer`/`Authorization` 等请求头拼进 URL 造成日志或历史泄漏，播放前先向边车注册代理会话，请求头仅保存在边车内存中，`<video>`/`hls.js` 仅访问带 `sessionId` 的本地回环地址。
  - 代理拉取 `.m3u8` 后重写内部相对/绝对路径（含变体播放列表、`.ts`/`.m4s` 分片、`#EXT-X-KEY`、`#EXT-X-MAP`）指向本地代理并补全防盗链请求头。
- **去插播广告切片**：支持基于 `#EXT-X-DISCONTINUITY` 分组与源规则 `adFilter.patterns` 剔除插播广告分片（具体判定启发式阈值在 V1 用真实 m3u8 fixture 实测后定稿，不预先编造）。
- **外部播放器兜底**：设置 `video_external_player` 后，界面显示「外部播放器打开」按钮，拉起 PotPlayer / MPV 并透传真实流 URL 与 `Referer`/`User-Agent` 参数。

---

## §7 隐藏 WebView2 嗅探时序

```mermaid
sequenceDiagram
  participant P as 面板
  participant C as 边车
  participant K as 内核
  P->>C: POST /v1/video/play {source, episode}
  C-->>P: {mode: "sniff", pageUrl, match, allowedHosts}
  P->>K: postMessage videoSniff
  K->>K: 隐藏 WebView2 导航（越界导航与子资源一律拦）
  K-->>P: {url, headers} 或 {error, blockedHost}
  P->>C: POST /v1/video/session {url, headers}
  C-->>P: {proxyUrl}
  P->>P: hls.js 加载 proxyUrl
```

- 隐藏 WebView2 复用共享用户数据环境，命中匹配规则或超时即销毁控制器释放内存，不在后台常驻。

---

## §8 窗口形态与跨模块联动

- **四种形态**：
  1. **面板内播**：左侧「影视」栏目内嵌播放器。
  2. **全屏播放**：面板全屏态。
  3. **独立置顶小窗 / 画中画**：主面板隐藏到托盘后仍保留置顶小窗继续观看。
  4. **一键投放到桌面壁纸层**：接管目标显示器桌面底层（默认主屏，支持手动选屏），**关闭并释放其余屏幕及原有的桌面壁纸层以节省 GPU**；退出投放后自动恢复原壁纸。
- **自动暂停策略**：
  - 桌面投放态沿用现有 `PauseOnFullscreen`（全屏游戏/应用自动暂停），**忽略 `PauseOnMaximized`**（普通窗口最大化不暂停）。
  - 面板隐藏到托盘时，若开启 `video_tray_pause=1` 且当前既非小窗也非桌面投放，自动暂停播放并释放解码。
- **跨模块联动**：
  - 开始播放影视时（`video_pause_music=1`），自动暂停音乐播放并收起桌面歌词层。
  - 桌面投放期间同步挂入 **灵动岛**（展示剧名、当前集数，提供暂停/继续、下一集、弹幕开关、退出投放恢复壁纸操作），同步支持托盘右键与全局热键遥控。

---

## §9 数据存储与开关

- **源文件目录**：`<exe>\video\sources\*.json`（用户资产目录，与 `lx\` 同级治理，不入库）。
- **SQLite 懒建表（`data\core.db`）**：仅当首次进入影视栏目或触发影视相关操作时才创建 `video_history`、`video_favorite`、`video_subscription`、`video_skip` 四张表；未启用/未使用时 `core.db` 保持既有 9 张表基线零变化。
- **配置开关（`penguin-wall.ini`）**：

| ini 键 | 默认值 | 说明 |
|---|---|---|
| `video_enabled` | `1` | 影视引擎总闸；`0` 时拒绝拉起影视服务/子进程、不建 `video_*` 表（与仅隐藏入口的 `nav_hidden` 区分） |
| `video_sniff` | `1` | `0` 时忽略源规则中的 `sniff` 嗅探标记 |
| `video_ad_filter` | `1` | m3u8 去广告切片开关 |
| `video_pause_music` | `1` | 播放影视时自动暂停音乐并收起桌面歌词 |
| `video_tray_pause` | `1` | 面板藏入托盘时，非小窗/非投放态自动暂停 |
| `video_cast_enabled` | `1` | 允许投放到桌面壁纸层 |
| `video_external_player` | 空 | 外部播放器可执行文件路径（空则隐藏入口） |
| `video_danmaku_api` | 空 | 可选第三方弹幕接口（空即关闭，零隐式外连） |
| `video_ai_assist` | `1` | 调试器中启用 AI 辅助写/修源入口 |
| `nav_order` | `library,music,video,reader,desktop,ai` | 全局侧边栏 6 栏目自定义顺序（随 V1 交付） |
| `nav_hidden` | 空 | 全局侧边栏隐藏栏目列表（防呆：至少保留 1 个可见栏目，左下角设置入口永不隐藏；仅控制 UI 隐藏，懒启动保证隐藏即零开销） |

---

## §10 V1–V4 交付物与验收判据

| 阶段 | 核心交付物 | 自动化验收入口 | 未验证边界（真机项） | 回滚方式 |
|---|---|---|---|---|
| **V1 · 核心观影闭环** | `core/rule-engine.mjs`、`core/rule-host.mjs`（共享）+ `core/video.mjs`、`core/video-proxy.mjs`；`ui/js/views-video.js`、`ui/vendor/hls.min.js` + 侧边栏 6 栏自定义显隐与排序；发现/聚合搜索/详情多线路/选集/换源续播/历史收藏 | `core/test/rule-*.test.mjs`、`core/test/video-*.test.mjs`、`tests/v1/`（本地 mock 站 + m3u8 夹具） | 真公网影视站网络波动与长时播放 | `video_enabled=0` |
| **V2 · 解析与观影增强** | `src/VideoSniffer.cs`；外挂字幕（`.srt`/`.vtt` 字号与偏移）；双通道弹幕；按剧片头片尾跳过；外部播放器拉起 | `tests/v2/`（本地嗅探页 + 越界拦截 + 字幕/弹幕夹具） | PotPlayer/MPV 真机路径拉起 | `video_sniff=0` / `video_danmaku_api=""` |
| **V3 · 企鹅特色联动** | 独立置顶小窗；`Engine.cs` 桌面投放接管与恢复；音乐互斥；`DynamicIsland*.cs` / `TrayIcon.cs` / `Hotkeys.cs` 遥控 | `tests/v3/`（状态机/互斥/投放开关与恢复断言） | 真 Explorer 桌面投放观感与多屏切换 | `video_cast_enabled=0` / `video_pause_music=0` |
| **V4 · 写源工作台** | 面板源规则编辑器、分步调试日志器（高亮被拦域名）、`core/llm.mjs` 写/修源提示词模板 | `tests/v4/`（假 LLM 网关 + 调试链路单测） | 真大模型生成复杂站点规则成功率 | `video_ai_assist=0` |

---

## §11 风险与对策

1. **冷门编码/封装（如特定 HEVC/MKV）**：WebView2 软/硬解不支持时，引导一键交由 `video_external_player`（PotPlayer/MPV）播放。
2. **手写 CSS 选择器覆盖面**：锁定高频常用子集（tag/class/id/attr/后代/`>`/`:nth-child`），复杂结构由 `@js:` 兜底。
3. **严格静态白名单遇动态 CDN 轮换**：严格执行不弹窗放行原则，在分步调试器与播放器错误提示中明确标出被拦截域名，方便用户手动补入 `allowedHosts`。
4. **嗅探内存占用**：采用共享环境 + 用完即毁策略，并设硬超时上限。
5. **版权与合规**：零内置源、零离线下载，文档与模板仅使用 `example.com` 占位。
