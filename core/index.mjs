/* PenguinWall sidecar - the process behind the wallpaper that is allowed to fail.
 *
 * Started by the kernel (src/Core.cs) with a token and a connection-file path. It opens the
 * SQLite store, listens on a system-assigned loopback port, then publishes {port, token, pid}
 * in that file so the kernel - and the panel - know where to talk. stdout/stderr go straight
 * into the wallpaper's log.
 *
 * Nothing here is allowed to keep the desktop waiting: if this process dies the wallpaper
 * keeps rendering, and the kernel restarts it.
 */

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openStore } from './store.mjs';
import { createApi } from './api.mjs';
import { createProxy, probeAudioUrl } from './proxy.mjs';
import { createFallback } from './fallback.mjs';
import { createLx } from './lx.mjs';
import { createResolver } from './resolve.mjs';
import { createLyricApi } from './lyric-api.mjs';
import { createLyricService } from './lyric-service.mjs';
import { createMusicResolver } from './music-resolver.mjs';
import { getJson } from './http.mjs';
import { createQishuLyric } from './qs-lyric.mjs';
import { createSearch } from './search.mjs';
import { createLlm } from './llm.mjs';
import { createMood } from './mood.mjs';
import { createMoodTemplate } from './mood-template.mjs';
import { createPlaylists } from './playlists.mjs';
import { createAudio, audioSettings } from './audio.mjs';
import { createNeteaseAccount } from './netease-account.mjs';
import { createQqAccount } from './qq-account.mjs';
import { createVideo } from './video.mjs';
import { createReader } from './reader.mjs';
import { createRhythm } from './rhythm.mjs';
import { createWebViewBridge } from './webview-fetch.mjs';

const VERSION = 'penguin-core/1';
const startedAt = Date.now();

const args = parseArgs(process.argv.slice(2));
const token = args.token || '';
const connectionFile = args.file || '';
const dbFile = args.db || path.join(defaultFolder(), 'core.db');

if (!token) fail('no --token given');
if (!connectionFile) fail('no --file given');

const log = (message) => console.error(message);
const store = openStore(dbFile);
// The local resolver black-holes some hosts (the 星海 source's own backend among them); the
// resolver asks again over DNS-over-HTTPS instead of believing 0.0.0.0.
const resolver = createResolver({ doh: args.doh, log });
const proxy = createProxy({ log, lookup: resolver.lookup });
// ffmpeg gets the loopback proxy URL: it never sees a hostname we had to fix.
const loopback = () => (server.address() ? 'http://127.0.0.1:' + server.address().port
  + '/proxy?token=' + encodeURIComponent(token) + '&' : null);
