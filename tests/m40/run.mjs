// M40 · 任务栏透明与桌面图标整理验收（零 Explorer DLL 注入 / 开关置 off 零开销 / 退出自动还原）。
//
// 跑法：
//   E:\nodejs\node.exe tests/m40/run.mjs        （完整验收：S 静态 + D Edge 面板沙盒 + R 真程序与 --m40-selftest + Z 现场）
//   E:\nodejs\node.exe tests/m40/run.mjs --dry  （只跑 S 静态定档）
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
const readAllMainCs = () => fs.readdirSync(path.join(repoRoot, 'src'))
  .filter((f) => /^MainWindow.*\.cs$/i.test(f))
  .sort()
  .map((f) => read(path.join(repoRoot, 'src', f)))
  .join('\n');
const readAllUiJs = () => {
  const jsDir = path.join(repoRoot, 'ui', 'js');
  const mods = fs.existsSync(jsDir)
    ? fs.readdirSync(jsDir).filter((f) => f.endsWith('.js')).sort().map((f) => read(path.join(jsDir, f)))
    : [];
  mods.push(read(path.join(repoRoot, 'ui', 'app.js')));
  return mods.join('\n');
};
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
const line = (text, re) => (text.match(re) || [''])[0];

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
function userDbSchema() {
  const dbPath = dataDir + '/core.db';
  if (!fs.existsSync(dbPath)) return null;
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = db.prepare("select name, sql from sqlite_master where type='table' and name not like 'sqlite_%' order by name").all();
    return { tables: rows.length, schema: rows.map((r) => r.name + '|' + r.sql).join('\n') };
  } finally { db.close(); }
}
// WAL 模式下哪怕 readOnly 打开库也会在存在未 checkpoint 的 -wal 时创建/刷新 -shm，
// 因此 dbHashBefore 必须在 userDbSchema() 之后采集（与收尾 Z4 在 schemaAfter 之前校验对称）。
const userSchemaBefore = userDbSchema();
const userTablesBefore = userSchemaBefore ? userSchemaBefore.tables : 0;
const dbHashBefore = DB_FILES.map(sha);
const iconLayoutsPath = path.join(dataDir, 'icon-layouts.json');
const iconLayoutsHashBefore = sha(iconLayoutsPath);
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
console.log('scene: llm-keys.dat=' + keysBefore + 'B (stat only), ini/llm.json/core.db* 已哈希, tables='
  + userTablesBefore + ', lyric=' + Object.keys(lyricBefore).length + ' files, icon-layouts=' + iconLayoutsHashBefore);

