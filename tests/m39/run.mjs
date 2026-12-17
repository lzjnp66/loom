// M39 · 性能优化专项验收（WebView2 真挂起 / 歌词画布空闲零重绘 / 后台轮询与隐藏面板治理 / 电池策略与回滚）。
//
// 跑法：
//   E:\nodejs\node.exe tests/m39/run.mjs        （完整验收：S 静态 + D 无头Edge + R 真实部署exe + Z 现场）
//   E:\nodejs\node.exe tests/m39/run.mjs --dry  （只跑 S 静态定档）
//
// 铁律（H31）：任何启动 E:\loom\Loom.exe 的用例必须先挂 tests/lib/ini.mjs 挪盘盾；
// 跑前检查 tasklist，用户自己开着实例时不杀进程直接中止；绝不读取或打印 llm-keys.dat / ini.bak 明文。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execSync, execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { shieldIni, shieldLlm, shieldDb, shieldDataBaks } from '../lib/ini.mjs';
import {
  deploy, exe, iniPath, dataDir, llmKeysPath as keysPath, llmJsonPath as jsonPath,
  lyricRoot, lxRoot, suiteDir, outDir, sizeOf,
} from '../lib/env.mjs';

const root = suiteDir(import.meta.url);
const repoRoot = path.resolve(root, '..', '..');
const out = outDir(import.meta.url);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const read = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '');
const win = (p) => String(p).replace(/\//g, '\\');
const sha = (file) => (fs.existsSync(file)
  ? crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') : '(absent)');

let checks = 0, failures = 0;
const failed = [];
function check(ok, label, extra) {
  checks++;
  if (!ok) { failures++; failed.push(label); }
  console.log((ok ? 'PASS ' : 'FAIL ') + label + (extra !== undefined ? '   [' + String(extra).slice(0, 300) + ']' : ''));
}
class Fatal extends Error { }

function findEdge() {
  if (process.env.PENGUIN_EDGE && fs.existsSync(process.env.PENGUIN_EDGE)) return process.env.PENGUIN_EDGE;
  for (const p of [
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  ]) if (fs.existsSync(p)) return p;
  return null;
}
const edge = findEdge();
const dry = process.argv.includes('--dry');

function userInstanceRunning() {
  try {
    const a = execSync('tasklist /FI "IMAGENAME eq Loom.exe" /NH', { encoding: 'utf8' });
    const b = execSync('tasklist /FI "IMAGENAME eq penguin-wall.exe" /NH', { encoding: 'utf8' });
    return /Loom\.exe|penguin-wall\.exe/i.test(a + b);
  } catch (e) { return false; }
}

if (!dry && userInstanceRunning()) {
  console.error('用户自己的 Loom.exe 正在跑：请先托盘退出再跑本验收（绝不杀用户进程）。');
  process.exit(2);
}

// ---- 现场基线快照（只 stat/哈希，不读不打印密钥）
const keysBefore = sizeOf(keysPath);
const jsonHashBefore = sha(jsonPath);
const iniHashBefore = sha(iniPath);
const DB_FILES = ['core.db', 'core.db-shm', 'core.db-wal'].map((n) => dataDir + '/' + n);
const dbHashBefore = DB_FILES.map(sha);
function userDbSchema() {
  const dbPath = dataDir + '/core.db';
  if (!fs.existsSync(dbPath)) return null;
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = db.prepare("select name, sql from sqlite_master where type='table' and name not like 'sqlite_%' order by name").all();
    return { tables: rows.length, schema: rows.map((r) => r.name + '|' + r.sql).join('\n') };
  } finally { db.close(); }
}
const userSchemaBefore = userDbSchema();
const userTablesBefore = userSchemaBefore ? userSchemaBefore.tables : 0;
function inventory(dir) {
  if (!fs.existsSync(dir)) return {};
  const map = {};
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name);
    const st = fs.statSync(p);
    if (st.isFile()) map[name] = st.size + '@' + sha(p).slice(0, 12);
  }
  return map;
}
const lyricBefore = inventory(lyricRoot);
const lxBefore = inventory(lxRoot);
const baksBefore = fs.existsSync(dataDir)
  ? fs.readdirSync(dataDir).filter((n) => /^(?:loom|penguin-wall)\.ini\.bak-/.test(n)).sort() : [];
