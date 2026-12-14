# 企鹅壁纸 2 · §3.7 插件化扩展：音游引擎 & 企鹅桌宠设计规格（P1–P3）

> 本文档为 [upgrade-plan.md](upgrade-plan.md) §3.7「插件化扩展：音游模式 & 桌宠」的权威设计规格与实施蓝图（2026-12-07 经 `/grill-me` 与 `/plan` 拍板定稿；严格遵守 C# 5、零 `npm install`、WebView2 Chromium 157 与关闭即零开销约束）。

---

## §0 定位与边界

- **统一入口，分形态宿主**：全部插件统一收口于「桌面 → 组件」子页（不新增侧边栏或多余子标签），通过扩展 `widgets/<id>/widget.json` 的 `kind` 字段（`widget` / `engine` / `pet`）分发至对应宿主；全部默认关闭，关闭即零进程、零钩子、零计时器、零 `core.db` 建表。
- **音游模式（基础引擎 + 交互壁纸多玩法）**：
  - ✅ 做：将 `widgets/rhythm-engine/` 设为无框引擎底座（毫秒级时钟插值、四级自动生谱降级链、`WH_KEYBOARD_LL` 低延迟游玩态输入转发、本地 SQLite 成绩存档、事件总线广播）；玩法与判定由声明 `capabilities: ["rhythm"]` 的交互壁纸 JS 自行实现，随包提供 **2 个标杆交互壁纸**（4K 下落轨道 + 歌词逐字气泡）。
  - ❌ 不做：联网排行榜、强制重写 C#/Rust 渲染底座（P1/P2 纯 C# 5 + WebView2，P3 按需评估独立预构建 Rust WASM 节拍分析）。
- **企鹅伴侣桌宠**：
  - ✅ 做：紧凑型透明 Topmost 悬浮窗 + 动态命中区鼠标穿透（自由游走、任务栏吸附、拖拽轻抛重力、摸头/喂食/右键菜单）、随音乐戴耳机律动、订阅音游事件加油打气、复用现有 AI 工作台 LLM 通道短句气泡对话、预留本地音效与阅读 TTS 语音槽位。
  - ❌ 不做：4K 全屏透明 WebView2（防高显存）、重度数值背包/商店养成、独立大模型后端。

---

## §1 架构总览与跨插件事件流

```mermaid
flowchart TB
    subgraph Panel["主面板 · 桌面 -> 组件子页 (ui/js/views-desktop-ai.js)"]
        CardList["统一组件列表<br/>按 kind 展示: widget / engine / pet"]
    end

    subgraph Host["C# 统一插件发现与分形态宿主 (src/)"]
        Store["DesktopWidgetStore<br/>扫描 widgets/*/widget.json (kind)"]
        WidgetHost["DesktopWidgetHost (kind=widget)<br/>固定矩形桌面小组件 (vinyl-record)"]
        RhythmEngine["RhythmEngine (kind=engine)<br/>游玩态切换 / WH_KEYBOARD_LL / 时钟同步 / 成绩桥"]
        PetHost["DesktopPetHost (kind=pet)<br/>紧凑型 Topmost 物理悬浮窗 / 动态穿透 / 气泡"]
        Bus["PluginEventBus (C# 进程内总线)<br/>music:state / rhythm:state / rhythm:judge / rhythm:combo / rhythm:result / boss:hide"]
    end

    subgraph Wallpaper["壁纸渲染层 (src/Surface.cs + src/Sources.cs)"]
        WebWP["WebWallpaper (capabilities: ['rhythm'])<br/>window.penguinRhythm 协议<br/>标杆1: 4K下落轨道 / 标杆2: 歌词逐字敲击"]
    end

    subgraph Sidecar["Node 边车 (core/)"]
        RhythmApi["core/rhythm.mjs<br/>自动生谱 + .pwrhythm.json + SQLite 成绩"]
        AudioAna["core/audio.mjs (M22)<br/>audio_analysis (BPM/bands/beat)"]
        LyricMod["core/lyric.mjs<br/>lyra.lyric.v1 逐字时间轴"]
        LlmMod["core/llm.mjs<br/>POST /v1/llm/pet-chat (复用配置与密钥)"]
    end

    CardList <--> Store
    Store --> WidgetHost
    Store --> RhythmEngine
    Store --> PetHost

    RhythmEngine <--> Bus
    PetHost <--> Bus
    RhythmEngine <--> WebWP
    RhythmEngine <--> RhythmApi
    RhythmApi --> AudioAna
    RhythmApi --> LyricMod
    PetHost --> LlmMod
```

