# Loom · 织境

把图片、视频、网页壁纸贴到 **Windows 桌面图标层下面**，支持直接读取 Wallpaper Engine 工坊库，内置多平台音乐播放、逐字歌词桌面动画、零 Token 情绪模板与 AI 歌词动画工作台，以及 Win11 非注入任务栏透明和桌面图标轻整理。

![控制面板](docs/img/panel-v2.png)

> **下载安装**：前往 [GitHub Releases](https://github.com/lzjnp66/penguinwall/releases) 下载最新压缩包，解压到**普通文件夹**（如 `D:\loom\`）后直接双击 `Loom.exe` 即可运行，无需安装器或管理员权限。
> ⚠️ 请勿解压在安全软件/浏览器的「低完整性」隔离下载目录中，否则 Windows 会拦截桌面 `WorkerW` 挂载。

---

## 核心能力

| 模块 | 能力说明 |
|---|---|
| **真桌面壁纸层** | 每块屏幕独立宿主窗口，`SetParent` 挂载至 Explorer `WorkerW` 图标层下方；支持网页（HTML/CSS/JS/Canvas/WebGL）、视频（WPF + Chromium 双解码与卡死自愈）与图片壁纸，自动扫描 Steam WE 创意工坊（`431960`）与 `projects\myprojects`（WE 场景显示伴生预览图）。 |
| **4 页透明霓虹面板** | 基于 WebView2 Composition 真透明 + WCA 亚克力磨砂与同心圆角，主色调随当前歌曲情绪色或壁纸主色平滑过渡；内置无障碍 `ui_motion` 动效开关。 |
| **壁纸库易用性** | 拖放文件/文件夹导入、目录 `FileSystemWatcher` 热加载、视频异步抽帧缩略图、`wallpaper.json` 自定义参数旋钮、倍速播放与受控音量（默认静音、仅主屏出声、播音乐/锁屏/全屏自动静音）。 |
| **音乐与逐字歌词** | 接入 Node 边车 + LX 音源脚本（支持本地 `.js` 与在线链接导入）；支持网易云 / QQ / 酷狗 / 酷我 / 咪咕搜索、榜单与歌单；支持网易云 `yrc`、酷狗官方 `krc`、汽水逐字补充、QQ/酷我平台兜底与单曲下载，以及桌面歌词层 / 透明置顶歌词层与柔和阴影。 |
| **AI 动画工作台** | 支持 **0 Token 情绪参数化模板生成** 与两段式 LLM 定制生成（Pass 1 情绪画像 → Pass 2 渲染脚本），DPAPI 本机加密存储密钥，支持多版本保留与按歌绑定。 |
| **桌面与任务栏** | 非注入 WCA + Win11 TAP 任务栏透明/毛玻璃/亚克力（支持最大化/开始菜单动态回退与微染）；双击桌面空白/热键显隐桌面图标；多屏幕拓扑图标坐标快照与自动恢复。 |

---

## 运行环境要求

| 组件 | 说明 |
|---|---|
| 操作系统 | Windows 10 / 11 x64 |
| .NET Framework | 4.8（Win10 1803+ / Win11 自带） |
| WebView2 Runtime | Win11 自带；Win10 若未安装，请安装 [Evergreen Runtime](https://developer.microsoft.com/microsoft-edge/webview2/) |
| **Node.js (`node.exe`)** | **音乐播放、歌词获取与 AI 工作台必需**（需 Node 22+；程序优先使用自带 `runtime\node.exe`——**完整版压缩包已内置，无需另行安装**；精简包会自动读取 `PATH` 或 `loom.ini` 的 `core_node`，不装仍可正常使用壁纸与桌面功能） |
| **音频解码 (`loom-audio.exe`)** | **内置随包分发（~1.4 MB）**：负责离线节拍/频谱分析与 OGG 等格式转 WAV 播放；MP4 等视频封面优先走 Windows 原生缩略图。 |
| **FFmpeg / FFprobe** | **完全可选**（自动读取 `PATH` 或 `ffmpeg_path`/`ffprobe_path`；仅用于极冷门音视频编码兜底与深度编码探测，**未安装不影响 MP4 缩略图、音游/音频壁纸与音乐播放**） |

---

## 常用命令行参数

```text
Loom.exe --window                    预览窗口模式（不接管桌面）
                 --paused                    启动即暂停渲染
                 --tray                      启动后静默最小化到托盘
                 --file <路径>               直接指定一张壁纸
                 --music-lx <wy:id>          启动自动播放指定曲目
                 --no-taskbar                禁用任务栏美化
                 --no-lyric-kg-krc           回滚关闭酷狗 KRC 解密
                 --ui-shot <png>             按时截取面板图（测试用）
```

---

## 开发者构建与测试

- **编译器与底座要求**：
  - C# 宿主：`csc.exe` 14.8 / .NET Framework 4.8（**纯 C# 5 语法**，零外部 NuGet）。
  - Node 边车：纯 ESM + Node 内置模块（含 `node:sqlite`），**零 `npm install`**。
  - 前端面板：WebView2 Chromium 157 原生 HTML/CSS/JS，零打包工具链。
- **常用命令**：
  ```cmd
  cmd /c build.cmd
  node --test --test-timeout=15000 core\test\*.test.mjs
  node tests\m39\run.mjs
  node tests\m40\run.mjs
  ```
  > 编译产物会部署到 `E:\loom\Loom.exe`（`bin\` 目录用于构建暂存，运行时请启动部署副本）。

---

## 文档导航

| 文档 | 用途 |
|---|---|
| [使用说明.md](使用说明.md) | 面向用户的面板操作、音源导入、歌词规则与常用 `ini` 配置指南 |
| [docs/upgrade-plan.md](docs/upgrade-plan.md) | 当前开发路线图（v4.6）与工程硬纪律 |
| [docs/wallpaper-guide.md](docs/wallpaper-guide.md) | 自制网页壁纸与 `wallpaper.json` 参数系统教程（示例在 `docs/samples/`） |
| [docs/lyric-renderer-guide.md](docs/lyric-renderer-guide.md) | 自制歌词动画脚本 `penguin.lyric/1` 开发指南 |
| [docs/ui-tokens-v2.md](docs/ui-tokens-v2.md) | 面板 v2 视觉 Token 与无障碍规范 |
| [HANDOFF.md](HANDOFF.md) / [PLAN.md](PLAN.md) | 架构决策、踩坑记录与里程碑验收台账 |
| [tests/README.md](tests/README.md) | 自动化回归测试与防污染规范 |