console.log('scene: llm-keys.dat=' + keysBefore + 'B (stat only), ini/llm.json/core.db* 已哈希, tables=' + userTablesBefore + ', lyric=' + Object.keys(lyricBefore).length + ' files');

// ---------------------------------------------------------------- S 静态定档
function staticChecks() {
  console.log('\n---- S) 静态定档：M39 代码契约 / 回滚开关 / 部署一致 ----');
  const interop = read(path.join(repoRoot, 'src/Interop.cs'));
  const options = read(path.join(repoRoot, 'src/Options.cs'));
  const pointer = read(path.join(repoRoot, 'src/Pointer.cs'));
  const surface = read(path.join(repoRoot, 'src/Surface.cs'));
  const sources = read(path.join(repoRoot, 'src/Sources.cs'));
  const overlay = read(path.join(repoRoot, 'src/LyricOverlay.cs'));
  const engine = read(path.join(repoRoot, 'src/Engine.cs'));
  const main = read(path.join(repoRoot, 'src/MainWindow.cs'));
  const builtin = read(path.join(repoRoot, 'assets/lyric/lyric-layer.js'));
  const template = read(path.join(repoRoot, 'assets/lyric/layer-template.js'));

  check(interop.includes('struct SYSTEM_POWER_STATUS') && interop.includes('GetSystemPowerStatus')
    && options.includes('--simulate-power'),
    'S1 Interop 接入 GetSystemPowerStatus + Options --simulate-power 测试注入开关');
  check(pointer.includes('RemoveFeed(view)') && pointer.includes('_timer.Stop()')
    && pointer.includes('pointer: timer stopped'),
    'S2 Pointer.Detach 在 _feeds.Count == 0 时停掉 40ms 计时器');
  check(sources.includes('public virtual bool WantsParallax') && surface.includes('public bool WantsParallax')
    && engine.includes('SyncCursorTimer') && engine.includes('cursor: timer idle'),
    'S3 WallpaperSource.WantsParallax + Engine.SyncCursorTimer（无视差需求时停 50ms 光标轮询）');
  check(sources.includes('TrySuspendAsync') && sources.includes('CoreWebView2MemoryUsageTargetLevel.Low')
    && sources.includes('_suspendGen') && sources.includes('WebViewSuspend'),
    'S4 WebWallpaper.Suspend 调用 TrySuspendAsync + MemoryUsageTargetLevel.Low + _suspendGen 防竞态');
  check(!overlay.includes('Visibility.Collapsed') && overlay.includes('PostClockWithPlaying(false)')
    && overlay.includes('if (_pageReady && _shown) PostClock()'),
    'S5 LyricOverlay 隐藏时只 Hide()+暂停时钟停表，绝不 Collapse CompositionControl（守 M30 红线）');
  check(engine.includes('GetMaximizedCoverFrame') && engine.includes('IsScreenCovered')
    && engine.includes('NormalizeBatteryMode') && engine.includes('BatteryPauseReason')
    && engine.includes('webview_suspend') && engine.includes('battery_mode'),
    'S6 Engine 逐屏遮挡判定 + battery_mode 白名单（saver/battery/off）+ webview_suspend 开关');
  check(main.includes('PanelAutomationActive') && main.includes('SyncPanelActivity')
    && main.includes('panel_suspend') && main.includes('TrySuspendAsync')
    && main.includes('ui: panel dormant') && main.includes('ui: panel suspended'),
    'S7 MainWindow 隐藏面板停推+合并脏标记+2s 宽限真挂起，且自动化 参数 (--eval-file/--ui-shot/--shot) 自动绕过');
  for (const [name, src] of [['内置', builtin], ['模板', template]]) {
    check(src.includes('function scheduleDraw()') && src.includes('function audioSettled()')
      && src.includes('idleStats: function ()') && src.includes('onMotionPrefChange')
      && src.includes("var VERSION = 'penguin.lyric/1'"),
      'S8 ' + name + '渲染器：scheduleDraw 按需唤醒 + audioSettled + matchMedia change + 只读 idleStats（契约不升级）');
  }
  const cFiles = ['src/Interop.cs', 'src/Options.cs', 'src/Pointer.cs', 'src/Surface.cs',
    'src/Sources.cs', 'src/LyricOverlay.cs', 'src/Engine.cs', 'src/MainWindow.cs'].map((f) => read(path.join(repoRoot, f))).join('\n');
  check(!/\bvar\s*\(|(?:^|[\s(=,+?:])\$"[^"\r\n]*\{|\?\.[A-Za-z_]/.test(cFiles),
    'S9 C# 5 语法红线：未引入 $"..." / ?. / tuple 解构');
  for (const f of ['Loom.exe', 'assets/lyric/lyric-layer.js', 'assets/lyric/layer-template.js']) {
    const repoPath = f === 'Loom.exe' ? path.join(repoRoot, 'bin', f) : path.join(repoRoot, f);
    const depPath = path.join(deploy, f);
    check(sha(repoPath) === sha(depPath), 'S10 部署副本与仓库构建一致：' + f);
  }
}

// ---------------------------------------------------------------- D 无头 Edge CDP 沙盒
function cdpClient(wsUrl) {
  const ws = new WebSocket(wsUrl);
  let id = 0;
  const pending = new Map();
  ws.addEventListener('message', (ev) => {
    const m = JSON.parse(typeof ev.data === 'string' ? ev.data : ev.data.toString());
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  });
  const opened = new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve);
    ws.addEventListener('error', () => reject(new Error('CDP websocket 连不上')));
  });
  return {
    opened,
    send(method, params) {
      return new Promise((resolve) => {
        const mid = ++id;
        pending.set(mid, resolve);
        ws.send(JSON.stringify({ id: mid, method, params: params || {} }));
      });
    },
    close() { try { ws.close(); } catch (e) { } },
  };
}