const audioToolPath = args['audio-tool'] || findAudioTool();
const ffmpegPath = args.ffmpeg || findFfmpeg();
const fallback = createFallback({
  // 内核给的是 <exe>\data\cache\audio：程序自己目录，不再往 %LOCALAPPDATA% 写。
  cacheDir: args.cache || path.join(defaultFolder(), 'cache', 'audio'),
  audioTool: audioToolPath,
  ffmpeg: ffmpegPath,
  loopback,
  log,
});
// M22 C1 · 音频分析：ini audio_reactive / --no-audio 关掉时不分析、不建表；没解码器只降级不报错。
const audioPrefs = audioSettings({ args, dbFile });
const audio = createAudio({
  store,
  audioTool: audioToolPath,
  ffmpeg: ffmpegPath,
  enabled: audioPrefs.enabled,
  disableReason: audioPrefs.reason,
  analyseLimitSec: audioPrefs.limitSec,
  autoStyle: audioPrefs.autoStyle,   // M23: ini auto_style=0 -> analysis answer omits autoStyle
  loopback,
  log,
});
const lx = createLx({
  // 只读我们自己的 lx 目录（<exe>\lx\*.js）。LX 客户端那套 user_api.json 不再读：用户要自己加音源。
  folder: args['lx-folder'] || path.join(defaultFolder(), 'lx'),
  lookup: resolver.lookup,
  log,
});
const lyricKgKrc = !args['no-lyric-kg-krc'];
const lyricApi = createLyricApi({ lookup: resolver.lookup, log, kgKrc: lyricKgKrc });
// 汽水逐字是可选增强（ini lyric_qs，默认关）：关着就整个不建，播放路径一个字都不多问。
// 借中转搜 id，拿到 id 后歌词自己直连官方取（见 qs-lyric.mjs 头部的取舍说明）。
// 服务永远建：「换源」里手动指定汽水时，即使自动那档关着也要能用。
// 自动尝试由 qsAuto（ini lyric_qs）决定，路由里区分「默认」和「用户显式要求」。
const qsLyric = createQishuLyric({
  log,
  json: (url, options = {}) => getJson(url, {
    referer: options.referer,
    timeout: options.timeout || 8000,
    lookup: resolver.lookup,
  }),
});
const qsAuto = !!args['lyric-qs'];
const search = createSearch({ lookup: resolver.lookup, log });
// 大模型只干一件事：歌词 + 参考渲染器 -> 一版新脚本。key 由内核放在请求体里传过来。
// M24：提示词外置（assets/prompts/），音频摘要从 M22 分析缓存取真值——把 audio 递进去。
const llm = createLlm({ log, audio });
// M29 C1 · Pass 1 情绪画像：歌词 + M22 真音频摘要 -> 画像 JSON；坏 JSON 退启发式不烧 token。
const mood = createMood({ log, audio });
// §13.10 零 token 情绪参数化模板：无需 API Key 与网络往返即可按情绪画像/歌词/音频分析产出渲染器。
const moodTemplate = createMoodTemplate({ log, audio });
// 歌单：链接解析 / .lxmc 导入 / 我的喜欢。存进同一个 sqlite。
const playlists = createPlaylists({ store, lookup: resolver.lookup, log });
const lyricManualIo = !args['no-lyric-manual-io'];
const wyAccount = createNeteaseAccount({ lookup: resolver.lookup, log });
const txAccount = createQqAccount({ lookup: resolver.lookup, log });
const videoEnabled = !args['no-video'];
const videoAdFilter = !args['no-video-ad-filter'];
const videoSniff = !args['no-video-sniff'];
const videoAiAssist = !args['no-video-ai-assist'];
const videoDanmakuApi = typeof args['video-danmaku-api'] === 'string' ? args['video-danmaku-api'] : '';
const readerEnabled = !args['no-reader'];
const readerCacheChapters = args['reader-cache-chapters'] !== undefined ? Number(args['reader-cache-chapters']) : 3;
const readerTtsHttp = typeof args['reader-tts-http'] === 'string' ? args['reader-tts-http'] : '';
const webviewBridge = ((readerEnabled || videoEnabled) && process.env.PENGUIN_WEBVIEW_FETCH_URL && process.env.PENGUIN_WEBVIEW_FETCH_TOKEN)
  ? createWebViewBridge({
    url: process.env.PENGUIN_WEBVIEW_FETCH_URL,
    token: process.env.PENGUIN_WEBVIEW_FETCH_TOKEN,
    log,
  })
  : null;
const video = createVideo({
  store,
  sourcesDir: args['video-dir'] || path.join(defaultFolder(), 'video', 'sources'),
  enabled: videoEnabled,
  adFilterEnabled: videoAdFilter,
  sniffEnabled: videoSniff,
  danmakuApi: videoDanmakuApi,
  lookup: resolver.lookup,
  log,
  webviewBridge,
});
const reader = createReader({
  store,
  sourcesDir: args['books-dir'] || path.join(defaultFolder(), 'books', 'sources'),
  enabled: readerEnabled,
  cacheChapters: readerCacheChapters,
  ttsHttpUrl: readerTtsHttp,
  lookup: resolver.lookup,
  log,
  webviewBridge,
});
const rhythmEnabled = !!args['rhythm-enabled'];
const rhythm = createRhythm({ store, enabled: rhythmEnabled, log });
const musicResolver = createMusicResolver({
  lx,
  wyAccount,
  txAccount,
  search,
  probeAudioUrl,
  lookup: resolver.lookup,
  log,
});
const lyricService = createLyricService({
  store,
  lx,
  lyricApi,
  search,
  qsLyric,
  qsAuto,
  lyricManualIo,
  lyricKgKrc,
});
const api = createApi({ store, token, startedAt, version: VERSION, proxy, fallback, lx, resolver, lyricApi, qsLyric, qsAuto, search, llm, mood, moodTemplate, playlists, audio, wyAccount, txAccount, musicResolver, lyricService, lyricManualIo, lyricKgKrc, video, videoProxy: video.proxy, videoEnabled, videoAiAssist, reader, readerEnabled, rhythm });
const server = http.createServer((req, res) => {
  api(req, res).catch((error) => {
    try { res.writeHead(500); res.end('{}'); } catch { /* already gone */ }
    console.error('request failed: ' + ((error && error.stack) || error));
  });
});
server.requestTimeout = 0;
server.keepAliveTimeout = 60000;

