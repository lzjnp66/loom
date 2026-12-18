/* BUG-023 / BUG-024 / BUG-025 离线回归单测
 * Run with: node --test --test-timeout=15000 core/test/bugs-023-025.test.mjs
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function extractCsInnerScript(src, startMarker) {
  const idx = src.indexOf(startMarker);
  assert.ok(idx >= 0, 'marker not found: ' + startMarker);
  const sub = src.slice(idx);
  const lines = sub.split(/\r?\n/);
  const parts = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (i > 0 && /^\s*\}\s*$/.test(line)) break;
    const mAppend = /sb\.Append\("([\s\S]*)"\);/.exec(line);
    if (mAppend) {
      parts.push(JSON.parse('"' + mAppend[1] + '"'));
      continue;
    }
    const mRet = /return\s+"([\s\S]*)"/.exec(line);
    if (mRet) {
      parts.push(JSON.parse('"' + mRet[1] + '"'));
      continue;
    }
    const mPlus = /^\s*\+\s*"([\s\S]*)"(?:\s*;)?\s*$/.exec(line);
    if (mPlus) {
      parts.push(JSON.parse('"' + mPlus[1] + '"'));
    }
  }
  return parts.join('');
}

function makeUiSandbox() {
  const elements = new Map();
  const makeEl = (id = '') => {
    const subEls = new Map();
    const el = {
      id,
      innerHTML: '',
      textContent: '',
      value: '',
      placeholder: '',
      title: '',
      className: '',
      hidden: false,
      disabled: false,
      checked: false,
      scrollTop: 0,
      scrollHeight: 1000,
      clientHeight: 500,
      clientWidth: 800,
      scrollWidth: 800,
      paused: false,
      muted: false,
      volume: 0.8,
      playbackRate: 1,
      currentTime: 0,
      duration: 0,
      attrs: {},
      dataset: {},
      style: { setProperty() {}, removeProperty() {}, display: '' },
      classList: {
        _set: new Set(),
        add(...c) { c.forEach((x) => this._set.add(x)); },
        remove(...c) { c.forEach((x) => this._set.delete(x)); },
        toggle(c, f) { if (f === undefined) { if (this._set.has(c)) this._set.delete(c); else this._set.add(c); } else if (f) this._set.add(c); else this._set.delete(c); },
        contains(c) { return this._set.has(c); },
      },
      setAttribute(k, v) { this.attrs[k] = String(v); },
      getAttribute(k) { return this.attrs[k] || null; },
      removeAttribute() {},
      addEventListener() {},
      closest: () => null,
      querySelector(sel) {
        if (!subEls.has(sel)) subEls.set(sel, makeEl(id + '>' + sel));
        return subEls.get(sel);
      },
      querySelectorAll: () => [],
      appendChild() {},
      remove() {},
      focus() {},
      setSelectionRange() {},
      scrollIntoView() {},
      pause() { this.paused = true; },
      play() { this.paused = false; return Promise.resolve(); },
      load() {},
      getBoundingClientRect() { return { width: 400, height: 225, top: 700, bottom: 772, left: 0, right: 400 }; },
    };
    return el;
  };
  const getEl = (id) => {
    if (!elements.has(id)) elements.set(id, makeEl(id));
    return elements.get(id);
  };
  const sent = [];
  let hostListener = null;
  const sandbox = {
    Math, Number, String, Boolean, Array, Object, JSON, Date, RegExp, Error, Promise,
    parseInt, parseFloat, isNaN, isFinite, encodeURIComponent, decodeURIComponent, URLSearchParams,
    CSS: { escape: (s) => String(s), supports: () => false },
    performance: { now: () => 1000 },
    setTimeout, clearTimeout,
    setInterval: () => 1, clearInterval: () => {},
    requestAnimationFrame: () => 0, cancelAnimationFrame: () => {},
    location: { search: '' },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    Image: function () { return {}; },
    innerHeight: 860,
    localStorage: { getItem: () => '', setItem() {} },
    window: null,
    addEventListener() {},
    document: {
      hidden: false,
      activeElement: null,
      title: '',
      documentElement: makeEl('html'),
      body: makeEl('body'),
      getElementById: getEl,
      querySelector: () => makeEl('qs'),
      querySelectorAll: () => [],
      createElement: (tag) => makeEl(tag),
      addEventListener() {},
    },
    chrome: {
      webview: {
        postMessage: (raw) => sent.push(JSON.parse(raw)),
        addEventListener: (_ev, fn) => { hostListener = fn; },
      },
    },
    fetch: async () => ({ status: 200, text: async () => '{}' }),
  };
  sandbox.window = sandbox;
  const scripts = [
    'ui/vendor/hls.min.js',
    'ui/js/core.js',
    'ui/js/views-library.js',
    'ui/js/views-desktop-ai.js',
    'ui/js/views-settings.js',
    'ui/js/views-music-account.js',
    'ui/js/views-music.js',
    'ui/js/views-player.js',
    'ui/js/views-lyrics.js',
    'ui/js/views-video-overlay.js',
    'ui/js/views-video-player.js',
    'ui/js/views-video-studio.js',
    'ui/js/views-video.js',
    'ui/js/views-reader-media.js',
    'ui/js/views-reader-page.js',
    'ui/js/views-reader-studio.js',
    'ui/js/views-reader.js',
    'ui/app.js',
  ];
  const ctx = vm.createContext(sandbox);
  for (const rel of scripts) vm.runInContext(read(rel), ctx, { filename: rel });
  sandbox.PW.toast = () => {};
  hostListener({ data: Object.assign({ type: 'state' }, sandbox.PW.mockState()) });
  sandbox.PW.S.core = { ready: true, baseUrl: 'http://127.0.0.1:19999', token: 'tok' };
  return { sandbox, PW: sandbox.PW, elements, sent, getEl };
}

test('BUG-023: single shared WebView2 Environment, auxiliary TrySuspendAsync, and Node sidecar lazy-start', () => {
  const srcFiles = fs.readdirSync(path.join(ROOT, 'src')).filter((f) => f.endsWith('.cs'));
  const createSites = [];
  for (const f of srcFiles) {
    const content = read('src/' + f);
    const matches = content.match(/CoreWebView2Environment\.CreateAsync/g);
    if (matches && matches.length) createSites.push({ file: f, count: matches.length });
  }
  assert.deepEqual(createSites, [{ file: 'Sources.cs', count: 1 }], 'entire src/ must only create ONE CoreWebView2Environment in Sources.cs');

  const sourcesCs = read('src/Sources.cs');
  const envMatch = /internal static Task<CoreWebView2Environment> Environment\(\)[\s\S]*?\n        \}/.exec(sourcesCs);
  assert.ok(envMatch && !envMatch[0].includes('--mute-audio'), 'shared WebView2 environment must not globally inject --mute-audio');
  assert.ok(sourcesCs.includes('SetCompositionVisible(WebView2CompositionControl'), 'Sources.cs must expose SetCompositionVisible helper');

  const mainCs = read('src/MainWindow.cs');
  assert.ok(mainCs.includes('await WebWallpaper.Environment()') && !mainCs.includes('webview2-ui'), 'MainWindow.cs must reuse shared WebWallpaper.Environment()');

  const castCs = read('src/VideoCastWallpaper.cs');
  assert.ok(castCs.includes('return WebWallpaper.Environment();') && !castCs.includes('webview2-video'), 'VideoCastWallpaper.cs must reuse shared WebWallpaper.Environment()');
  assert.ok(castCs.includes('TrySuspendAsync()') && castCs.includes('CoreWebView2MemoryUsageTargetLevel.Low'));

  for (const rel of ['src/ReaderWebViewBridge.cs', 'src/LayerPreview.cs', 'src/LyricOverlay.cs', 'src/ReaderFloat.cs']) {
    const txt = read(rel);
    assert.ok(txt.includes('IsMuted = true'), `${rel} must explicitly mute its auxiliary WebView2 instance`);
  }

  const lyricOverlayCs = read('src/LyricOverlay.cs');
  assert.ok(lyricOverlayCs.includes('TrySuspendAsync()') && lyricOverlayCs.includes('MemoryUsageTargetLevel.Low') && lyricOverlayCs.includes('SetCompositionVisible'));

  const readerFloatCs = read('src/ReaderFloat.cs');
  assert.ok(readerFloatCs.includes('TrySuspendAsync()') && readerFloatCs.includes('MemoryUsageTargetLevel.Low') && readerFloatCs.includes('!_hostVisible && _isSuspended'));

  const mainVideoCs = read('src/MainWindow.Video.cs');
  assert.ok(mainVideoCs.includes('SyncPanelActivity();'), 'MainWindow.Video.cs must call SyncPanelActivity() when detached playback closes');

  const coreCs = read('src/Core.cs');
  for (const sym of ['LazyStandby', 'MarkStandby', 'EnsureStarted(', 'WaitForReady(', 'BeforeStart', '_thread.IsAlive']) {
    assert.ok(coreCs.includes(sym), 'Core.cs missing lazy-start symbol: ' + sym);
  }

  const engineCs = read('src/Engine.cs');
  for (const sym of ['core_lazy', 'CoreLazy', 'SetCoreLazy', 'EnsureCoreStarted', 'Core.MarkStandby()', 'if (Core.LazyStandby) return;']) {
    assert.ok(engineCs.includes(sym), 'Engine.cs missing lazy-start symbol: ' + sym);
  }
});

test('BUG-024: rhythm one-click enableAndEnter + Loom built-in music guidance', () => {
  const engineCs = read('src/Engine.cs');
  assert.ok(engineCs.includes('if (Rhythm != null && hasRhythmCap)'), 'Engine.cs must attach lightweight RhythmBridge to rhythm-capable wallpapers even before play');
  assert.ok(engineCs.includes('Rhythm.NotifyWallpaperChanged()'));

  const sourcesCs = read('src/Sources.cs');
  assert.ok(sourcesCs.includes('requestEnter:') && sourcesCs.includes('requestOpenMusic:'));
  assert.ok(sourcesCs.includes('\\"rhythm-enter\\"') && sourcesCs.includes('\\"rhythm-open-music\\"'));

  const rhythmCs = read('src/RhythmEngine.cs');
  assert.ok(rhythmCs.includes('EnableAndEnterPlayMode(') && rhythmCs.includes('rhythm-enter') && rhythmCs.includes('rhythm-open-music'));
  assert.ok(rhythmCs.includes('需使用 Loom 内置音乐播放'));

  const islandCs = read('src/DynamicIslandWindow.cs');
  assert.ok(islandCs.includes('一键开启游玩') && islandCs.includes('需使用 Loom 内置音乐播放'));

  const { PW, getEl, sent } = makeUiSandbox();
  PW.S.items = [
    { id: 'wp-rhythm', title: '音游 · 霓虹轨道 4K', kind: 'web', kindLabel: '网页', ext: 'HTML', origin: '内置', folder: 'wp', capabilities: ['rhythm'] },
  ];
  PW.S.current = 'wp-rhythm';
  PW.S.settings = Object.assign({}, PW.S.settings, {
    rhythm: { enabled: false, active: false, capable: true },
    desktopWidgets: { enabled: true, widgets: [{ id: 'rhythm-engine', name: '音游引擎', kind: 'engine', capabilities: ['rhythm'], enabled: false }] },
  });
  PW.S.music = { playing: false, track: null };
  PW.ui.selectedId = 'wp-rhythm';
  PW.renderSide();
  const factsHtml = getEl('pvFacts').innerHTML;
  assert.ok(factsHtml.includes('data-rhythm-action="enableAndEnter"'), 'views-library.js must offer enableAndEnter button');
  assert.ok(factsHtml.includes('需使用 Loom 内置音乐播放'), 'views-library.js must clearly warn that Loom built-in music player is required');

  PW.S.current = 'other-wp';
  PW.renderSide();
  assert.ok(getEl('pvFacts').innerHTML.includes('data-rhythm-action="applyAndEnter"'), 'views-library.js must offer applyAndEnter for non-current rhythm wallpaper');

  PW.ui.view = 'desktop';
  PW.ui.desktopSubTab = 'widgets';
  PW.renderDesktop();
  const deskDisabledHtml = getEl('content').innerHTML;
  assert.ok(deskDisabledHtml.includes('data-rhythm-action="enableAndEnter"'));
  PW.S.settings.desktopWidgets.widgets[0].enabled = true;
  PW.renderDesktop();
  const deskEnabledHtml = getEl('content').innerHTML;
  assert.ok(deskEnabledHtml.includes('data-rhythm-action="enableAndEnter"') && deskEnabledHtml.includes('需使用 Loom 内置音乐播放'));

  sent.length = 0;
  PW.handleShelfClick({ dataset: { rhythmAction: 'enableAndEnter' } });
  assert.deepEqual(sent.pop(), { cmd: 'rhythm', action: 'enableAndEnter' });
  PW.handleShelfClick({ dataset: { rhythmAction: 'applyAndEnter', rhythmId: 'wp-rhythm' } });
  assert.deepEqual(sent.pop(), { cmd: 'rhythm', action: 'applyAndEnter', id: 'wp-rhythm' });

  for (const rel of ['wallpapers/音游-霓虹轨道/index.html', 'wallpapers/音游-歌词律动/index.html']) {
    const html = read(rel);
    assert.ok(html.includes('requestEnter()') && html.includes('一键开启并进入游玩'), `${rel} missing one-click start button`);
    assert.ok(html.includes('requestOpenMusic()') && html.includes('需使用 Loom 内置音乐播放'), `${rel} missing built-in music hint`);
    const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(html);
    assert.ok(scriptMatch, `${rel} missing inline script`);
    assert.doesNotThrow(() => new Function(scriptMatch[1]), `${rel} inline JS must parse cleanly`);
  }
});

test('BUG-025 (part 1): detached video episode switch resets island & surface progress to zero immediately', async () => {
  const { sandbox, PW, sent } = makeUiSandbox();
  PW.ui.view = 'video';
  PW.ui.video.subTab = 'detail';
  PW.ui.video.detachedMode = 'cast';
  PW.ui.video.epIndex = 0;
  PW.ui.video.lineIndex = 0;
  PW.ui.video.currentTime = 1234;
  PW.ui.video.duration = 2400;
  PW.ui.video.detail = {
    sourceId: 's1',
    detailId: 'd1',
    name: '追剧测试',
    lines: ['线路1'],
    episodes: [[
      { name: '第1集', url: 'https://example.com/1' },
      { name: '第2集', url: 'https://example.com/2' },
    ]],
  };

  const historyPosts = [];
  sandbox.fetch = async (url, opts) => {
    const u = new URL(String(url));
    if (u.pathname === '/v1/video/history' && opts && opts.body) {
      historyPosts.push(JSON.parse(opts.body));
      return { status: 200, text: async () => JSON.stringify({ ok: true }) };
    }
    if (u.pathname === '/v1/video/play') {
      return {
        status: 200,
        text: async () => JSON.stringify({
          ok: true,
          mode: 'proxy',
          sessionId: 'sess-ep2',
          proxyPath: '/v1/video/stream?sid=sess-ep2',
          isHls: true,
        }),
      };
    }
    return { status: 200, text: async () => JSON.stringify({ ok: true }) };
  };

  sent.length = 0;
  PW.handleVideoLinkMessage({ type: 'videoRemote', action: 'nextEpisode' });
  await new Promise((r) => setTimeout(r, 25));

  assert.ok(historyPosts.length >= 1 && historyPosts[0].epIndex === 0 && historyPosts[0].positionSec === 1234,
    'must flush previous episode progress BEFORE changing epIndex');

  const switchingMsg = sent.find((m) => m && m.cmd === 'video' && m.action === 'switchingEpisode');
  assert.ok(switchingMsg, 'must immediately notify host with switchingEpisode');
  assert.equal(switchingMsg.episodeIndex, 1);
  assert.equal(switchingMsg.currentTime, 0);

  const updateMsg = sent.find((m) => m && m.cmd === 'video' && m.action === 'updateCastEpisode');
  assert.ok(updateMsg && updateMsg.spec, 'must push updateCastEpisode when next episode proxy session is ready');
  assert.equal(updateMsg.spec.episodeIndex, 1);
  assert.equal(updateMsg.spec.currentTime, 0, 'new episode spec.currentTime must be 0');
  assert.equal(updateMsg.spec.duration, 0, 'new episode spec.duration must start at 0');

  const surfCs = read('src/VideoSurfacePage.cs');
  const scriptStart = surfCs.indexOf('sb.Append("<script>\\n");');
  const scriptEnd = surfCs.indexOf('})();\\n</script>', scriptStart);
  assert.ok(scriptStart >= 0 && scriptEnd > scriptStart, 'VideoSurfacePage.cs inline script block must exist');
  const surfScriptLines = surfCs.slice(scriptStart, scriptEnd).split(/\r?\n/);
  const surfJsParts = [];
  for (const ln of surfScriptLines) {
    if (ln.includes('var IS_MINI=')) {
      surfJsParts.push('var IS_MINI=false;\n');
      continue;
    }
    const m = /sb\.Append\("([\s\S]*)"\);/.exec(ln);
    if (m) surfJsParts.push(JSON.parse('"' + m[1] + '"'));
  }
  const surfJs = surfJsParts.join('').replace(/^<script>\n/, '') + '\n})();\n';
  assert.doesNotThrow(() => new Function(surfJs), 'VideoSurfacePage JS must parse cleanly');
  assert.ok(surfCs.includes("act==='prepareSwitch'") && surfCs.includes('resetMedia();'), 'VideoSurfacePage must handle prepareSwitch & resetMedia');

  const mainVideoCs = read('src/MainWindow.Video.cs');
  assert.ok(mainVideoCs.includes('BeginDetachedEpisodeSwitch') && mainVideoCs.includes('_videoEpisodeSwitching'));

  const islandCs = read('src/DynamicIslandWindow.cs');
  assert.ok(islandCs.includes('_lastVideoEpKey') && islandCs.includes('_videoSeekCommitHoldUntilUtc = DateTime.MinValue;'));
});

test('BUG-025 (part 2): VideoSniffer auto-play probe kicks default-paused & Shadow DOM players once, stays idle on CAPTCHA', () => {
  const snifferCs = read('src/VideoSniffer.cs');
  const match = /internal static string BuildAutoPlayProbeScript\(bool interactive\)[\s\S]*?\n        \}/.exec(snifferCs);
  assert.ok(match, 'BuildAutoPlayProbeScript must exist as internal static method');

  const buildJs = (interactive) => {
    const fnSrc = snifferCs.slice(match.index);
    const body = extractCsInnerScript(fnSrc, 'BuildAutoPlayProbeScript').replace('var interactive=" + interFlag + ";', '');
    return body;
  };
  void buildJs;

  function evalSniffProbe({ interactive, title, nowOffsetMs = 0 }) {
    const posted = [];
    const playCalls = [];
    let clickCount = 0;
    let fakeNow = 10000;
    const timers = [];

    const makePlayBtn = () => ({
      tagName: 'BUTTON',
      className: 'dplayer-play-icon',
      __pwClicked: 0,
      getAttribute(k) { return k === 'aria-label' ? '播放' : null; },
      closest: () => null,
      click() { clickCount++; },
    });
    const fakeBtn = makePlayBtn();
    const fakeVid = {
      tagName: 'VIDEO',
      paused: true,
      ended: false,
      readyState: 0,
      preload: 'none',
      muted: false,
      currentSrc: '',
      src: 'https://cdn.example.com/ep2/index.m3u8',
      addEventListener() {},
      querySelectorAll: () => [],
      querySelector: () => null,
      load() { this.loaded = true; },
      play() { playCalls.push(fakeNow); return Promise.resolve(); },
      getBoundingClientRect: () => ({ width: 640, height: 360 }),
      click() { this.selfClicked = true; },
    };
    const shadowBtn = {
      tagName: 'DIV',
      className: 'custom-play-btn',
      getAttribute: () => '',
      closest: () => null,
      click() { clickCount++; },
    };
    const shadowHost = {
      shadowRoot: {
        querySelectorAll(sel) {
          if (sel === 'video') return [];
          if (sel === '*') return [];
          return [shadowBtn];
        },
      },
    };

    const doc = {
      readyState: 'complete',
      title: title || '第2集 正在暂停',
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll(sel) {
        if (sel === 'iframe') return [];
        if (sel === 'video') return [fakeVid];
        if (sel === '*') return [shadowHost];
        if (sel.includes('dplayer-play-icon')) return [fakeBtn];
        return [];
      },
      addEventListener() {},
    };

    class FakeDate extends Date {
      constructor(...a) { super(...(a.length ? a : [fakeNow])); }
      static now() { return fakeNow; }
    }

    const sandbox = {
      Date: FakeDate,
      String, Number, Object, Array, JSON, RegExp, Promise, unescape, atob,
      location: { href: 'https://v.example.com/ep/2.html' },
      document: doc,
      window: null,
      top: null,
      setTimeout(fn) { timers.push(fn); return 1; },
      setInterval(fn) { timers.push(fn); return 1; },
      addEventListener() {},
      chrome: { webview: { postMessage: (s) => posted.push(JSON.parse(s)) } },
    };
    sandbox.window = sandbox;
    sandbox.top = sandbox;

    // Extract raw JS template by substituting interFlag
    const snippetStart = snifferCs.indexOf('string interFlag = interactive ? "true" : "false";');
    assert.ok(snippetStart >= 0);
    const snippet = snifferCs.slice(snippetStart, snifferCs.indexOf('private static string BuildTimeoutDomDiagScript', snippetStart));
    const lines = snippet.split(/\r?\n/);
    const jsPieces = [];
    for (const ln of lines) {
      const m = /(?:return\s+|^\s*\+\s*)"([\s\S]*)"(?:\s*;)?\s*$/.exec(ln);
      if (m) {
        const piece = m[1].replace('" + interFlag + "', interactive ? 'true' : 'false');
        jsPieces.push(JSON.parse('"' + piece + '"'));
      }
    }
    const jsCode = jsPieces.join('');
    vm.runInNewContext(jsCode, sandbox);
    if (nowOffsetMs > 0) fakeNow += nowOffsetMs;
    // Run poke timer ticks multiple times to verify single-click dedupe
    if (timers[0]) timers[0]();
    if (timers[1]) timers[1]();
    if (timers[1]) timers[1]();
    return { posted, playCalls, clickCount, fakeVid };
  }

  // 1. Default-paused episode page (interactive=false): wakes video, clicks button ONCE, captures stream URL
  const resBg = evalSniffProbe({ interactive: false });
  assert.ok(resBg.playCalls.length >= 1, 'must call vid.play() on default-paused video');
  assert.equal(resBg.fakeVid.preload, 'auto');
  assert.equal(resBg.fakeVid.muted, true);
  assert.equal(resBg.fakeVid.loaded, true);
  assert.equal(resBg.clickCount, 2, 'must click both normal and Shadow DOM play buttons ONCE (not toggle-pausing on repeat interval)');
  assert.ok(resBg.posted.some((p) => p.__pwSniffUrl === 'https://cdn.example.com/ep2/index.m3u8'));

  // 2. Interactive mode after 700ms grace period on non-CAPTCHA page: also wakes paused player!
  const resInter = evalSniffProbe({ interactive: true, nowOffsetMs: 800 });
  assert.ok(resInter.playCalls.length >= 1, 'interactive mode after 700ms on non-verify page must also kick paused video');
  assert.equal(resInter.clickCount, 2);

  // 3. Human verify CAPTCHA page: ZERO play(), ZERO clicks!
  const resCap = evalSniffProbe({ interactive: false, title: '人机验证 - 请完成安全检查' });
  assert.equal(resCap.playCalls.length, 0, 'must NOT call play() on CAPTCHA page');
  assert.equal(resCap.clickCount, 0, 'must NOT click buttons on CAPTCHA page');
  assert.ok(resCap.posted.some((p) => p.__pwSniffChallenge));
});

test('All modified C# and JS files obey C# 5 syntax & line limits', () => {
  const lineLimits = [
    ['src/MainWindow.cs', 1400],
    ['src/MainWindow.Video.cs', 1700],
    ['ui/js/views-video-player.js', 850],
    ['ui/js/views-library.js', 850],
    ['ui/js/views-desktop-ai.js', 850],
    ['ui/app.js', 850],
  ];
  for (const [rel, maxLines] of lineLimits) {
    const lines = read(rel).split(/\r?\n/).length;
    assert.ok(lines <= maxLines, `${rel} exceeded ${maxLines} lines (got ${lines})`);
  }

  const csModified = [
    'src/Sources.cs',
    'src/MainWindow.cs',
    'src/VideoCastWallpaper.cs',
    'src/LyricOverlay.cs',
    'src/ReaderFloat.cs',
    'src/ReaderWebViewBridge.cs',
    'src/LayerPreview.cs',
    'src/Core.cs',
    'src/Engine.cs',
    'src/Audio.cs',
    'src/RhythmEngine.cs',
    'src/MainWindow.Rhythm.cs',
    'src/MainWindow.Commands.cs',
    'src/MainWindow.Lx.cs',
    'src/MainWindow.State.cs',
    'src/MainWindow.Reader.cs',
    'src/MainWindow.Video.cs',
    'src/VideoSurfacePage.cs',
    'src/VideoSniffer.cs',
    'src/DynamicIslandWindow.cs',
  ];
  for (const rel of csModified) {
    const stripped = read(rel)
      .replace(/\/\/.*$/gm, '')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/"(?:\\.|[^"\\])*"/g, '""');
    assert.ok(
      !/\$"[^"\r\n]*\{|\?\.[A-Za-z_]|\?\?=|\bnameof\s*\(|\bout\s+var\b|\busing\s+var\b/.test(stripped),
      `${rel} must strictly obey C# 5 syntax`
    );
  }
});