async function sandboxIdleTest(tag, layerSrc, layerName) {
  const dir = path.join(out, 'sandbox-d', tag);
  fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(path.join(root, 'm39-idle-sandbox.html'), path.join(dir, 'm39-idle-sandbox.html'));
  fs.copyFileSync(layerSrc, path.join(dir, layerName));
  const profile = path.join(out, 'edge-profile-' + tag + '-' + Date.now());
  const url = 'file:///' + path.join(dir, 'm39-idle-sandbox.html').replace(/\\/g, '/') + '?layer=' + layerName;
  const child = spawn(edge, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--disable-extensions', '--mute-audio', '--allow-file-access-from-files',
    '--user-data-dir=' + profile, '--remote-debugging-port=0', '--window-size=1280,720', url,
  ], { stdio: 'ignore' });
  const kill = () => { try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch (e) { } };

  try {
    let port = null;
    for (let i = 0; i < 60 && !port; i++) {
      await wait(250);
      const f = path.join(profile, 'DevToolsActivePort');
      if (fs.existsSync(f)) port = parseInt(read(f).split(/\r?\n/)[0], 10) || null;
    }
    if (!port) throw new Fatal(tag + ': Edge 没开出 CDP 端口');
    let targets = [];
    for (let i = 0; i < 20; i++) {
      targets = await fetch('http://127.0.0.1:' + port + '/json/list').then((r) => r.json()).catch(() => []);
      if (targets.some((t) => t.type === 'page' && t.url.includes('m39-idle-sandbox'))) break;
      await wait(250);
    }
    const target = targets.find((t) => t.type === 'page' && t.url.includes('m39-idle-sandbox'));
    if (!target) throw new Fatal(tag + ': 找不到沙盒 target');
    const cdp = cdpClient(target.webSocketDebuggerUrl);
    await cdp.opened;
    await cdp.send('Runtime.enable');
    await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: '' }] });
    const evalJs = async (expression) => {
      const r = await cdp.send('Runtime.evaluate', { expression, returnByValue: true });
      return r.result && r.result.result ? r.result.result.value : undefined;
    };

    for (let i = 0; i < 40; i++) {
      if (await evalJs('!!window.__ready')) break;
      await wait(100);
    }

    // 1) Active playback
    await evalJs('window.__startPump(true, 1000)');
    await wait(600);
    const sPlay = await evalJs('window.__stats()');
    check(sPlay.errors.length === 0 && sPlay.idle && sPlay.idle.draws >= 10 && sPlay.fullInk > 0,
      'D1[' + tag + '] 播放中持续重绘且零报错',
      'draws=' + (sPlay.idle && sPlay.idle.draws) + ' ink=' + sPlay.fullInk);

    // 2) Pause + 30Hz identical ticks -> settle to raf=false & 0 draws over 1s
    await evalJs('window.__startPump(false, 2500)');
    await wait(1100); // 等待平滑衰减与模板 180ms 淡入收敛完成
    const sIdle1 = await evalJs('window.__stats()');
    await wait(1000); // 1000ms 内 30Hz 相同消息持续投喂
    const sIdle2 = await evalJs('window.__stats()');
    check(sIdle1.idle.raf === false && sIdle2.idle.raf === false
      && sIdle2.idle.draws === sIdle1.idle.draws && sIdle2.fullInk > 0,
      'D2[' + tag + '] 暂停收敛后停掉 rAF，持续 30Hz 相同消息 1 秒内 0 次重绘（字仍在）',
      'raf=' + sIdle1.idle.raf + '->' + sIdle2.idle.raf + ' draws=' + sIdle1.idle.draws + '->' + sIdle2.idle.draws);

    // 3) Seek while paused (cross into line 2 at t=62s) -> wakes, draws, re-settles
    await evalJs('window.__stopPump()');
    await evalJs('window.__seekPaused(62000)');
    await wait(450);
    const sSeek1 = await evalJs('window.__stats()');
    await wait(500);
    const sSeek2 = await evalJs('window.__stats()');
    check(sSeek1.idle.draws > sIdle2.idle.draws && Math.round(sSeek1.pos) === 62000
      && sSeek1.idle.raf === false && sSeek2.idle.draws === sSeek1.idle.draws,
      'D3[' + tag + '] 暂停态 Seek 立即唤醒重绘并重新停回空闲零重绘',
      'draws=' + sIdle2.idle.draws + '->' + sSeek1.idle.draws + '->' + sSeek2.idle.draws + ' raf=' + sSeek1.idle.raf);

    // 4) OS prefers-reduced-motion toggled while paused -> wakes & draws final state
    await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    await wait(400);
    const sMotion = await evalJs('window.__stats()');
    check(sMotion.idle.draws > sSeek2.idle.draws && sMotion.audio.motion === 0
      && sMotion.audio.renderPulse === 0 && sMotion.stripInk === 0 && sMotion.textSolid > 0 && sMotion.idle.raf === false,
      'D4[' + tag + '] 暂停闲置时切换 OS 减弱动效：matchMedia change 唤醒重绘终态（无粒子柱、文字实心不透明）后再次停表',
      'draws=' + sSeek2.idle.draws + '->' + sMotion.idle.draws + ' motion=' + sMotion.audio.motion + ' textSolid=' + sMotion.textSolid);
    await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: '' }] });
    await wait(300);

    // 5) Resume playback -> wakes loop
    const beforeResume = await evalJs('window.__stats().idle.draws');
    await evalJs('window.__startPump(true, 62500)');
    await wait(550);
    const sResume = await evalJs('window.__stats()');
    check(sResume.idle.draws - beforeResume >= 8,
      'D5[' + tag + '] 恢复播放立即恢复连续重绘',
      'delta=' + (sResume.idle.draws - beforeResume));

    // 6) setDoc(null) -> clears once then 0 redraws even with incoming ticks
    await evalJs('window.penguinLyric.setDoc(null)');
    await wait(400);
    const sNoDoc1 = await evalJs('window.__stats()');
    await wait(800);
    const sNoDoc2 = await evalJs('window.__stats()');
    await evalJs('window.__stopPump()');
    check(sNoDoc1.fullInk === 0 && sNoDoc1.audio.mode === 'static'
      && sNoDoc1.idle.raf === false && sNoDoc2.idle.raf === false && sNoDoc2.idle.draws === sNoDoc1.idle.draws,
      'D6[' + tag + '] 无文档态清屏一次后 0 次重绘（static 档停表）',
      'ink=' + sNoDoc1.fullInk + ' draws=' + sNoDoc1.idle.draws + '->' + sNoDoc2.idle.draws);

    cdp.close();
    fs.writeFileSync(path.join(out, 'd-idle-' + tag + '.json'), JSON.stringify({ sPlay, sIdle1, sIdle2, sSeek1, sMotion, sResume, sNoDoc1, sNoDoc2 }, null, 2));
  } finally {
    kill();
    await wait(500);
  }
}