server.on('error', (error) => {
  console.error('cannot listen: ' + ((error && error.message) || error));
  process.exit(1);
});

server.listen(Number(args.port) || 0, '127.0.0.1', () => {
  const port = server.address().port;
  writeConnection({ port, token, pid: process.pid, startedAt, version: VERSION, db: dbFile });
  // One line on stderr, so it lands in the wallpaper's log with the kernel's own lines around it.
  console.log('listening on 127.0.0.1:' + port + ' pid=' + process.pid + ' db=' + dbFile);
  lx.start();   // 音源脚本要几秒才报 sources，不挡监听
});

function writeConnection(payload) {
  try {
    fs.mkdirSync(path.dirname(connectionFile), { recursive: true });
    const temporary = connectionFile + '.tmp';
    fs.writeFileSync(temporary, JSON.stringify(payload, null, 2) + '\n');
    fs.renameSync(temporary, connectionFile);   // atomic: the kernel never reads half a file
  } catch (error) {
    fail('cannot write ' + connectionFile + ': ' + ((error && error.message) || error));
  }
}

function shutdown(signal) {
  console.log(signal + ', shutting down');
  try { lx.stop(); } catch { /* scripts already gone */ }
  try { video.close(); } catch { /* video runner already gone */ }
  try { reader.close(); } catch { /* reader runner already gone */ }
  try { audio.close(); } catch { /* no job running */ }
  try { server.close(); } catch { /* not listening */ }
  try { if (fs.existsSync(connectionFile)) fs.unlinkSync(connectionFile); } catch { /* fine */ }
  store.close();
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('exit', () => {
  try { if (fs.existsSync(connectionFile)) fs.unlinkSync(connectionFile); } catch { /* fine */ }
});
process.on('uncaughtException', (error) => {
  console.error('uncaught: ' + ((error && error.stack) || error));
  process.exit(1);
});
process.on('unhandledRejection', (error) => {
  console.error('unhandled rejection: ' + ((error && error.stack) || error));
  process.exit(1);
});

// The kernel holds our stdin open and never writes to it. If it crashes, the pipe closes and we
// see EOF - exit instead of lingering as an orphan holding the database and the port.
process.stdin.resume();
process.stdin.on('end', () => shutdown('parent gone'));
process.stdin.on('error', () => shutdown('parent gone'));

/** Only a fallback: the kernel always passes --db/--cache/--lx-folder under its own folder. */
function defaultFolder() {
  const root = process.env.LOCALAPPDATA || process.cwd();
  return path.join(root, 'penguin-wall');
}

/** Bundled or PATH loom-audio.exe, unless the kernel passed --audio-tool. */
function findAudioTool() {
  const names = process.platform === 'win32' ? ['loom-audio.exe', 'loom-audio'] : ['loom-audio'];
  const coreDir = path.dirname(fileURLToPath(import.meta.url));
  const bundledDirs = [
    path.resolve(coreDir, '..'),
    path.resolve(coreDir, '..', 'runtime'),
    path.resolve(coreDir, '..', 'lib'),
  ];
  for (const dir of bundledDirs) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      try { if (fs.existsSync(candidate)) return candidate; } catch { /* unreadable entry */ }
    }
  }
  const dirs = String(process.env.PATH || '').split(path.delimiter);
  for (const dir of dirs) {
    if (!dir) continue;
    for (const name of names) {
      const candidate = path.join(dir.trim(), name);
      try { if (fs.existsSync(candidate)) return candidate; } catch { /* unreadable entry */ }
    }
  }
  return null;
}

/** ffmpeg on PATH, unless the kernel passed --ffmpeg (it knows the ini setting). */
function findFfmpeg() {
  const names = process.platform === 'win32' ? ['ffmpeg.exe', 'ffmpeg'] : ['ffmpeg'];
  const dirs = String(process.env.PATH || '').split(path.delimiter);
  for (const dir of dirs) {
    if (!dir) continue;
    for (const name of names) {
      const candidate = path.join(dir.trim(), name);
      try { if (fs.existsSync(candidate)) return candidate; } catch { /* unreadable entry */ }
    }
  }
  return null;
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) out[key] = true;
    else { out[key] = next; i++; }
  }
  return out;
}

function fail(message) {
  console.error(message);
  process.exit(2);
}
