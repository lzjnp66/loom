/* BUG-019 / BUG-020 & 音游-歌词律动壁纸 离线回归单测
 * Run with: node --test --test-timeout=15000 core/test/bugs-019-020.test.mjs
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('音游-歌词律动 wallpaper ships valid project.json and guards rhythm clock before first tick', () => {
  const projPath = path.join(ROOT, 'wallpapers', '音游-歌词律动', 'project.json');
  assert.ok(fs.existsSync(projPath), 'wallpapers/音游-歌词律动/project.json must exist');
  const proj = JSON.parse(fs.readFileSync(projPath, 'utf8'));
  assert.equal(proj.type, 'web');
  assert.equal(proj.file, 'index.html');
  assert.ok(typeof proj.title === 'string' && proj.title.length > 0);

  const html = read('wallpapers/音游-歌词律动/index.html');
  assert.ok(
    html.includes('if (window.penguinRhythm)') && html.includes('window.penguinRhythm.lastClock ? window.penguinRhythm.getNowMs() : 0'),
    'getPlayNowMs() must return 0 instead of performance.now() before first rhythm-clock tick'
  );
});

test('C# 5 syntax, line limits, and WebView2 fullscreen host invariants', () => {
  const lineLimits = [
    ['src/MainWindow.cs', 1400],
    ['ui/js/views-reader.js', 850],
    ['ui/js/views-reader-page.js', 850],
    ['ui/js/views-video-player.js', 850],
    ['ui/js/views-video-overlay.js', 850],
    ['ui/js/views-video.js', 850],
    ['ui/app.js', 850],
  ];
  for (const [rel, maxLines] of lineLimits) {
    const lines = read(rel).split(/\r?\n/).length;
    assert.ok(lines <= maxLines, `${rel} must be <= ${maxLines} lines (got ${lines})`);
  }

  for (const rel of ['src/MainWindow.cs', 'src/MainWindow.Video.cs']) {
    const stripped = read(rel)
      .replace(/\/\/.*$/gm, '')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/"(?:\\.|[^"\\])*"/g, '""');
    assert.ok(
      !/\bvar\s*\(|(?:^|[\s(=,+?:])\$"[^"\r\n]*\{|\?\.[A-Za-z_]|\bnameof\s*\(|\busing\s+var\b/.test(stripped),
      `${rel} must obey C# 5 syntax rules`
    );
  }

  const mainCs = read('src/MainWindow.cs');
  const mainVideoCs = read('src/MainWindow.Video.cs');
  assert.ok(mainCs.includes('ContainsFullScreenElementChanged += OnContainsFullScreenElementChanged;'));
  assert.ok(mainCs.includes('ExitWebFullScreenIfNeeded()'));
  assert.ok(mainCs.includes('_isWebFullScreen'));
  assert.ok(mainVideoCs.includes('OnContainsFullScreenElementChanged'));
  assert.ok(mainVideoCs.includes('ExitWebFullScreenIfNeeded'));
  assert.ok(mainVideoCs.includes('System.Windows.Point'));
  assert.ok(mainVideoCs.includes('Native.SetWindowPos'));
});

test('BUG-019: reader TOC search updates rdTocList without calling renderReader and handles Escape', () => {
  const elements = {
    content: { innerHTML: '', scrollTop: 0, classList: { add() {}, remove() {} } },
    rdTocList: { innerHTML: '' },
    rdTocCount: { textContent: '' },
  };
  const sandbox = {
    Math, Number, String, Boolean, Array, Object, JSON, Date, RegExp, Error, Promise,
    parseInt, parseFloat, isNaN, isFinite, encodeURIComponent, URLSearchParams,
    setTimeout, clearTimeout,
    location: { search: '' },
    window: null,
    addEventListener() {},
    document: {
      activeElement: null,
      hidden: false,
      title: '',
      documentElement: { classList: { toggle() {} } },
      getElementById: (id) => elements[id] || null,
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener() {},
    },
    chrome: { webview: { addEventListener() {}, postMessage() {} } },
  };
  sandbox.window = sandbox;

  vm.runInNewContext(read('ui/js/core.js'), sandbox);
  const PW = sandbox.PW;
  PW.toast = () => {};
  PW.renderVideo = () => {};

  vm.runInNewContext(read('ui/js/views-reader-page.js'), sandbox);
  vm.runInNewContext(read('ui/js/views-reader.js'), sandbox);

  let fullRenderCount = 0;
  const origRenderReader = PW.renderReader;
  PW.renderReader = function () {
    fullRenderCount++;
    return origRenderReader();
  };

  PW.ui.view = 'reader';
  const st = PW.ui.reader;
  st.subTab = 'read';
  st.tocOpen = true;
  st.tocQuery = '';
  st.chapters = [
    { index: 0, title: '第一章 起风了', cached: true },
    { index: 1, title: '第二章 暗夜行路', cached: false },
    { index: 2, title: '第三章 黎明将至', cached: false },
  ];

  const handledInput = PW.handleReaderInput({ id: 'rdTocSearch', value: '第二章' });
  assert.equal(handledInput, true);
  assert.equal(st.tocQuery, '第二章');
  assert.equal(fullRenderCount, 0, 'typing in #rdTocSearch must NOT trigger full renderReader()');
  assert.ok(elements.rdTocList.innerHTML.includes('第二章 暗夜行路'));
  assert.ok(!elements.rdTocList.innerHTML.includes('第一章 起风了'));
  assert.equal(elements.rdTocCount.textContent, '目录（3 章）');

  const searchInput = { id: 'rdTocSearch', tagName: 'INPUT', value: '第二章' };
  const escClearHandled = PW.handleReaderKeydown({
    key: 'Escape',
    isComposing: false,
    target: searchInput,
    preventDefault() {},
  });
  assert.equal(escClearHandled, true);
  assert.equal(st.tocQuery, '');
  assert.equal(searchInput.value, '');
  assert.ok(elements.rdTocList.innerHTML.includes('第一章 起风了'));
  assert.equal(st.tocOpen, true);

  const escCloseHandled = PW.handleReaderKeydown({
    key: 'Escape',
    isComposing: false,
    target: searchInput,
    preventDefault() {},
  });
  assert.equal(escCloseHandled, true);
  assert.equal(st.tocOpen, false);

  const readerCss = read('ui/reader.css');
  assert.ok(/\.rd-input\s*\{[^}]*user-select:\s*text/s.test(readerCss), '.rd-input must allow user-select: text');
});

test('BUG-020: views-video-player uses host-driven fullscreen and video.css styles .vid-host-fullscreen stage', () => {
  const fsBtn = { textContent: '全屏' };
  const docClasses = new Set();
  const posted = [];
  let reqFsCalls = 0;
  const fakeCard = {
    requestFullscreen: () => {
      reqFsCalls++;
      return Promise.resolve();
    },
  };

  const sandbox = {
    Math, Number, String, Boolean, Array, Object, JSON, Date, RegExp, Error, Promise,
    parseInt, parseFloat, isNaN, isFinite, encodeURIComponent, URLSearchParams,
    setTimeout, clearTimeout,
    location: { search: '' },
    window: null,
    addEventListener() {},
    document: {
      activeElement: null,
      fullscreenElement: null,
      documentElement: { classList: { toggle(cls, force) { if (force) docClasses.add(cls); else docClasses.delete(cls); } } },
      getElementById: (id) => (id === 'vidPlayerCard' ? fakeCard : null),
      querySelector: (sel) => (sel === '[data-video-player="fullscreen"]' ? fsBtn : null),
      querySelectorAll: () => [],
      addEventListener() {},
    },
    chrome: { webview: { addEventListener() {}, postMessage(msg) { posted.push(JSON.parse(msg)); } } },
  };
  sandbox.window = sandbox;

  vm.runInNewContext(read('ui/js/core.js'), sandbox);
  const PW = sandbox.PW;
  PW.toast = () => {};
  vm.runInNewContext(read('ui/js/views-video-overlay.js'), sandbox);
  vm.runInNewContext(read('ui/js/views-video-player.js'), sandbox);

  PW.ui.view = 'video';
  PW.ui.video.subTab = 'detail';
  PW.ui.video.detail = { sourceId: 's1', detailId: 'd1', name: '测试影片', lines: ['默认'], episodes: [[{ name: '第1集', url: 'u1' }]] };

  const stageHtml = PW.videoPlayerStageHtml();
  assert.ok(stageHtml.includes('data-video-player="fullscreen">全屏</button>'));

  // Clicking fullscreen uses host command setFullscreen rather than DOM requestFullscreen
  assert.equal(PW.handleVideoPlayerClick({ dataset: { videoPlayer: 'fullscreen' } }), true);
  assert.equal(reqFsCalls, 0, 'must NOT call DOM element.requestFullscreen()');
  assert.equal(PW.ui.video.fullscreen, true);
  assert.equal(docClasses.has('vid-host-fullscreen'), true);
  assert.equal(fsBtn.textContent, '退出全屏');
  assert.deepEqual(posted[posted.length - 1], { cmd: 'video', action: 'setFullscreen', value: true });

  // Escape exits fullscreen cleanly via host command
  assert.equal(PW.handleVideoKeydown({ key: 'Escape', preventDefault() {} }), true);
  assert.equal(PW.ui.video.fullscreen, false);
  assert.equal(docClasses.has('vid-host-fullscreen'), false);
  assert.equal(fsBtn.textContent, '全屏');
  assert.deepEqual(posted[posted.length - 1], { cmd: 'video', action: 'setFullscreen', value: false });

  // Receiving host videoFullscreenState syncs UI without echoing setFullscreen back
  const beforeSyncLen = posted.length;
  assert.equal(PW.handleVideoLinkMessage({ type: 'videoFullscreenState', active: true }), true);
  assert.equal(PW.ui.video.fullscreen, true);
  assert.equal(docClasses.has('vid-host-fullscreen'), true);
  assert.equal(fsBtn.textContent, '退出全屏');
  assert.equal(posted.length, beforeSyncLen, 'videoFullscreenState must not echo setFullscreen');
  assert.equal(PW.handleVideoLinkMessage({ type: 'videoFullscreenState', active: false }), true);
  assert.equal(PW.ui.video.fullscreen, false);
  assert.equal(docClasses.has('vid-host-fullscreen'), false);
  assert.equal(fsBtn.textContent, '全屏');

  // Guard check when global document is absent in minimal vm sandboxes
  const noDocSandbox = {
    Math, Number, String, Boolean, Array, Object, JSON, Date, RegExp, Error, Promise,
    parseInt, parseFloat, isNaN, isFinite, encodeURIComponent, URLSearchParams,
    window: null,
    addEventListener() {},
    chrome: { webview: { addEventListener() {}, postMessage() {} } },
  };
  noDocSandbox.window = noDocSandbox;
  vm.runInNewContext(read('ui/js/core.js'), noDocSandbox);
  vm.runInNewContext(read('ui/js/views-video-player.js'), noDocSandbox);
  noDocSandbox.PW.ui.video.detail = { sourceId: 's1', detailId: 'd1', name: '测试', lines: ['默认'], episodes: [[{ name: '1', url: 'u' }]] };
  assert.ok(noDocSandbox.PW.videoPlayerStageHtml().includes('data-video-player="fullscreen"'));

  const videoCss = read('ui/video.css');
  assert.ok(videoCss.includes(':root.vid-host-fullscreen .vid-player-card'));
  assert.ok(videoCss.includes(':root.vid-host-fullscreen .vid-player-card .vid-stage'));
  assert.ok(videoCss.includes('.vid-player-card:fullscreen'));
  assert.ok(videoCss.includes('.vid-player-card::backdrop'));
  assert.ok(/\.vid-player-card:fullscreen\s+\.vid-stage[\s\S]*?\{[^}]*max-height:\s*none/s.test(videoCss));
});

test('BUG-020/021: host fullscreen protocol guards _hostFullScreenOwned and state pushes keep mounted video DOM', () => {
  const mainCs = read('src/MainWindow.cs');
  const scheduleMatch = /private void ScheduleSaveBounds\(\)[\s\S]*?\n        \}/.exec(mainCs);
  assert.ok(scheduleMatch, 'ScheduleSaveBounds block must exist');
  assert.ok(scheduleMatch[0].includes('if (_isWebFullScreen) return;'), 'ScheduleSaveBounds must bail out in fullscreen');
  assert.ok(!scheduleMatch[0].includes('ExitWebFullScreenIfNeeded'), '_boundsTimer.Tick must NOT exit fullscreen');

  const onClosingMatch = /private void OnClosing\([\s\S]*?\n        \}/.exec(mainCs);
  assert.ok(onClosingMatch && onClosingMatch[0].includes('ExitWebFullScreenIfNeeded()'), 'OnClosing must still exit fullscreen');

  const mainVideoCs = read('src/MainWindow.Video.cs');
  assert.ok(mainVideoCs.includes('private bool _hostFullScreenOwned;'));
  assert.ok(mainVideoCs.includes('case "setFullscreen":'));
  assert.ok(mainVideoCs.includes('PreviewKeyDown += OnVideoPreviewKeyDown;'));
  assert.ok(mainVideoCs.includes('if (_hostFullScreenOwned) return;'));
  assert.ok(mainVideoCs.includes('msg["type"] = "videoFullscreenState";'));
  assert.ok(mainVideoCs.includes('if (_boundsTimer != null) _boundsTimer.Stop();'));
  assert.ok(mainVideoCs.includes('double.IsNaN(_preFullscreenBounds.Left)'));
  assert.ok(mainVideoCs.includes('video: fullscreen toggle failed:'));

  const appJs = read('ui/app.js');
  assert.ok(appJs.includes('function isActiveVideoMounted()'));
  assert.ok(appJs.includes('renderAll(true)'));

  const coreIdx = read('core/index.mjs');
  assert.ok(coreIdx.includes('server.requestTimeout = 0;'));
});

test('BUG-022: HLS resilience config, buffer-hole jump, stall watchdog, and error recovery', () => {
  let capturedCfg = null;
  let startLoadCalls = [];
  let recoverMediaCalls = 0;
  let renderCalls = 0;
  let watchCallback = null;
  let nowMs = 10000;
  const RealDate = Date;
  class FakeDate extends RealDate {
    constructor(...args) { super(...(args.length ? args : [nowMs])); }
    static now() { return nowMs; }
  }
  const handlers = {};
  class FakeHls {
    constructor(cfg) { capturedCfg = cfg; }
    static isSupported() { return true; }
    on(ev, fn) { handlers[ev] = fn; }
    loadSource() {}
    attachMedia() {}
    startLoad(pos) { startLoadCalls.push(pos); }
    recoverMediaError() { recoverMediaCalls++; }
    swapAudioCodec() {}
    destroy() {}
  }
  FakeHls.Events = { MANIFEST_PARSED: 'hlsManifestParsed', ERROR: 'hlsError' };
  FakeHls.ErrorTypes = { MEDIA_ERROR: 'mediaError', NETWORK_ERROR: 'networkError' };

  const vidListeners = {};
  const fakeVid = {
    paused: false,
    ended: false,
    readyState: 4,
    currentTime: 100,
    duration: 1200,
    volume: 0.8,
    muted: false,
    playbackRate: 1,
    buffered: {
      length: 2,
      start: (i) => (i === 0 ? 90 : 101.2),
      end: (i) => (i === 0 ? 100 : 150),
    },
    pause() {},
    play() { return Promise.resolve(); },
    removeAttribute() {},
    load() {},
    addEventListener(ev, fn) { vidListeners[ev] = fn; },
    removeEventListener(ev, fn) { if (vidListeners[ev] === fn) delete vidListeners[ev]; },
  };

  const sandbox = {
    Math, Number, String, Boolean, Array, Object, JSON, Date: FakeDate, RegExp, Error, Promise,
    parseInt, parseFloat, isNaN, isFinite, encodeURIComponent, URLSearchParams,
    setInterval(fn) { watchCallback = fn; return 42; },
    clearInterval() { watchCallback = null; },
    window: null,
    Hls: FakeHls,
    addEventListener() {},
    document: {
      activeElement: null,
      fullscreenElement: null,
      documentElement: { classList: { contains: () => false, toggle() {} } },
      getElementById: (id) => (id === 'vidVideo' ? fakeVid : null),
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener() {},
    },
    chrome: { webview: { addEventListener() {}, postMessage() {} } },
  };
  sandbox.window = sandbox;

  vm.runInNewContext(read('ui/js/core.js'), sandbox);
  sandbox.PW.$ = (id) => (id === 'vidVideo' ? fakeVid : null);
  sandbox.PW.esc = (s) => String(s || '');
  sandbox.PW.toast = () => {};
  sandbox.PW.log = () => {};
  sandbox.PW.renderVideo = () => { renderCalls++; };

  vm.runInNewContext(read('ui/js/views-video-overlay.js'), sandbox);
  vm.runInNewContext(read('ui/js/views-video-player.js'), sandbox);

  const PW = sandbox.PW;
  PW.S.core = { ready: true, baseUrl: 'http://127.0.0.1:4680', token: 'tok' };
  PW.ui.video.detail = { sourceId: 's1', detailId: 'd1', name: '测试', lines: ['默认'], episodes: [[{ name: '1', url: 'u' }]] };
  PW.ui.video.proxyUrl = 'http://127.0.0.1:4680/v1/video/hls?sid=s1';
  PW.ui.video.isHls = true;

  PW.videoMountPlayer();
  assert.ok(capturedCfg && capturedCfg.backBufferLength === 60);
  assert.ok(capturedCfg.maxBufferHole >= 1);
  assert.equal(typeof watchCallback, 'function');

  // 1. buffer hole jump when stall watchdog fires
  nowMs += 5000;
  watchCallback();
  assert.ok(fakeVid.currentTime > 101.2 && fakeVid.currentTime < 101.5, 'should jump past buffer hole');

  // 2. prolonged stall with no buffered range ahead triggers startLoad then recoverMediaError
  fakeVid.buffered = { length: 0, start: () => 0, end: () => 0 };
  nowMs += 5000;
  watchCallback(); // prolonged stall #1 -> startLoad
  assert.ok(startLoadCalls.length >= 1, 'watchdog should trigger startLoad on first recovery');
  nowMs += 5000;
  watchCallback(); // prolonged stall #2 -> recoverMediaError
  assert.ok(recoverMediaCalls >= 1, 'watchdog should trigger recoverMediaError on second recovery');

  // 3. transient fragLoadTimeOut recovers via startLoad without setting playerError
  const prevStartLoads = startLoadCalls.length;
  handlers.hlsError('hlsError', { fatal: true, type: 'networkError', details: 'fragLoadTimeOut' });
  assert.equal(startLoadCalls.length, prevStartLoads + 1);
  assert.equal(PW.ui.video.playerError, '');

  // 4. manifestParsingError still surfaces readable Chinese error immediately
  handlers.hlsError('hlsError', { fatal: true, type: 'networkError', details: 'manifestParsingError' });
  assert.match(PW.ui.video.playerError, /清单解析失败/);
  assert.ok(renderCalls >= 1);

  PW.videoDetachStallWatchdog();
  assert.equal(watchCallback, null);
});

test('Loom rebrand invariants: Loom.exe, E:\\loom, loom.ini/log, RunValue=Loom, and DPAPI entropy preserved', () => {
  const buildCmd = read('build.cmd');
  assert.ok(buildCmd.includes('PENGUIN_DEPLOY=E:\\loom'), 'build.cmd default deploy must target E:\\loom');
  assert.ok(buildCmd.includes('/out:"%ROOT%bin\\Loom.exe"'), 'build.cmd must compile Loom.exe');
  assert.ok(buildCmd.includes('DEPLOYED -^> %DEPLOY%\\Loom.exe'));

  const packPath = path.resolve(ROOT, '..', 'pack.py');
  if (fs.existsSync(packPath)) {
    const packPy = fs.readFileSync(packPath, 'utf8');
    assert.ok(packPy.includes("SRC = 'E:/loom'"));
    assert.ok(packPy.includes("'Loom.exe'"));
    assert.ok(packPy.includes('Loom-%s.zip'));
  }

  const progCs = read('src/Program.cs');
  assert.ok(progCs.includes('"loom.ini"') && progCs.includes('"penguin-wall.ini"'));
  assert.ok(progCs.includes('migrated penguin-wall.ini -> loom.ini'));

  const logCs = read('src/Log.cs');
  assert.ok(logCs.includes('"loom.log"'));

  const settingsCs = read('src/Settings.cs');
  assert.ok(settingsCs.includes('RunValue = "Loom";'));
  assert.ok(settingsCs.includes('LegacyRunValue = "PenguinWall";'));

  const secretVault = read('src/SecretVault.cs');
  const musicVault = read('src/MusicAccountVault.cs');
  assert.ok(secretVault.includes('penguin-wall'), 'DPAPI vault entropy must stay untouched');
  assert.ok(musicVault.includes('penguin-wall'), 'MusicAccountVault DPAPI entropy must stay untouched');
});