async function dynamicEdgeChecks() {
  console.log('\n---- D) 无头 Edge 沙盒：歌词画布空闲零重绘（内置 + 模板） ----');
  if (!edge) throw new Fatal('找不到 Edge（设 PENGUIN_EDGE）');
  await sandboxIdleTest('builtin', path.join(deploy, 'assets/lyric/lyric-layer.js'), 'lyric-layer.js');
  await sandboxIdleTest('template', path.join(deploy, 'assets/lyric/layer-template.js'), 'layer-template.js');
}

// ---------------------------------------------------------------- R 真部署程序（带盾）
function measureTreeMemMb(rootPid) {
  try {
    const ps = [
      '$root = ' + Number(rootPid),
      '$all = Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,WorkingSetSize',
      '$set = New-Object System.Collections.Generic.HashSet[int]',
      '[void]$set.Add($root)',
      'do {',
      '  $added = $false',
      '  foreach ($p in $all) {',
      '    if ($set.Contains([int]$p.ParentProcessId) -and -not $set.Contains([int]$p.ProcessId)) {',
      '      [void]$set.Add([int]$p.ProcessId); $added = $true',
      '    }',
      '  }',
      '} while ($added)',
      '$rows = $all | Where-Object { $set.Contains([int]$_.ProcessId) }',
      '$sum = ($rows | Measure-Object WorkingSetSize -Sum).Sum',
      '$names = ($rows | Group-Object Name | ForEach-Object { $_.Name + "x" + $_.Count }) -join ","',
      'Write-Output ([math]::Round($sum / 1MB, 1).ToString() + "|" + $rows.Count + "|" + $names)',
    ].join('; ');
    const res = execFileSync('powershell.exe', ['-NoProfile', '-Command', ps], { encoding: 'utf8' }).trim();
    const parts = res.split('|');
    return { mb: parseFloat(parts[0]) || 0, count: parseInt(parts[1], 10) || 0, names: parts[2] || '' };
  } catch (e) {
    return { mb: 0, count: 0, names: 'err:' + e.message };
  }
}

