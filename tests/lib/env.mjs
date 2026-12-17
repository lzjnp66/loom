// M32 · 验收环境配置统一入口。
// 所有本机绝对路径都收在这里，各 run.mjs 从这儿取，别再散着硬编码。
// 用环境变量覆盖（详见 tests/README.md）；不设就用本机默认值。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const testsRoot = path.resolve(here, '..');

const norm = (v) => String(v).replace(/\\/g, '/').replace(/\/+$/, '');
const env = (name, fallback) => (process.env[name] ? norm(process.env[name]) : fallback);

// ---- 部署目录：build.cmd 发布出来的可运行副本。只跑这份，不跑 bin\（HANDOFF H1）。
export const deploy = env('LOOM_DEPLOY', env('PENGUIN_DEPLOY', 'E:/loom'));
export const app = deploy;
export const exe = deploy + '/Loom.exe';
export const iniPath = deploy + '/loom.ini';
export const mainLog = deploy + '/loom.log';
export const dataDir = deploy + '/data';
export const lxRoot = deploy + '/lx';
export const lyricRoot = deploy + '/lyric';
export const llmKeysPath = dataDir + '/llm-keys.dat';
export const llmJsonPath = dataDir + '/llm.json';
export const sampleLayer = deploy + '/docs/samples/lyric-layer-minimal.js';
export const layerTemplate = deploy + '/assets/lyric/layer-template.js';

// ---- ffmpeg / ffprobe：指向含 bin/ 的目录。
export const ffmpegDir = env('PENGUIN_FFMPEG', 'E:/tools/ffmpeg');
export const ffmpeg = ffmpegDir + '/bin/ffmpeg.exe';
export const ffprobe = ffmpegDir + '/bin/ffprobe.exe';

// ---- node：默认用正在跑本脚本的那个 node；PENGUIN_NODE 可指到别的（如 E:/nodejs/node.exe）。
export const nodeExe = process.env.PENGUIN_NODE || process.execPath;

// ---- csc：系统自带 C#5 编译器（m30 验收现场编 fullscreen.cs 用）。
export const csc = process.env.PENGUIN_CSC
  || 'C:/Windows/Microsoft.NET/Framework64/v4.0.30319/csc.exe';

// ---- 历史验收资产根：仅作回退（找使用者自备的音源脚本等）。验收脚本本体已入库，不再依赖它。
export const mediaTestRoot = env('PENGUIN_MEDIA_TEST', 'E:/tools/media-test');

// ---- 大视频 fixture（m28 第 8 例）：用户资产，不入仓库；缺了该例如实 SKIP。
export const bigVideo = process.env.PENGUIN_BIG_VIDEO
  ? norm(process.env.PENGUIN_BIG_VIDEO)
  : 'D:/steam/steamapps/workshop/content/431960/827148653/Gargantua_BGM.mp4';

// ---- 部署目录的 Windows 反斜杠形式 + 正则转义形式（日志断言里拼路径用）。
export const deployWin = deploy.replace(/\//g, '\\');
export const escapeRx = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
export const deployRx = escapeRx(deployWin);

export const exists = (f) => fs.existsSync(f);
export const sizeOf = (f) => (fs.existsSync(f) ? fs.statSync(f).size : -1);

// ---- 套件目录与输出目录。日志/截图/临时 fixture/运行时生成的驱动一律进 out/，
//      .gitignore 把 out/ 挡在仓库外；要入库的静态驱动与 fixture 生成代码留在套件目录。
export const suiteDir = (metaUrl) => path.dirname(fileURLToPath(metaUrl));
export const outDir = (metaUrl) => {
  const dir = path.join(suiteDir(metaUrl), 'out');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
};