### 跨模块互斥与节能矩阵

| 触发事件 | 音游引擎（游玩态） | 企鹅桌宠 | 桌面图标 | 音乐 / 影视 / 听书 |
|---|---|---|---|---|
| **进入音游游玩态** | 挂 `WH_KEYBOARD_LL`；抬升壁纸或启舞台窗；临时升 60Hz 时钟 | 自动切入「应援/观战」姿态，贴边避让判定区 | 记录可见态快照，仅在原可见且未由 §3.4A 隐藏时临时隐藏 | 自动暂停影视/听书；确保当前音乐就绪 |
| **退出音游游玩态（`Esc`/热键）** | 秒解钩子；归位壁纸与原 `clock_hz`；上报结算成绩 | 恢复普通待机/游走态 | 仅当进入前原可见时恢复 | 保持当前音乐播放 |
| **全屏游戏 / 锁屏** | 自动强制退出游玩态并解钩子 | 自动隐身并暂停物理计时器与 WebView2（`TrySuspendAsync`） | 保持不变 | 遵循 `PauseOnFullscreen` |
| **阅读老板键（Hotkey 15）** | 若在游玩态则一并退出 | 同步秒藏（再按恢复） | 保持不变 | 遵循阅读老板键策略 |
| **插件关闭（默认）** | 零进程、零钩子、零建表 | 零窗口、零 WebView2、零计时器 | 零介入 | 零影响 |

---

## §2 统一插件 Manifest 与壁纸声明规范

### 1. 扩展 `widgets/<id>/widget.json`（向后兼容）
既有小组件省略 `kind` 时默认 `"widget"`；新增合法值 `"engine"` 与 `"pet"`，并扩充 `AllowedCapabilities`（`rhythm`、`lyric`、`pet`、`aiChat`、`voiceSlot`）。

```json
// widgets/rhythm-engine/widget.json
{
  "id": "rhythm-engine",
  "kind": "engine",
  "name": "音游引擎底座",
  "version": "1.0.0",
  "author": "Penguin Wall",
  "description": "为支持 rhythm 能力的交互壁纸提供毫秒级时钟插值、四级自动生谱、游玩态输入转发与成绩存档。",
  "entry": "",
  "defaultEnabled": false,
  "capabilities": ["rhythm", "music", "audio", "lyric"]
}
```

```json
// widgets/penguin-pet/widget.json
{
  "id": "penguin-pet",
  "kind": "pet",
  "name": "企鹅伴侣桌宠",
  "version": "1.0.0",
  "author": "Penguin Wall",
  "description": "透明悬浮桌面企鹅：自由游走、任务栏吸附、音乐律动、音游 Perfect 打气与 AI 短句气泡。",
  "entry": "index.html",
  "width": 240,
  "height": 280,
  "minWidth": 180,
  "minHeight": 200,
  "defaultEnabled": false,
  "capabilities": ["pet", "music", "audio", "rhythm", "mood", "motion", "aiChat", "voiceSlot"]
}
```

> **路径安全边界**：仅当 `kind == "engine"` 时允许 `entry` 为空；`widget` 与 `pet` 仍严格走 `DesktopWidgetPolicy.IsSafeEntryPath()` 防路径穿越校验。