async function runExe(tag, args, seconds, sampleDelayMs) {
  const logFile = path.join(out, tag + '.log');
  fs.rmSync(logFile, { force: true });
  const child = spawn(exe, args.concat(['--test-surface', '--no-tray', '--no-dialog', '--no-we-library', '--no-lyric-library', '--no-core', '--log', logFile]),
    { stdio: 'ignore' });
  let mem = null;
  let memTimer = null;
  if (sampleDelayMs > 0) {
    memTimer = setTimeout(() => { mem = measureTreeMemMb(child.pid); }, sampleDelayMs);
  }
  await new Promise((resolve) => {
    let done = false;
    const finish = () => { if (!done) { done = true; resolve(); } };
    child.on('exit', finish);
    setTimeout(() => {
      if (!done) {
        try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch (e) { }
      }
      finish();
    }, seconds * 1000 + 25000);
  });
  if (memTimer) clearTimeout(memTimer);
  await wait(800);
  const log = read(logFile);
  if (/another instance is already running/.test(log))
    throw new Fatal('别的 penguin-wall 实例抢了互斥——请用户先托盘退出');
  return { log, mem };
}

async function realExeChecks() {
  console.log('\n---- R) 真部署程序实测（全挪盘盾保护 + 进程树内存采样） ----');
  const wallDir = path.join(out, 'wall');
  fs.mkdirSync(wallDir, { recursive: true });
  const wallHtml = path.join(wallDir, 'm39-wall.html');
  fs.writeFileSync(wallHtml, [
    '<!doctype html><meta charset="utf-8">',
    '<body style="margin:0;background:#101824;overflow:hidden"><canvas id="c" width="1280" height="720"></canvas>',
    '<script>var x=0;setInterval(function(){x=(x+1)%360;var g=document.getElementById("c").getContext("2d");',
    'g.fillStyle="hsl("+x+",60%,22%)";g.fillRect(0,0,1280,720);},33);</script></body>',
  ].join('\n'), 'utf8');
  const wallWin = win(wallHtml);

  const baks = shieldDataBaks(path.join(out, 'user-baks'));
  const ini = shieldIni();
  const llm = shieldLlm();
  const db = shieldDb();
  try {
    // R0: Active web wallpaper baseline
    ini.ensure('folders', win(wallDir));
    ini.ensure('lyrics', '0');
    const r0 = await runExe('r0-active', ['--file', wallWin, '--seconds', '7'], 7, 5200);
    check(r0.log.includes('engine: perf webview_suspend=1 battery_mode=saver')
      && r0.log.includes('m39-wall.html')
      && r0.log.includes('cursor: timer idle (no parallax consumer)')
      && !/web: suspended/.test(r0.log) && !/render off ->/.test(r0.log),
      'R0 正常活动态网页壁纸：无视差消费时不启 50ms 光标轮询，不误挂起',
      'mem=' + JSON.stringify(r0.mem));

    // R1: --paused true suspend
    const r1 = await runExe('r1-paused', ['--file', wallWin, '--paused', '--seconds', '9'], 9, 7200);
    check(r1.log.includes('render off -> user')
      && r1.log.includes('web: suspended (trySuspend=True)'),
      'R1 --paused 桌面 WebView2 真挂起：web: suspended (trySuspend=True)',
      'mem=' + JSON.stringify(r1.mem));
    if (r0.mem && r1.mem && r0.mem.mb > 0 && r1.mem.mb > 0) {
      console.log('info: 进程树 WorkingSet 实测（单次运行样本，供参考）：active=' + r0.mem.mb + 'MB (' + r0.mem.count + ' procs: ' + r0.mem.names
        + ') vs paused-suspended=' + r1.mem.mb + 'MB (' + r1.mem.count + ' procs: ' + r1.mem.names + ')');
    }

    // R2: --tray (no --eval-file / --ui-shot) -> panel dormant & TrySuspendAsync
    const r2 = await runExe('r2-tray', ['--file', wallWin, '--tray', '--seconds', '10'], 10, 8200);
    check(r2.log.includes('ui: panel dormant (musicTick & pushes paused)')
      && r2.log.includes('ui: panel suspended (trySuspend=True)')
      && !/render off ->/.test(r2.log),
      'R2 --tray 隐藏面板治理：先停止推送 (dormant) + 2s 宽限后真挂起 (trySuspend=True)，不影响桌面壁纸',
      'mem=' + JSON.stringify(r2.mem));

    // R3: Rollback switches webview_suspend=0 + panel_suspend=0
    ini.ensure('webview_suspend', '0');
    ini.ensure('panel_suspend', '0');
    const r3 = await runExe('r3-rollback', ['--file', wallWin, '--paused', '--tray', '--seconds', '8'], 8, 0);
    check(r3.log.includes('engine: perf webview_suspend=0')
      && !/web: suspended/.test(r3.log)
      && !/ui: panel suspended/.test(r3.log)
      && !/ui: panel dormant/.test(r3.log),
      'R3 回滚开关 webview_suspend=0 / panel_suspend=0 生效：均不挂起不停推');

    // R4: battery_mode policy matrix
    ini.ensure('webview_suspend', '1');
    ini.ensure('panel_suspend', '1');
    ini.ensure('battery_mode', 'saver');
    const r4a = await runExe('r4a-saver-hit', ['--file', wallWin, '--simulate-power', 'saver', '--seconds', '8'], 8, 0);
    check(r4a.log.includes('render off -> 省电模式') && r4a.log.includes('web: suspended (trySuspend=True)'),
      'R4a battery_mode=saver + saver 态 → 自动暂停并真挂起 WebView2');

    const r4b = await runExe('r4b-saver-miss', ['--file', wallWin, '--simulate-power', 'battery', '--seconds', '6'], 6, 0);
    check(!/render off ->/.test(r4b.log) && !/web: suspended/.test(r4b.log),
      'R4b battery_mode=saver + 普通电池态 → 保持运行（仅省电模式才停）');

    ini.ensure('battery_mode', 'battery');
    const r4c = await runExe('r4c-battery-hit', ['--file', wallWin, '--simulate-power', 'battery', '--seconds', '8'], 8, 0);
    check(r4c.log.includes('render off -> 电池供电') && r4c.log.includes('web: suspended (trySuspend=True)'),
      'R4c battery_mode=battery + 电池态 → 自动暂停（电池供电）并真挂起 WebView2');

    ini.ensure('battery_mode', 'off');
    const r4d = await runExe('r4d-battery-off', ['--file', wallWin, '--simulate-power', 'saver', '--seconds', '6'], 6, 0);
    check(r4d.log.includes('battery_mode=off') && !/render off ->/.test(r4d.log),
      'R4d battery_mode=off + saver 态 → 关闭电源策略，不停渲染');

    ini.ensure('battery_mode', 'invalid_xyz');
    const r4e = await runExe('r4e-battery-invalid', ['--file', wallWin, '--simulate-power', 'saver', '--seconds', '8'], 8, 0);
    check(r4e.log.includes('engine: warn battery_mode=invalid_xyz not in whitelist saver/battery/off, falling back to saver')
      && r4e.log.includes('render off -> 省电模式'),
      'R4e battery_mode 非法值 warn 并安全回落 saver');
  } finally {
    db.restore();
    llm.restore();
    ini.restore();
    baks.restore();
  }
}