// ---------------------------------------------------------------- S 静态定档
function staticChecks() {
  console.log('\n---- S) 静态定档：零注入红线 / WCA & ListView 契约 / 控件无障碍 / 部署一致性 ----');
  const csNames = fs.readdirSync(path.join(repoRoot, 'src')).filter((n) => n.endsWith('.cs'));
  const allCs = csNames.map((n) => read(path.join(repoRoot, 'src', n))).join('\n');

  check(!/\b(?:LoadLibrary[AW]?|CreateRemoteThread|PAGE_EXECUTE(?:_READ|_READWRITE|_WRITECOPY)?|WINEVENT_INCONTEXT)\b/.test(allCs),
    'S1 零 Explorer DLL 注入红线：全仓 C# 无 LoadLibrary / CreateRemoteThread / PAGE_EXECUTE / WINEVENT_INCONTEXT');

  const interop = read(path.join(repoRoot, 'src/Interop.cs'));
  check(interop.includes('WCA_ACCENT_POLICY') && interop.includes('SetWindowCompositionAttribute')
    && interop.includes('SetWinEventHook') && interop.includes('SetWindowsHookEx')
    && interop.includes('LVITEMW') && interop.includes('LVHITTESTINFO')
    && interop.includes('VirtualAllocEx') && interop.includes('PAGE_READWRITE'),
    'S2 Interop：WCA 策略、out-of-context WinEvent、WH_MOUSE_LL 与只读写数据缓冲区 PAGE_READWRITE');

  const host = read(path.join(repoRoot, 'src/DesktopHost.cs'));
  check(host.includes('FindDefView') && host.includes('FindIconListView') && host.includes('FolderView'),
    'S3 DesktopHost：SHELLDLL_DefView 与 SysListView32(FolderView) 定位');

  const taskbar = read(path.join(repoRoot, 'src/TaskbarStyle.cs'));
  check(taskbar.includes('NormalizeMode') && taskbar.includes('NormalizeMaxMode') && taskbar.includes('NormalizeTint')
    && taskbar.includes('WINEVENT_OUTOFCONTEXT | Native.WINEVENT_SKIPOWNPROCESS')
    && taskbar.includes('ProcessExit') && taskbar.includes('ACCENT_ENABLE_ACRYLICBLURBEHIND')
    && taskbar.includes('0x78') && taskbar.includes('Restore()') && taskbar.includes('WM_THEMECHANGED'),
    'S4 TaskbarStyle：白名单/回退策略、非注入事件钩子、亚克力非零 alpha 与退出自动还原');

  const icons = read(path.join(repoRoot, 'src/DesktopIcons.cs'));
  check(icons.includes('IconLayoutStore') && icons.includes('ShowWindow') && icons.includes('LVS_AUTOARRANGE')
    && icons.includes('LVM_GETITEMCOUNT') && icons.includes('LVM_GETITEMTEXTW')
    && icons.includes('LVM_GETITEMPOSITION') && icons.includes('LVM_SETITEMPOSITION32')
    && icons.includes('LVM_HITTEST') && icons.includes('PostThreadMessage')
    && icons.includes('DisplaySettingsChanged') && icons.includes('MatchRestorePlan'),
    'S5 DesktopIcons：显隐切换、双击空桌面线程可净停、LVS_AUTOARRANGE 防护与同名排队还原');

  const hotkeys = read(path.join(repoRoot, 'src/Hotkeys.cs'));
  check(hotkeys.includes('IdDesktopIcons') && hotkeys.includes('ParseCombo')
    && hotkeys.includes('SetDesktopIconsHotkey') && hotkeys.includes('UnregisterHotKey(_hwnd, IdDesktopIcons)'),
    'S6 Hotkeys：桌面图标独立热键注册、解析校验与退出注销');

  const options = read(path.join(repoRoot, 'src/Options.cs'));
  const program = read(path.join(repoRoot, 'src/Program.cs'));
  check(options.includes('--no-taskbar') && options.includes('--m40-selftest')
    && program.includes('M40SelfTest.Run()'),
    'S7 Options/Program：--no-taskbar 与 --m40-selftest（在单实例 Mutex 之前运行）');

  const engine = read(path.join(repoRoot, 'src/Engine.cs'));
  check(engine.includes('TaskbarStyle') && engine.includes('DesktopIcons')
    && engine.includes('SampleWallpaperHex') && engine.includes('Taskbar.SetLocked')
    && engine.includes('Taskbar.Dispose()') && engine.includes('DesktopIcons.Dispose()'),
    'S8 Engine：M40 组件生命周期管理、壁纸采色、锁屏停表与退出销毁');

  const main = readAllMainCs();
  const tray = read(path.join(repoRoot, 'src/TrayIcon.cs'));
  check(main.includes('desktopIconsToggle') && main.includes('iconSnapshotSave')
    && main.includes('iconSnapshotRestore') && main.includes('iconSnapshotDelete')
    && main.includes('desktopIconsHotkey') && main.includes('SyncTaskbarMoodColor')
    && tray.includes('ToggleDesktopIcons'),
    'S9 MainWindow/TrayIcon：完整设置/快照命令、情绪色联动与托盘菜单项');

  const appJs = readAllUiJs();
  // 判据变更（2026-12-01，登记见 tests/README.md §M40 判据变更）：原断言写死
  // appJs.includes('sectionHead("桌面与任务栏")')，M38 把该分区从 sectionHead() 调用改成
  // 手写 '<div class="section-head"><h3>桌面与任务栏</h3>' + extraHead（因为要动态插 extraHead），
  // 函数名消失导致假失败。改为检查**标题文本真的渲染在分区头里**（两种写法都算），
  // 并且旧标题「桌面挂载」无论哪种写法都不许回来 —— 标准不降，只是不再绑实现形式。
  const hasDeskSectionTitle = appJs.includes('<h3>桌面与任务栏</h3>')
    || appJs.includes('sectionHead("桌面与任务栏")');
  const hasStaleDeskTitle = appJs.includes('sectionHead("桌面挂载")')
    || appJs.includes('<h3>桌面挂载</h3>');
  check(hasDeskSectionTitle
    && !hasStaleDeskTitle
    && appJs.includes('role="radiogroup" aria-label="任务栏样式"')
    && appJs.includes('data-desk-mode="')
    && appJs.includes('<label for="setTaskbarDynamic">')
    && appJs.includes('<label for="setTaskbarMaxMode">')
    && appJs.includes('<label for="setTaskbarTint">')
    && appJs.includes('<label for="setDesktopDblClick">')
    && appJs.includes('<label for="setDesktopIconsHotkey">')
    && appJs.includes('<label for="setIconAutoRestore">')
    && appJs.includes('<label for="iconSnapshotName">')
    && appJs.includes('<label for="iconSnapshotSelect">')
    && appJs.includes("switchHtml(\"setTaskbarDynamic\", s.taskbarDynamic !== false, true)")
    && appJs.includes("switchHtml(\"setDesktopDblClick\", !!s.desktopDblClick, true)")
    && appJs.includes("switchHtml(\"setIconAutoRestore\", !!s.iconLayoutAutoRestore, true)"),
    'S10 ui/app.js + ui/js/*.js：整合桌面与任务栏控件，全部新控件含显式 label[for] 与 role=switch');

  // 判据变更（阶段 D · 2026-12-02）：阶段 D 对 ui/style.css 执行 6 层覆盖拍平与去重，并拆分 ui/js/*.js 后在 index.html 引入；
  // 由「冻结零改动」升级为 CSS/HTML 语义不变量校验（保留 M35 tokens / in oklab / reduced-motion / transparent / inset，零 in oklch，壳锚点完好）。
  const styleCss = read(path.join(repoRoot, 'ui/style.css'));
  const styleCodeOnly = styleCss.replace(/\/\*[\s\S]*?\*\//g, '');
  const indexHtml = read(path.join(repoRoot, 'ui/index.html'));
  const cssHtmlOk = styleCss.includes('--ink-0:') && styleCss.includes('--accent:')
    && styleCss.includes('color-mix(in oklab') && styleCss.includes('prefers-reduced-motion: no-preference')
    && styleCss.includes(':root.win-transparent') && styleCss.includes(':root.win-inset')
    && !styleCodeOnly.includes('in oklch')
    && indexHtml.includes('id="app"') && indexHtml.includes('id="content"')
    && indexHtml.includes('id="side"') && indexHtml.includes('id="miniPlayer"')
    && indexHtml.includes('id="dropOverlay"') && indexHtml.includes('id="toast"')
    && indexHtml.includes('<script src="app.js"></script>');
  check(cssHtmlOk, 'S11 CSS/HTML 语义不变量：M35 tokens/in oklab/透明/无障碍动效与壳锚点完好');

  check(!/\bvar\s*\(|(?:^|[\s(=,+?:])\$"[^"\r\n]*\{|\?\.[A-Za-z_]/.test(allCs),
    'S12 C# 5 语法红线：全 src/*.cs 无 $"..." / ?. / tuple 解构');

  const uiJsFiles = fs.existsSync(path.join(repoRoot, 'ui/js'))
    ? fs.readdirSync(path.join(repoRoot, 'ui/js')).filter((f) => f.endsWith('.js')).sort().map((f) => 'ui/js/' + f)
    : [];
  for (const f of ['Loom.exe', 'ui/app.js', 'ui/style.css', 'ui/index.html', ...uiJsFiles]) {
    const repoPath = f === 'Loom.exe' ? path.join(repoRoot, 'bin', f) : path.join(repoRoot, f);
    const depPath = path.join(deploy, f);
    check(sha(repoPath) === sha(depPath), 'S13 部署副本与仓库构建一致：' + f);
  }
}

// ---------------------------------------------------------------- D 无头 Edge 沙盒 UI 检查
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

async function uiSandboxChecks() {
  console.log('\n---- D) 无头 Edge 沙盒：设置页 M40 无障碍、目标尺寸、7 分区与零横向溢出（1360 & 1080） ----');
  if (!edge) throw new Fatal('找不到 Edge（设 PENGUIN_EDGE）');
  const dir = path.join(out, 'sandbox-ui');
  fs.mkdirSync(dir, { recursive: true });
  for (const name of ['index.html', 'style.css', 'app.js']) {
    fs.copyFileSync(path.join(repoRoot, 'ui', name), path.join(dir, name));
  }
  const srcJsDir = path.join(repoRoot, 'ui', 'js');
  if (fs.existsSync(srcJsDir)) {
    const dstJsDir = path.join(dir, 'js');
    fs.mkdirSync(dstJsDir, { recursive: true });
    for (const f of fs.readdirSync(srcJsDir)) {
      if (f.endsWith('.js')) fs.copyFileSync(path.join(srcJsDir, f), path.join(dstJsDir, f));
    }
  }
  const html = read(path.join(dir, 'index.html'));
  const stub = '<script>'
    + 'window.__sent=[];'
    + 'window.chrome={webview:{postMessage:function(m){window.__sent.push(JSON.parse(m));},addEventListener:function(ev,fn){window.__onMsg=fn;}}};'
    + '</script>';
  fs.writeFileSync(path.join(dir, 'index.html'), html.replace(/<script\s+src="/, stub + '<script src="'), 'utf8');

  const profile = path.join(out, 'edge-profile-m40-' + Date.now());
  const url = 'file:///' + path.join(dir, 'index.html').replace(/\\/g, '/');
  const child = spawn(edge, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--disable-extensions', '--mute-audio', '--allow-file-access-from-files',
    '--user-data-dir=' + profile, '--remote-debugging-port=0', '--window-size=1360,860', url,
  ], { stdio: 'ignore' });
  const kill = () => { try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch (e) { } };

  try {
    let port = null;
    for (let i = 0; i < 60 && !port; i++) {
      await wait(250);
      const f = path.join(profile, 'DevToolsActivePort');
      if (fs.existsSync(f)) port = parseInt(read(f).split(/\r?\n/)[0], 10) || null;
    }
    if (!port) throw new Fatal('Edge 没开出 CDP 端口');
    let targets = [];
    for (let i = 0; i < 20; i++) {
      targets = await fetch('http://127.0.0.1:' + port + '/json/list').then((r) => r.json()).catch(() => []);
      if (targets.some((t) => t.type === 'page' && t.url.includes('sandbox-ui'))) break;
      await wait(250);
    }
    const target = targets.find((t) => t.type === 'page' && t.url.includes('sandbox-ui'));
    if (!target) throw new Fatal('找不到沙盒页面 target');
    const cdp = cdpClient(target.webSocketDebuggerUrl);
    await cdp.opened;
    await cdp.send('Runtime.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1360, height: 860, deviceScaleFactor: 1, mobile: false });
    const evalJs = async (expression) => {
      const r = await cdp.send('Runtime.evaluate', { expression, returnByValue: true });
      return r.result && r.result.result ? r.result.result.value : undefined;
    };

    for (let i = 0; i < 40; i++) {
      if (await evalJs('typeof window.__onMsg === "function"')) break;
      await wait(100);
    }

    const fakeState = {
      type: 'state',
      current: 'wall-1',
      paused: false,
      items: [{ id: 'wall-1', title: '极光测试', kind: 'image', kindLabel: '图片', ext: 'JPG', origin: '本地', w: 1920, h: 1080, size: 1.2, folder: 'E:/loom/wallpapers' }],
      folders: [{ origin: '本地', path: 'E:/loom/wallpapers' }],
      playlist: { enabled: false, shuffle: false, interval: 600, ids: [] },
      settings: {
        fps: 30, clockHz: 30, musicTickMs: 250, pauseFullscreen: true, pauseMaximized: false, autostart: false,
        mediaKeys: true, lyrics: true, lyricTopmost: false, uiMotion: true, uiTheme: 'v2',
        taskbarMode: 'acrylic', taskbarDynamic: true, taskbarMaxMode: 'acrylic', taskbarTint: 'mood',
        desktopDblClick: false, desktopIconsHotkey: 'Ctrl+Alt+H', desktopIconsVisible: true, desktopIconsAvailable: true,
        iconLayoutAutoRestore: true,
        iconSnapshots: [{ id: 'snap-1', name: '单屏主布局', topologyKey: '1920x1080@0,0', screenCount: 1, count: 14, savedAt: '2026-11-28 20:00:00', matchesCurrent: true }],
        lyric: { custom: false, template: false, commandLine: null, builtIn: 'lyric-layer.js', folder: '', ai: { providers: [] }, library: { entries: [] } },
      },
      status: { attached: true, surfaces: 1, render: '运行中', error: '', title: '极光测试', fps: 30, maximized: false },
      music: { playing: false, paused: false, open: false, positionMs: 0, durationMs: 0, volume: 80, track: null, queue: [], index: -1, core: false, queueLabel: '' },
      properties: { id: 'wall-1', items: [], values: {} },
      lx: { folder: '', parked: '', scripts: [], core: false },
    };

    await evalJs('window.__onMsg({ data: ' + JSON.stringify(fakeState) + ' }); document.querySelector("[data-view=desktop]").click();');
    await wait(250);

    const probe1360 = await evalJs(`(function(){
      var doc = document.documentElement;
      var ids = ['setTaskbarDynamic','setTaskbarMaxMode','setTaskbarTint','setDesktopDblClick','setDesktopIconsHotkey','setIconAutoRestore','iconSnapshotName','iconSnapshotSelect'];
      var labelsOk = ids.every(function(id){ return !!document.querySelector('label[for="'+id+'"]') && !!document.getElementById(id); });
      var cards = Array.from(document.querySelectorAll('.desk-mode-card[data-desk-mode]'));
      var cardsOk = cards.length === 4 && cards.every(function(c){
        var r = c.getBoundingClientRect();
        return c.getAttribute('role') === 'radio' && c.hasAttribute('aria-checked') && r.height >= 24 && r.width >= 24;
      });
      var switchesOk = ['setTaskbarDynamic','setDesktopDblClick','setIconAutoRestore'].every(function(id){
        var el = document.getElementById(id); return el && el.getAttribute('role') === 'switch';
      });
      var btns = ['btnDesktopIconsToggle','btnIconSnapSave','btnIconSnapRestore','btnIconSnapDelete'].map(function(id){
        var el = document.getElementById(id); return el ? { id: id, text: el.textContent.trim(), h: Math.round(el.getBoundingClientRect().height), disabled: el.disabled } : null;
      });
      var minH = ids.concat(['btnDesktopIconsToggle','btnIconSnapSave','btnIconSnapRestore','btnIconSnapDelete']).every(function(id){
        var el = document.getElementById(id); if (!el) return false;
        var r = el.getBoundingClientRect(); return r.height >= 24 && r.width >= 24;
      });
      var secShadows = Array.from(document.querySelectorAll('.section')).filter(function(s){ return getComputedStyle(s).boxShadow !== 'none'; }).length;
      return {
        sections: document.querySelectorAll('.section').length,
        heads: document.querySelectorAll('.section-head').length,
        h3s: document.querySelectorAll('.section-head h3').length,
        overflowX: doc.scrollWidth > doc.clientWidth,
        scrollW: doc.scrollWidth, clientW: doc.clientWidth,
        labelsOk: labelsOk && cardsOk, switchesOk: switchesOk, minH: minH, secShadows: secShadows, btns: btns
      };
    })()`);

    check(probe1360.sections === 1 && probe1360.heads === 1 && probe1360.h3s === 1,
      'D1 独立桌面页维持单分区结构（已从设置页移除重复桌面分区）', JSON.stringify({ sections: probe1360.sections, heads: probe1360.heads }));
    check(probe1360.labelsOk && probe1360.switchesOk && probe1360.minH && probe1360.secShadows === 0,
      'D2 无障碍与 M35 纪律：4 张任务栏模式卡 role=radio + 8 个表单控件全具显式 label[for]、3 开关 role=switch、目标高 ≥24px、卡片零阴影',
      JSON.stringify({ labelsOk: probe1360.labelsOk, switchesOk: probe1360.switchesOk, minH: probe1360.minH, secShadows: probe1360.secShadows }));
    check(!probe1360.overflowX, 'D3 1360×860 零横向滚动', probe1360.scrollW + '/' + probe1360.clientW);

    // Interactive commands in sandbox
    await evalJs(`(function(){
      window.__sent.length = 0;
      document.querySelector('.desk-mode-card[data-desk-mode="blur"]').click();
      document.getElementById('iconSnapshotName').value = '我的测试快照';
      document.getElementById('btnIconSnapSave').click();
      document.getElementById('btnIconSnapRestore').click();
      document.getElementById('btnIconSnapDelete').click();
      document.getElementById('btnDesktopIconsToggle').click();
    })()`);
    await wait(150);
    const cmds = await evalJs('window.__sent');
    check(cmds.some((c) => c.cmd === 'setting' && c.key === 'taskbarMode' && c.value === 'blur')
      && cmds.some((c) => c.cmd === 'iconSnapshotSave' && c.name === '我的测试快照')
      && cmds.some((c) => c.cmd === 'iconSnapshotRestore' && c.id === 'snap-1')
      && cmds.some((c) => c.cmd === 'iconSnapshotDelete' && c.id === 'snap-1')
      && cmds.some((c) => c.cmd === 'desktopIconsToggle'),
      'D4 沙盒交互发送完整 M40 JSON 命令（taskbarMode/snapshotSave/Restore/Delete/desktopIconsToggle）');

    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1080, height: 680, deviceScaleFactor: 1, mobile: false });
    await wait(250);
    const probe1080 = await evalJs('({ scrollW: document.documentElement.scrollWidth, clientW: document.documentElement.clientWidth })');
    check(probe1080.scrollW <= probe1080.clientW,
      'D5 1080×680 窄窗下第 7 分区零横向溢出', probe1080.scrollW + '/' + probe1080.clientW);

    cdp.close();
  } finally {
    kill();
    await wait(500);
  }
}

// ---------------------------------------------------------------- R 真部署程序与 --m40-selftest（全挪盘盾保护）
function shieldIconLayouts() {
  const backup = path.join(out, 'icon-layouts.shield.bak');
  fs.rmSync(backup, { force: true });
  const existed = fs.existsSync(iconLayoutsPath);
  if (existed) fs.renameSync(iconLayoutsPath, backup);
  return {
    restore() {
      fs.rmSync(iconLayoutsPath, { force: true });
      if (existed && fs.existsSync(backup)) fs.renameSync(backup, iconLayoutsPath);
    },
  };
}

async function runExe(tag, args, seconds) {
  const logFile = path.join(out, tag + '.log');
  fs.rmSync(logFile, { force: true });
  const child = spawn(exe, args.concat(['--test-surface', '--no-tray', '--no-dialog', '--no-we-library', '--no-lyric-library', '--no-core', '--log', logFile]),
    { stdio: 'ignore' });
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
  await wait(800);
  const log = read(logFile);
  if (/another instance is already running/.test(log))
    throw new Fatal('别的 penguin-wall 实例抢了互斥——请用户先托盘退出');
  return log;
}

async function realExeChecks() {
  console.log('\n---- R) 真部署程序实测（--m40-selftest + 挪盘盾生命周期与面板驱动） ----');

  // R0: --m40-selftest via deployed exe (runs before Mutex & writes nothing outside temp)
  const selfOut = execFileSync(exe, ['--m40-selftest'], { encoding: 'utf8' });
  fs.writeFileSync(path.join(out, 'r0-selftest.log'), selfOut, 'utf8');
  check(/M40 SELFTEST ALL PASS/.test(selfOut),
    'R0 部署 exe --m40-selftest 全部通过（x64 结构体偏移 + 真 WCA 句柄 + ABGR 色值 + 热键 + 布局存储）',
    line(selfOut, /M40 SELFTEST.*/));

  const baks = shieldDataBaks(path.join(out, 'user-baks'));
  const ini = shieldIni();
  const llm = shieldLlm();
  const db = shieldDb();
  const layoutsShield = shieldIconLayouts();
  const wallDir = path.join(out, 'wall');
  fs.mkdirSync(wallDir, { recursive: true });
  const wallHtml = path.join(wallDir, 'm40-wall.html');
  fs.writeFileSync(wallHtml, '<!doctype html><meta charset="utf-8"><body style="margin:0;background:#101824"></body>', 'utf8');
  const wallWin = win(wallHtml);

  try {
    // R1: Default OFF -> zero overhead, no hooks, no icon-layouts.json created
    ini.ensure('folders', win(wallDir));
    ini.ensure('lyrics', '0');
    const r1 = await runExe('r1-default-off', ['--file', wallWin, '--seconds', '5'], 5);
    check(r1.includes('m40: taskbar_mode=off dynamic=1 max=acrylic tint=off dblclick=0 hotkey=off auto_restore=0')
      && !/taskbar: win-event hook installed/.test(r1)
      && !/icons: dblclick hook installed/.test(r1)
      && !/icons: display topology watcher on/.test(r1)
      && !fs.existsSync(iconLayoutsPath),
      'R1 默认全部关闭态零开销：零 WinEvent 钩子、零 WH_MOUSE_LL、零拓扑监听，且不生成 data\\icon-layouts.json');

    // R2: Taskbar invalid values warn fallback + active hook lifecycle + --no-taskbar bypass
    ini.ensure('taskbar_mode', 'bogus_mode');
    ini.ensure('taskbar_max_mode', 'bogus_max');
    ini.ensure('taskbar_tint', 'bogus_tint');
    const r2a = await runExe('r2a-invalid', ['--file', wallWin, '--seconds', '5'], 5);
    check(r2a.includes('taskbar: warn taskbar_mode=bogus_mode')
      && r2a.includes('taskbar: warn taskbar_max_mode=bogus_max')
      && r2a.includes('taskbar: warn taskbar_tint=bogus_tint'),
      'R2a taskbar_* 非法值全部打出 warn 并回落默认');

    ini.ensure('taskbar_mode', 'acrylic');
    ini.ensure('taskbar_max_mode', 'default');
    ini.ensure('taskbar_tint', 'wallpaper');
    const r2b = await runExe('r2b-active', ['--file', wallWin, '--seconds', '6'], 6);
    check(r2b.includes('taskbar: win-event hook installed')
      && r2b.includes('taskbar: win-event hook removed')
      && (r2b.includes('taskbar: applied mode=') || r2b.includes('taskbar: no Shell_TrayWnd found'))
      && r2b.includes('taskbar: restored'),
      'R2b 任务栏样式生命周期：安装 out-of-context WinEvent 钩子 + 安全处理隔离桌面或真实任务栏 + 退出时移除并还原');

    const r2c = await runExe('r2c-notaskbar', ['--file', wallWin, '--no-taskbar', '--seconds', '5'], 5);
    check(r2c.includes('taskbar: disabled (--no-taskbar)')
      && !/taskbar: win-event hook installed/.test(r2c),
      'R2c --no-taskbar 命令行硬关绕过所有任务栏钩子');

    // R3: Double-click hook + global hotkey install/remove & invalid hotkey reject
    ini.ensure('taskbar_mode', 'off');
    ini.ensure('desktop_dblclick_hide', '1');
    ini.ensure('desktop_icons_hotkey', 'Ctrl+Alt+F9');
    ini.ensure('icon_layout_auto_restore', '1');
    const r3 = await runExe('r3-icons-hooks', ['--file', wallWin, '--seconds', '6'], 6);
    check(r3.includes('icons: dblclick hook installed')
      && r3.includes('icons: dblclick hook removed')
      && r3.includes('icons: display topology watcher on')
      && r3.includes('icons: display topology watcher off')
      && (r3.includes('hotkey: desktop icons registered (Ctrl+Alt+F9)')
        || r3.includes('hotkey: desktop icons RegisterHotKey failed')),
      'R3 双击线程钩子 / 拓扑监听 / 全局热键启停闭环且退出净卸载');

    // R4: Real GUI drive via --eval-file + --ui-shot
    ini.ensure('desktop_dblclick_hide', '0');
    ini.ensure('desktop_icons_hotkey', 'off');
    ini.ensure('icon_layout_auto_restore', '0');
    const drive = path.join(out, 'drive-m40.js');
    fs.writeFileSync(drive, [
      '(function () {',
      '  var post = function (t) { window.chrome.webview.postMessage(JSON.stringify({ cmd: "log", text: "m40probe: " + t })); };',
      '  var nav = function (v) { var el = document.querySelector("[data-view=\\"" + v + "\\"]"); if (el) el.click(); };',
      '  function step() {',
      '    var title = document.getElementById("viewTitle");',
      '    if (!title || title.textContent !== "桌面美化与整理") { nav("desktop"); setTimeout(step, 700); return; }',
      '    var modeCard = document.querySelector(".desk-mode-card[data-desk-mode=\\"clear\\"]");',
      '    var tint = document.getElementById("setTaskbarTint");',
      '    var dbl = document.getElementById("setDesktopDblClick");',
      '    var btn = document.getElementById("btnDesktopIconsToggle");',
      '    if (!modeCard || !tint || !dbl || !btn) { setTimeout(step, 500); return; }',
      '    modeCard.click();',
      '    tint.value = "mood"; tint.dispatchEvent(new Event("change"));',
      '    dbl.checked = true; dbl.dispatchEvent(new Event("change"));',
      '    btn.scrollIntoView({ block: "center" });',
      '    btn.click();',
      '    post("done sections=" + document.querySelectorAll(".section").length + " mode=clear dbl=" + dbl.checked);',
      '  }',
      '  setTimeout(step, 600);',
      '})();',
    ].join('\n'), 'utf8');
    const shot = path.join(out, 'm40-settings-1360.png');
    fs.rmSync(shot, { force: true });
    const r4 = await runExe('r4-panel-gui', ['--file', wallWin, '--eval-file', drive, '--ui-shot', shot, '--ui-shot-at', '6', '--seconds', '9'], 9);
    const iniAfterGui = read(iniPath);
    check(r4.includes('m40probe: done sections=1 mode=clear dbl=true')
      && iniAfterGui.includes('taskbar_mode=clear')
      && iniAfterGui.includes('taskbar_tint=mood')
      && iniAfterGui.includes('desktop_dblclick_hide=1')
      && (r4.includes('icons: visible ->') || r4.includes('icons: no desktop SysListView32 found'))
      && fs.existsSync(shot) && sizeOf(shot) > 20 * 1024,
      'R4 真程序 GUI 面板交互：第 7 分区写入 ini（clear/mood/dblclick=1）+ 显隐降级与截图实证',
      'shot=' + Math.round(sizeOf(shot) / 1024) + 'KB');
  } finally {
    layoutsShield.restore();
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
    await uiSandboxChecks();
    await realExeChecks();
  }
} catch (err) {
  fatalError = String(err && err.stack || err);
  console.log('\nFATAL ' + fatalError);
}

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
const dbHashAfter = DB_FILES.map(sha);
check(dbHashAfter.every((h, i) => h === dbHashBefore[i]),
  'Z4 用户 core.db/-shm/-wal 逐字节原样',
  DB_FILES.map((f, i) => path.basename(f) + ':' + (dbHashAfter[i] === dbHashBefore[i] ? 'ok' : 'MISMATCH')).join(', '));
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
check(sha(iconLayoutsPath) === iconLayoutsHashBefore, 'Z11 data\\icon-layouts.json 与测试前一致（未产生残留）', iconLayoutsHashBefore + ' -> ' + sha(iconLayoutsPath));

console.log('\n' + (fatalError ? 'ABORTED: ' + fatalError : (failures === 0 ? 'ALL PASS' : failures + ' FAILURE(S)'))
  + ' (' + (checks - failures) + '/' + checks + ')');
if (failed.length) { console.log('失败清单:'); for (const f of failed) console.log('  - ' + f); }
console.log('logs: ' + out);
process.exit(fatalError || failures > 0 ? 1 : 0);