### 2. 扩展 `wallpapers/<name>/wallpaper.json`
在 [Properties.cs](file:///E:/workspace/penguin-wall2/src/Properties.cs) 中新增可选 `capabilities` 与 `rhythm` 元数据（老壁纸无此字段零影响）：

```json
{
  "name": "音游 · 霓虹轨道 4K",
  "version": 1,
  "capabilities": ["rhythm"],
  "rhythm": {
    "modeId": "4k-fall",
    "input": "keyboard",
    "lanes": 4,
    "defaultKeys": ["D", "F", "J", "K"],
    "preferredChart": "beat"
  },
  "properties": [
    { "key": "scrollSpeed", "label": "下落速度", "type": "slider", "min": 0.5, "max": 2.5, "step": 0.05, "default": 1.2 },
    { "key": "laneOpacity", "label": "轨道底板透明度", "type": "slider", "min": 0.2, "max": 0.95, "step": 0.05, "default": 0.72 }
  ]
}
```

---

## §3 `window.penguinRhythm` 引擎协议与低延迟输入

### 1. JS 桥接协议（`src/Sources.cs` 按需注入）
仅当当前壁纸声明 `capabilities: ["rhythm"]` 且 `rhythm-engine` 启用时暴露 `window.penguinRhythm`：

| 方向 | 消息 `type` / API | 负载与用途 |
|---|---|---|
| C# → JS | `rhythm-state` | `{ active, stageMode, offsetMs, keys, trackKey, title, artist, durationMs, bpm }` |
| C# → JS | `rhythm-chart` | `{ chartId, source: "custom"\|"lyric"\|"audio"\|"fft", bpm, offsetMs, notes: [{ id, tMs, endMs?, lane, type: "tap"\|"hold"\|"word", text?, weight? }] }` |
| C# → JS | `rhythm-clock` | 游玩态拉升至 60Hz `CreateWaitableTimerExW` 推送 `{ positionMs, playing, durationMs, hostMonoMs, bands, energy, beat }`；前端内建 `getNowMs()` 用 `performance.now()` 做亚毫秒插值并叠加 `offsetMs` |
| C# → JS | `rhythm-input` | `{ action: "down"\|"up", vk, key, lane, hostMonoMs }`（来自 `WH_KEYBOARD_LL` 按键边沿） |
| JS → C# | `rhythm-judge` | `{ judge: "perfect"\|"good"\|"miss", combo, score, acc, deltaMs }`（节流/里程碑广播至 `PluginEventBus` 供桌宠打气） |
| JS → C# | `rhythm-result` | `{ trackKey, modeId, chartHash, score, maxCombo, acc, grade, perfect, good, miss, completed }`（写入 `core.db` 并通知桌宠庆祝） |
| JS → C# | `rhythm-exit` | 壁纸内点击退出按钮时通知内核退出游玩态 |

### 2. 按需低级键盘钩子（`src/RhythmInputHook.cs`）
- **严格按需生命周期**：仅进入游玩态时安装 `SetWindowsHookEx(WH_KEYBOARD_LL)`，退出游玩态 / 全屏暂停 / `Dispose()` / `ProcessExit` 立即 `UnhookWindowsHookEx`。
- **防误吞与防连发**：只消费绑定音游 VK（含 `VK_ESCAPE` 触发退出）并返回 `(IntPtr)1` 防止穿透选中桌面图标；其余系统快捷键（`Alt+Tab`、`Win`）原样 `CallNextHookEx` 放行；维护按下状态位图过滤键盘长按自动重复 `WM_KEYDOWN`。
- **舞台备选模式**：除桌面层抬升（`rhythm_stage_mode=desktop`）外，提供 `rhythm_stage_mode=fullscreen`（独立无边框 Topmost `WebView2` 舞台窗），应对前方有常驻窗口遮挡的场景。

---

## §4 自动生谱四级降级链（`core/rhythm.mjs`）

进入游玩态或切歌时，按确定性优先级生成标准化谱面 JSON：

1. **Tier 0 · 自定义谱面覆盖**：查询 `rhythm_chart` 表或歌曲同目录 `<歌名>.pwrhythm.json`（`schema: "penguin.rhythm.chart/1"`），命中直接返回。
2. **Tier 1 · `lyra.lyric.v1` 逐字时间轴**：读取逐字词元 `{ t, d, text }`，过滤/合并 `< 110ms` 不可打连音，按词组边界分配轨道，`d >= 650ms` 转为 `hold` 长条音符。
3. **Tier 2 · M22 `audio_analysis` 节拍/能量峰值**：读取 `audio_analysis.frames`（10 字节帧 `[8 bands, energy, beat]`）与 `bpm`，提取 `beat` 局部极大值并按低/中/高频能量重心分配至 4 轨，按难度限制最小间隔（Easy `320ms` / Normal `210ms` / Hard `145ms`）与同时双押上限。
4. **Tier 3 · 实时频谱能量兜底（`source: "fft"`）**：当新歌尚未完成 M22 分析且无逐字歌词时，壁纸订阅 `rhythm-clock` 频谱滑动均值跃升动态出键，确保「任意歌即点即玩、永不黑屏报空」。

---

## §5 企鹅伴侣桌宠架构（`src/DesktopPet*.cs` + `widgets/penguin-pet/`）

- **紧凑型透明悬浮窗 + 动态命中区穿透（`DesktopPetWindow.cs`）**：
  - 窗体默认 `240×280px`（按 `pet_scale` 等比缩放），`AllowsTransparency=true`, `Topmost=true`, `ShowInTaskbar=false`, `ShowActivated=false`, `WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE`，复用 `DesktopWidgetWindow.cs` 的 `PatchChromeHostWindow()`。
  - 仅当鼠标靠近窗体矩形边界时低频（~20Hz）检查 `GetCursorPos` 是否落在宠物 `hitBox` 或可见气泡内：透明空白区动态附加 `WS_EX_TRANSPARENT` 穿透，实体区移除以响应拖拽/摸头/右键菜单；`pet_click_through=1` 时整窗永久穿透防误触。
- **物理与行为状态机**：
  - 拖拽移动 → 松手计算初速度 → 轻抛重力回落（60Hz 计时器仅在运动中激活，静止即停）→ 边界弹性碰撞 + 底边自动吸附任务栏顶部（兼容自动隐藏任务栏与多屏 `WorkArea`）。
  - 皮肤目录 `widgets/penguin-pet/skins/<name>/skin.json`，抽象前端 `PetRenderer`（V1 内置 `SpriteSheetRenderer` + 原创默认企鹅 PNG 序列帧，预留 `Live2DRenderer` 扩展位）。
- **音游联动、AI 气泡与语音槽位**：
  - 订阅 `PluginEventBus`：播歌切 `listen` 戴耳机律动；进入音游滑向边缘避让，达 `Combo >= 10` 里程碑或连续 Perfect 触发 `cheer` 打气（冷却 `>= 2.5s` 防刷屏），结算 S/A 级庆祝。
  - P3 新增 `POST /v1/llm/pet-chat` 复用现有 `LlmConfig` 与 `SecretVault`（密钥绝不透给 WebView2，限 60 字短回复与 6 轮内存上下文）；`DesktopPetAudio.cs` 预留 `pet_voice_mode`（`off` / 本地 `sfx` / 复用 §3.6 `tts`）。

---

## §6 数据存储、热键与配置开关

### 1. SQLite 懒建表（`data\core.db`）
仅在首次启用音游并命中 `/v1/rhythm/*` 时执行建表（默认不开插件时 `core.db` 零变化）；桌宠状态持久化于 `data\desktop-pet.json`。

```sql
CREATE TABLE IF NOT EXISTS rhythm_score (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  track_key   TEXT    NOT NULL,
  mode_id     TEXT    NOT NULL,
  chart_hash  TEXT    NOT NULL,
  best_score  INTEGER NOT NULL DEFAULT 0,
  best_combo  INTEGER NOT NULL DEFAULT 0,
  best_acc    REAL    NOT NULL DEFAULT 0,
  best_grade  TEXT    NOT NULL DEFAULT 'C',
  play_count  INTEGER NOT NULL DEFAULT 0,
  updated_at  INTEGER NOT NULL,
  UNIQUE(track_key, mode_id, chart_hash)
);

CREATE TABLE IF NOT EXISTS rhythm_chart (
  chart_id    TEXT    PRIMARY KEY,
  track_key   TEXT    NOT NULL,
  mode_id     TEXT    NOT NULL,
  name        TEXT    NOT NULL,
  author      TEXT    NOT NULL DEFAULT '',
  difficulty  TEXT    NOT NULL DEFAULT 'normal',
  chart_json  TEXT    NOT NULL,
  source_path TEXT    NOT NULL DEFAULT '',
  updated_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rhythm_chart_track ON rhythm_chart(track_key, mode_id);
```

### 2. 热键分配（`src/Hotkeys.cs`）与 `penguin-wall.ini`
> 热键编号严格顺延：`11–13` 媒体键、`14` 桌面图标、`15–17` 阅读老板键预留、`18–20` 影视遥控预留 → **§3.7 从 `21` 起**。

| 键名 / ID | 默认值 | 说明 |
|---|---|---|
| `rhythm_enabled` | `0` | 音游引擎总开关（`0` 时零钩子、零建表） |
| `rhythm_offset_ms` | `0` | 全局音画延迟偏移补偿（`-200..+200` ms） |
| `rhythm_difficulty` | `normal` | 自动生谱难度：`easy` / `normal` / `hard` |
| `rhythm_keys_4k` | `D,F,J,K` | 4K 默认绑定键位 |
| `rhythm_stage_mode` | `desktop` | 游玩态舞台：`desktop`（桌面层抬升）/ `fullscreen`（独立全屏窗） |
| `rhythm_hotkey` / `IdRhythmToggle=21` | `Alt+R` | 进入/退出音游游玩态全局热键 |
| `pet_enabled` | `0` | 企鹅桌宠总开关（`0` 时零窗口、零 WebView2） |
| `pet_skin` | `default-penguin` | 桌宠皮肤包目录名 |
| `pet_click_through` | `0` | 穿透锁定模式（`1` 时整窗置 `WS_EX_TRANSPARENT`） |
| `pet_scale` | `100` | 桌宠缩放比例（`75..150`%） |
| `pet_ai_chat_enabled` | `1` | 允许点击气泡复用 AI 工作台 LLM 对话 |
| `pet_voice_mode` | `off` | 语音槽位：`off` / `sfx` / `tts` |
| `pet_hotkey` / `IdPetToggle=22` | `off` | 桌宠显隐/锁定热键 |

---

## §7 P1–P3 交付物与验收判据

| 阶段 | 核心交付物 | 自动化验收入口（均挂 H31 挪盘盾） | 未验证边界（真机项） | 回滚开关 |
|---|---|---|---|---|
| **P1 · 音游底座与标杆 1** | `PluginEventBus.cs`、`RhythmInputHook.cs`、`RhythmEngine.cs`；扩展 `DesktopWidgetStore/Host`、`Properties.cs`、`Sources.cs`、`Hotkeys.cs`、`DynamicIsland.cs`；`core/rhythm.mjs`；`widgets/rhythm-engine/`；标杆壁纸 `wallpapers/音游-霓虹轨道/`；`views-desktop-ai.js` / `views-library.js` | `node --test --test-timeout=15000 core/test/rhythm.test.mjs`、`cmd /c build.cmd`、`tests/p1-rhythm/run.mjs`（4 级生谱、懒建表、禁用零开销、热键 21） | Win11 真机 `WH_KEYBOARD_LL` 手感、60/120Hz 音画 Offset 校准、图标显隐协同 | `rhythm_enabled=0` |
| **P2 · 桌宠宿主与标杆 2** | `DesktopPetStore.cs`、`DesktopPetWindow.cs`、`DesktopPetHost.cs`；`widgets/penguin-pet/`（抽象 `PetRenderer` + 原创企鹅序列帧）；标杆壁纸 `wallpapers/音游-歌词律动/`（逐字缩圈气泡） | `tests/p2-pet/run.mjs`（皮肤安全校验、动态 `WS_EX_TRANSPARENT` 断言、事件总线打气冷却、关闭零残窗） | 真桌面拖拽重力手感、自动隐藏任务栏吸附、多屏游走与全屏游戏隐身 | `pet_enabled=0` |
| **P3 · AI 对话与扩展** | `core/llm.mjs`（`/v1/llm/pet-chat`）；`DesktopPetAudio.cs`（`sfx`/`tts` 语音槽位）；`.pwrhythm.json` 导入导出与皮肤热扫描；Rust WASM 节拍分析增强评估（按需预构建 `core/vendor/rhythm_onset.wasm`） | `node --test --test-timeout=15000 core/test/pet-chat.test.mjs`（Mock LLM 网关短句/上下文截断、密钥隔离、谱面导入往返） | 真大模型气泡回复延迟、真机本地 WAV/TTS 音色 | `pet_ai_chat_enabled=0` / `pet_voice_mode=off` |

---

## §8 P3 Rust WASM 节拍分析增强评估结论

1. **性能与收益评估**：
   - M22 离线音频分析输出为 `30Hz` 的 10 字节特征帧（4 分钟整曲共 `7,200` 帧 / `72 KB`）。
   - 在 Node V8 上以纯 JS 实现的 8 频段正谱通量起音检测（`core/rhythm-onset.mjs` `scoreAudioOnsetsJs`）处理 `7,200` 帧仅需 **~1–2 ms**，远低于单次谱面生成预算（`< 50 ms`），瓶颈主要在于 `ffmpeg` 解码而非 JS 帧扫描。
   - **结论**：P3 不绑定强制性的 `rustc`/`cargo` 构建链，保持仓库零 Rust 工具链门槛与零 `npm install` 约束。
2. **可插拔 WASM 增强口（预留 ABI）**：
   - 已在 `core/rhythm-onset.mjs` 实现零依赖 `WebAssembly` 加载器：当 `core/vendor/rhythm_onset.wasm` 存在且导出 `memory`（`WebAssembly.Memory`）与 `score_onsets(inPtr, frameCount, outPtr) -> count` 时自动启用 WASM 加速；缺失或校验失败时透明降级至 `scoreAudioOnsetsJs`，保证零故障兜底。
