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

test('BUG-020: views-video-player handles fullscreen safely and video.css styles fullscreen stage', () => {
  const docListeners = {};
  const fsBtn = { textContent: '全屏' };
  let reqFsCalls = 0;
  let exitFsCalls = 0;
  const fakeCard = {
    requestFullscreen: () => {
      reqFsCalls++;
      sandbox.document.fullscreenElement = fakeCard;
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
      exitFullscreen: () => {
        exitFsCalls++;
        sandbox.document.fullscreenElement = null;
        return Promise.resolve();
      },
      documentElement: { classList: { toggle() {} } },
      getElementById: (id) => (id === 'vidPlayerCard' ? fakeCard : null),
      querySelector: (sel) => (sel === '[data-video-player="fullscreen"]' ? fsBtn : null),
      querySelectorAll: () => [],
      addEventListener(type, fn) {
        if (!docListeners[type]) docListeners[type] = [];
        docListeners[type].push(fn);
      },
    },
    chrome: { webview: { addEventListener() {}, postMessage() {} } },
  };
  sandbox.window = sandbox;

  vm.runInNewContext(read('ui/js/core.js'), sandbox);
  const PW = sandbox.PW;
  PW.toast = () => {};
  vm.runInNewContext(read('ui/js/views-video-player.js'), sandbox);

  PW.ui.view = 'video';
  PW.ui.video.subTab = 'detail';
  PW.ui.video.detail = { sourceId: 's1', detailId: 'd1', name: '测试影片', lines: ['默认'], episodes: [[{ name: '第1集', url: 'u1' }]] };

  const stageHtml = PW.videoPlayerStageHtml();
  assert.ok(stageHtml.includes('data-video-player="fullscreen">全屏</button>'));

  assert.equal(PW.handleVideoPlayerClick({ dataset: { videoPlayer: 'fullscreen' } }), true);
  assert.equal(reqFsCalls, 1);
  assert.ok(Array.isArray(docListeners.fullscreenchange) && docListeners.fullscreenchange.length > 0);
  docListeners.fullscreenchange.forEach((fn) => fn());
  assert.equal(fsBtn.textContent, '退出全屏');

  assert.equal(PW.handleVideoKeydown({ key: 'Escape', preventDefault() {} }), true);
  assert.equal(exitFsCalls, 1);
  docListeners.fullscreenchange.forEach((fn) => fn());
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
  assert.ok(videoCss.includes('.vid-player-card:fullscreen'));
  assert.ok(videoCss.includes('.vid-player-card::backdrop'));
  assert.ok(/\.vid-player-card:fullscreen\s+\.vid-stage\s*\{[^}]*max-height:\s*none/s.test(videoCss));
});