let fatalError = null;
try {
  staticChecks();
  if (dry) {
    console.log('\nDRY：静态定档完成，不起浏览器与真程序。');
  } else {
    await dynamicEdgeChecks();
    await realExeChecks();
  }
} catch (err) {
  fatalError = String(err && err.stack || err);
  console.log('\nFATAL ' + fatalError);
}

// 清理临时 Edge profile
await wait(1200);
for (const n of fs.readdirSync(out)) {
  if (n.startsWith('edge-profile-')) {
    try { fs.rmSync(path.join(out, n), { recursive: true, force: true }); } catch (e) { }
  }
}

console.log('\n---- Z) 现场零污染核验 ----');
check(sizeOf(keysPath) === keysBefore, 'Z1 llm-keys.dat 字节数前后逐字节不变（只 stat）', keysBefore + ' -> ' + sizeOf(keysPath));
check(sha(jsonPath) === jsonHashBefore, 'Z2 用户 data\\llm.json 逐字节原样');
check(sha(iniPath) === iniHashBefore, 'Z3 用户 penguin-wall.ini 逐字节原样');
check(DB_FILES.every((f, i) => sha(f) === dbHashBefore[i]), 'Z4 用户 core.db/-shm/-wal 逐字节原样');
const schemaAfter = userDbSchema();
check((schemaAfter ? schemaAfter.tables : 0) === userTablesBefore
  && (schemaAfter ? schemaAfter.schema : '') === (userSchemaBefore ? userSchemaBefore.schema : ''),
  'Z5 用户数据库表数与 schema 不变', userTablesBefore + ' -> ' + (schemaAfter ? schemaAfter.tables : 0));
check(JSON.stringify(inventory(lyricRoot)) === JSON.stringify(lyricBefore), 'Z6 用户 lyric\\ 目录原样未动');
check(JSON.stringify(inventory(lxRoot)) === JSON.stringify(lxBefore), 'Z7 用户 lx\\ 原样未动');
const baksAfter = fs.existsSync(dataDir)
  ? fs.readdirSync(dataDir).filter((n) => /^(?:loom|penguin-wall)\.ini\.bak-/.test(n)).sort() : [];
check(JSON.stringify(baksAfter) === JSON.stringify(baksBefore), 'Z8 ini.bak-* 备份未丢未多');
const manifest = read(path.join(repoRoot, 'tests/out/shield-parked/manifest.json'));
check(!manifest || JSON.parse(manifest).entries.length === 0, 'Z9 挪盘盾 manifest 已清空');
check(!userInstanceRunning(), 'Z10 无残留 Loom.exe 进程');

console.log('\n' + (fatalError ? 'ABORTED: ' + fatalError : (failures === 0 ? 'ALL PASS' : failures + ' FAILURE(S)'))
  + ' (' + (checks - failures) + '/' + checks + ')');
if (failed.length) { console.log('失败清单:'); for (const f of failed) console.log('  - ' + f); }
console.log('logs: ' + out);
process.exit(fatalError || failures > 0 ? 1 : 0);
