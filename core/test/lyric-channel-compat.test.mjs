/* AI 歌词渲染器消息通道兼容与沙盒修复验证。
 * Run with: node --test --test-timeout=15000 core/test/lyric-channel-compat.test.mjs
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { COMPACT_SKELETON } from '../llm.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function extractSandboxScript() {
  const html = read('docs/samples/lyric-sandbox.html');
  const m = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(m, 'lyric-sandbox.html should contain inline <script>');
  return m[1];
}

function runSandboxHarness({ scriptDelayMs = 0, runRenderer }) {
  const code = extractSandboxScript();
  let nowMs = 1000;
  let nextTimerId = 1;
  const timers = new Map();
  const winListeners = new Map();
  let pendingScript = null;

  const addWinListener = (type, fn) => {
    if (!winListeners.has(type)) winListeners.set(type, []);
    winListeners.get(type).push(fn);
  };
  const dispatchWinEvent = (ev) => {
    const list = winListeners.get(ev.type) || [];
    for (const fn of list.slice()) fn(ev);
    return true;
  };

  class FakeMessageEvent {
    constructor(type, init) {
      this.type = type;
      this.data = init ? init.data : undefined;
    }
  }

  const fakeCtx = {
    setTransform() {},
    fillRect() {},
    createRadialGradient() { return { addColorStop() {} }; },
  };
  const hudEl = { style: {}, dataset: {}, innerHTML: '' };
  const bgEl = { width: 0, height: 0, getContext: () => fakeCtx };

  const sandboxWin = {
    location: { search: '?layer=../../lyric/test.js' },
    innerWidth: 480,
    innerHeight: 270,
    devicePixelRatio: 1,
    performance: { now: () => nowMs },
    URLSearchParams,
    MessageEvent: FakeMessageEvent,
    addEventListener: addWinListener,
    dispatchEvent: dispatchWinEvent,
    requestAnimationFrame: () => 1,
    setTimeout(fn, delay) {
      const id = nextTimerId++;
      timers.set(id, { at: nowMs + (Number(delay) || 0), interval: null, fn });
      return id;
    },
    setInterval(fn, delay) {
      const id = nextTimerId++;
      const step = Math.max(1, Number(delay) || 33);
      timers.set(id, { at: nowMs + step, interval: step, fn });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
    clearInterval(id) { timers.delete(id); },
    document: {
      getElementById(id) {
        if (id === 'hud') return hudEl;
        if (id === 'bg') return bgEl;
        return null;
      },
      createElement(tag) {
        return { tagName: tag.toUpperCase(), src: '', onload: null, onerror: null };
      },
      body: {
        appendChild(el) {
          if (el && el.tagName === 'SCRIPT') pendingScript = el;
        },
      },
    },
  };
  sandboxWin.window = sandboxWin;
  sandboxWin.self = sandboxWin;

  const ctx = vm.createContext(sandboxWin);
  vm.runInContext(code, ctx);

  // 触发 window load 与延迟后的 script.onload
  dispatchWinEvent({ type: 'load' });
  assert.ok(pendingScript, 'sandbox should append <script> on load');

  let rendererLoaded = false;
  const loadAt = nowMs + scriptDelayMs;

  function stepTo(targetMs) {
    while (nowMs <= targetMs) {
      if (!rendererLoaded && nowMs >= loadAt) {
        rendererLoaded = true;
        runRenderer(sandboxWin);
        if (typeof pendingScript.onload === 'function') pendingScript.onload();
      }
      let nextId = null;
      let nextAt = Infinity;
      for (const [id, item] of timers.entries()) {
        if (item.at <= targetMs && item.at < nextAt) {
          nextAt = item.at;
          nextId = id;
        }
      }
      if (nextId === null) {
        if (!rendererLoaded && loadAt <= targetMs) {
          nowMs = loadAt;
          continue;
        }
        nowMs = targetMs;
        break;
      }
      if (!rendererLoaded && loadAt <= nextAt) {
        nowMs = loadAt;
        continue;
      }
      nowMs = nextAt;
      const item = timers.get(nextId);
      if (!item) continue;
      if (item.interval !== null) {
        item.at = nowMs + item.interval;
      } else {
        timers.delete(nextId);
      }
      item.fn();
    }
  }

  stepTo(1000 + 2200);
  return { sandboxWin, hudEl };
}

test('prompt and COMPACT_SKELETON require chrome.webview listener and JSON.stringify ack without 25 Hz regression', () => {
  const prompt = read('assets/prompts/lyric-animation.md');
  assert.match(prompt, /window\.chrome\.webview\.addEventListener\('message'/);
  assert.match(prompt, /JSON\.stringify\(/);
  for (const marker of ['penguinLyric', 'penguin-clock', 'penguin-ack', 'penguin-lyric', 'penguin.lyric/1', '{{clockHz}}', '{{hasAudio}}', '{{audioSummary}}']) {
    assert.ok(prompt.includes(marker), 'prompt keeps marker: ' + marker);
  }
  assert.ok(!prompt.includes('25 Hz'), 'prompt must not reintroduce 25 Hz');

  assert.match(COMPACT_SKELETON, /window\.chrome\.webview\.addEventListener\('message'/);
  assert.match(COMPACT_SKELETON, /window\.addEventListener\('message'/);

  const llmSrc = read('core/llm.mjs');
  assert.ok(llmSrc.includes('内核每 25 Hz'), 'built-in animation-v1 SYSTEM stays intact');
});

test('sandbox supports window-only message listener + object ack (海屿你.js / 我不难过.js pattern)', () => {
  const acksBefore = [];
  const { sandboxWin, hudEl } = runSandboxHarness({
    scriptDelayMs: 20,
    runRenderer(w) {
      let doc = null;
      let pos = 0;
      let playing = false;
      w.penguinLyric = {
        setDoc(d) { doc = d; },
        setClock(m) { pos = Number(m.positionMs) || 0; playing = !!m.playing; },
        position() { return pos; },
        hasDoc() { return !!(doc && doc.lines && doc.lines.length); },
      };
      w.addEventListener('message', (e) => {
        const m = e && e.data;
        if (!m || !m.type) return;
        if (m.type === 'penguin-clock') w.penguinLyric.setClock(m);
        else if (m.type === 'penguin-lyric') w.penguinLyric.setDoc(m.doc);
      });
      w.setInterval(() => {
        const pkt = { type: 'penguin-ack', positionMs: pos, seen: 0, version: 'penguin.lyric/1' };
        acksBefore.push(pkt);
        w.chrome.webview.postMessage(pkt); // 直接传对象，不调 JSON.stringify
      }, 700);
    },
  });

  assert.ok(sandboxWin.penguinLyric.hasDoc(), 'renderer received doc via window message');
  assert.ok(sandboxWin.penguinLyric.position() >= 1500, 'renderer clock reached >= 1500ms');
  assert.ok(acksBefore.length >= 2, 'renderer sent ack objects');
  assert.match(hudEl.innerHTML, /回执：[2-9]\d* 条/, 'sandbox accepted object ack without JSON.stringify');
});

test('sandbox supports chrome.webview-only listener + string ack and handles slow (>150ms) script load', () => {
  const { sandboxWin, hudEl } = runSandboxHarness({
    scriptDelayMs: 200, // 超过原 120ms 一次性发文档竞态窗口
    runRenderer(w) {
      let doc = null;
      let pos = 0;
      w.penguinLyric = {
        setDoc(d) { doc = d; },
        setClock(m) { pos = Number(m.positionMs) || 0; },
        position() { return pos; },
        hasDoc() { return !!(doc && doc.lines && doc.lines.length); },
      };
      w.chrome.webview.addEventListener('message', (e) => {
        const m = e && e.data;
        if (!m || !m.type) return;
        if (m.type === 'penguin-clock') w.penguinLyric.setClock(m);
        else if (m.type === 'penguin-lyric') w.penguinLyric.setDoc(m.doc);
      });
      w.setInterval(() => {
        w.chrome.webview.postMessage(JSON.stringify({
          type: 'penguin-ack', positionMs: pos, seen: 0, version: 'penguin.lyric/1',
        }));
      }, 900);
    },
  });

  assert.ok(sandboxWin.penguinLyric.hasDoc(), 'slow script load (>150ms) still receives doc on script.onload');
  assert.ok(sandboxWin.penguinLyric.position() >= 1500, 'clock advances past ReadyPositionMs');
  assert.match(hudEl.innerHTML, /回执：[1-9]\d* 条/, 'string ack recorded');
  assert.ok(!/25 ?Hz|40 ?ms/.test(read('docs/samples/lyric-sandbox.html')), 'sandbox keeps 30 Hz rate');
});

test('C# sources keep channel bridges, WebMessageAsJson fallback, and LayerPreview stale index healing', () => {
  const sources = read('src/Sources.cs');
  assert.ok(sources.includes('e.WebMessageAsJson'), 'OnPageMessage falls back to WebMessageAsJson for object acks');
  assert.ok(sources.includes("new MessageEvent('message', { data: m })"), 'Bridge forwards clock/lyric to window');
  assert.match(sources, /m\.type === 'penguin-lyric'.*forwardLyric\(m\)/);
  assert.ok(sources.includes('WrapLyricExtraScript(_extraScript)'), 'WebWallpaper wraps _extraScript via WrapLyricExtraScript');
  assert.ok(sources.includes('penguin-lyric-error'), 'WebWallpaper logs penguin-lyric-error from injected scripts');

  const overlay = read('src/LyricOverlay.cs');
  assert.ok(overlay.includes('MessageBridge') && overlay.includes("new MessageEvent('message',{data:d})"),
    'LyricOverlay forwards chrome.webview clock/lyric to window');
  assert.ok(overlay.includes('api.setDoc(d.doc)'), 'LyricOverlay falls back to window.penguinLyric.setDoc');

  const preview = read('src/LayerPreview.cs');
  assert.ok(/defineProperty\(window\.chrome,'webview'/.test(preview) && /writable:true/.test(preview),
    'LayerPreview keeps m20 writable chrome.webview guard');
  assert.ok(preview.includes('IndexCompatVersion = 2')
    && preview.includes('StartsWith("渲染器没就绪", StringComparison.Ordinal)')
    && preview.includes('root["compat"] = IndexCompatVersion'),
    'LayerPreview clears stale not-ready failures once across compat upgrade');

  const prompt = read('assets/prompts/lyric-animation.md');
  assert.ok(prompt.includes('z-index:2147483647') && prompt.includes('DOMContentLoaded'),
    'prompt requires z-index and DOMContentLoaded mount');

  const mainCs = read('src/MainWindow.cs');
  const playbackCs = read('src/MainWindow.Playback.cs');
  assert.ok(
    mainCs.includes('_engine.Music.PlayingChanged += delegate')
      || (mainCs.includes('HookMusicEvents();') && playbackCs.includes('_engine.Music.PlayingChanged += delegate')),
    'MainWindow subscribes to Music.PlayingChanged to push playing=true after MediaOpened');

  assert.ok(playbackCs.includes('StyleMoodHexFallback(entry.Style)'),
    'SyncTaskbarMoodColor falls back to entry.Style mood label when mood JSON is absent');

  const libCs = read('src/LyricLibrary.cs');
  assert.ok(libCs.includes('prevByFile') && libCs.includes('prevByScript') && libCs.includes('prev.Mood != null'),
    'LyricLibrary.Rebuild preserves Mood/MoodAt/Hint/Prompt/AudioReactive across rebuilds');
  const rebuildSlice = libCs.slice(libCs.indexOf('public void Rebuild()'), libCs.indexOf('private static string LegacyTitle'));
  assert.ok(rebuildSlice.indexOf('ApplyHeader(entry, file)') < rebuildSlice.indexOf('GuessSource(name)'),
    'LyricLibrary.Rebuild reads @penguin-layer source header before GuessSource fallback');
});

function extractWrappedScriptHelper() {
  const sources = read('src/Sources.cs');
  const start = sources.indexOf('internal static string WrapLyricExtraScript(string script)');
  assert.ok(start >= 0, 'WrapLyricExtraScript must exist in src/Sources.cs');
  const end = sources.indexOf('private const string Bridge', start);
  const block = sources.slice(start, end);
  const retIdx = block.indexOf('return ');
  assert.ok(retIdx >= 0);
  const expr = block.slice(retIdx + 7);
  const parts = expr.split(/\bscript\s*\+/);
  assert.equal(parts.length, 2, 'WrapLyricExtraScript should splice script once');
  const decodeStrings = (src) => {
    let out = '';
    const re = /"((?:\\.|[^"\\])*)"/g;
    let m;
    while ((m = re.exec(src)) !== null) {
      out += JSON.parse('"' + m[1] + '"');
    }
    return out;
  };
  const prefix = decodeStrings(parts[0]);
  const suffix = decodeStrings(parts[1]);
  return (script) => prefix + script + suffix;
}

function runEarlyInjectionHarness(rawScript) {
  const wrap = extractWrappedScriptHelper();
  const wrapped = wrap(rawScript);

  let readyState = 'loading';
  let docBody = null;
  let docEl = null;
  let nowMs = 1000;
  let nextTimerId = 1;
  const timers = new Map();
  const rafQueue = [];
  const docListeners = new Map();
  const winListeners = new Map();
  const webviewListeners = [];
  const posted = [];
  const canvases = [];
  const drawCalls = [];

  const addTo = (map, type, fn) => {
    if (!map.has(type)) map.set(type, []);
    map.get(type).push(fn);
  };
  const fireFrom = (map, ev) => {
    for (const fn of (map.get(ev.type) || []).slice()) fn(ev);
  };

  function makeCanvas() {
    const styleObj = {
      _css: '',
      position: '',
      zIndex: '',
      set cssText(v) {
        this._css = String(v || '');
        const pos = /position\s*:\s*([^;]+)/i.exec(this._css);
        if (pos) this.position = pos[1].trim();
        const zi = /z-index\s*:\s*([^;]+)/i.exec(this._css);
        if (zi) this.zIndex = zi[1].trim();
      },
      get cssText() { return this._css; },
    };
    const ctx = {
      font: '16px sans-serif',
      fillStyle: '#fff',
      strokeStyle: '#000',
      lineWidth: 1,
      shadowBlur: 0,
      shadowColor: 'transparent',
      globalAlpha: 1,
      setTransform() {},
      clearRect() { drawCalls.push('clear'); },
      fillRect() { drawCalls.push('fillRect'); },
      strokeRect() {},
      beginPath() {},
      moveTo() {},
      lineTo() {},
      arc() {},
      ellipse() {},
      rect() {},
      clip() {},
      save() {},
      restore() {},
      translate() {},
      scale() {},
      rotate() {},
      fill() {},
      stroke() {},
      fillText(t) { drawCalls.push('text:' + t); },
      strokeText() {},
      measureText(t) { return { width: String(t || '').length * 10 }; },
      createRadialGradient() { return { addColorStop() {} }; },
      createLinearGradient() { return { addColorStop() {} }; },
    };
    const cv = {
      tagName: 'CANVAS',
      id: '',
      width: 0,
      height: 0,
      style: styleObj,
      setAttribute() {},
      getContext() { return ctx; },
    };
    canvases.push(cv);
    return cv;
  }

  const fakeWin = {
    innerWidth: 1280,
    innerHeight: 720,
    devicePixelRatio: 1.25,
    performance: { now: () => nowMs },
    MessageEvent: class FakeMessageEvent {
      constructor(type, init) { this.type = type; this.data = init ? init.data : undefined; }
    },
    addEventListener(type, fn) { addTo(winListeners, type, fn); },
    dispatchEvent(ev) { fireFrom(winListeners, ev); return true; },
    requestAnimationFrame(fn) { rafQueue.push(fn); return rafQueue.length; },
    setTimeout(fn, delay) {
      const id = nextTimerId++;
      timers.set(id, { at: nowMs + Math.max(0, Number(delay) || 0), interval: null, fn });
      return id;
    },
    setInterval(fn, delay) {
      const id = nextTimerId++;
      const step = Math.max(1, Number(delay) || 33);
      timers.set(id, { at: nowMs + step, interval: step, fn });
      return id;
    },
    chrome: {
      webview: {
        addEventListener(type, fn) { if (type === 'message') webviewListeners.push(fn); },
        postMessage(msg) { posted.push(typeof msg === 'string' ? JSON.parse(msg) : msg); },
      },
    },
    document: {
      get readyState() { return readyState; },
      get body() { return docBody; },
      get documentElement() { return docEl; },
      addEventListener(type, fn) { addTo(docListeners, type, fn); },
      createElement(tag) {
        assert.equal(tag.toLowerCase(), 'canvas');
        return makeCanvas();
      },
      getElementsByTagName(tag) {
        return tag.toLowerCase() === 'canvas' ? canvases.filter((c) => c.mounted) : [];
      },
    },
  };
  fakeWin.window = fakeWin;
  fakeWin.self = fakeWin;

  const ctx = vm.createContext(fakeWin);
  // 1) Simulate AddScriptToExecuteOnDocumentCreated when document.body and documentElement are null
  vm.runInContext(wrapped, ctx);

  // Flush any setTimeout(..., 0) scheduled before DOMContentLoaded (e.g. 海屿你.js)
  for (const [id, item] of Array.from(timers.entries())) {
    if (item.interval === null && item.at <= nowMs) {
      timers.delete(id);
      item.fn();
    }
  }
  assert.equal(posted.filter((m) => m.type === 'penguin-lyric-error').length, 0,
    'no script errors before DOMContentLoaded');

  // 2) Simulate DOMContentLoaded + NavigationCompleted
  const bodyChildren = [];
  docEl = { appendChild(el) { el.mounted = true; bodyChildren.push(el); } };
  docBody = { appendChild(el) { el.mounted = true; bodyChildren.push(el); } };
  readyState = 'interactive';
  fireFrom(docListeners, { type: 'DOMContentLoaded' });
  readyState = 'complete';
  fireFrom(winListeners, { type: 'load' });

  // Deliver penguin-lyric & penguin-clock via chrome.webview AND window bridge
  const docMsg = {
    type: 'penguin-lyric',
    doc: {
      schema: 'lyra.lyric.v1',
      offsetMs: 0,
      source: { providerId: 'wy', format: 'yrc', wordByWord: true },
      lines: [
        { text: '海屿你', start: 0.5, end: 3.5, words: [{ text: '海', start: 0.5, end: 1.5 }, { text: '屿', start: 1.5, end: 2.5 }, { text: '你', start: 2.5, end: 3.5 }] },
      ],
    },
  };
  const deliverBoth = (msg) => {
    for (const fn of webviewListeners) fn({ data: msg });
    fireFrom(winListeners, new fakeWin.MessageEvent('message', { data: msg }));
  };
  deliverBoth(docMsg);
  deliverBoth({ type: 'penguin-clock', positionMs: 1200, playing: true, durationMs: 60000, clockHz: 30 });

  // Advance timers & rAF ticks
  nowMs += 1100;
  for (const [id, item] of Array.from(timers.entries())) {
    if (item.at <= nowMs) {
      if (item.interval !== null) item.at = nowMs + item.interval;
      else timers.delete(id);
      item.fn();
    }
  }
  while (rafQueue.length > 0 && drawCalls.length < 20) {
    const fn = rafQueue.shift();
    nowMs += 35;
    fn(nowMs);
  }

  return { fakeWin, bodyChildren, posted, drawCalls };
}

test('WrapLyricExtraScript rescues sync-mount (我不难过.js) & setTimeout(mount,0) (海屿你.js) patterns under early injection', () => {
  // Pattern A: synchronous top-level appendChild without z-index (我不难过.js)
  const syncMountScript = `
    (function () {
      var doc = null, pos = 0, playing = false, seen = false;
      var cv = document.createElement('canvas');
      cv.style.cssText = 'position:fixed;inset:0;pointer-events:none';
      var ctx = cv.getContext('2d');
      (document.body || document.documentElement).appendChild(cv);
      function draw() {
        ctx.clearRect(0, 0, 1280, 720);
        if (doc && doc.lines && doc.lines.length) ctx.fillText(doc.lines[0].text, 100, 100);
      }
      window.addEventListener('message', function (e) {
        var m = e.data;
        if (!m || !m.type) return;
        if (m.type === 'penguin-lyric') { doc = m.doc; requestAnimationFrame(draw); }
        else if (m.type === 'penguin-clock') { pos = m.positionMs; playing = !!m.playing; seen = true; requestAnimationFrame(draw); }
      });
      setInterval(function () {
        window.chrome.webview.postMessage(JSON.stringify({ type: 'penguin-ack', version: 'penguin.lyric/1', positionMs: pos, seen: 0 }));
      }, 900);
      window.penguinLyric = {
        setDoc: function (d) { doc = d; },
        setClock: function (m) { pos = m.positionMs; playing = !!m.playing; seen = true; },
        position: function () { return pos; },
        hasDoc: function () { return !!doc; }
      };
    })();
  `;
  const resA = runEarlyInjectionHarness(syncMountScript);
  assert.equal(resA.bodyChildren.length, 1, 'canvas mounted onto document.body');
  assert.equal(resA.bodyChildren[0].style.zIndex, '2147483647', 'fixed canvas auto-promoted to top z-index');
  assert.ok(resA.fakeWin.penguinLyric.hasDoc(), 'sync-mount script received lyric doc');
  assert.equal(resA.fakeWin.penguinLyric.position(), 1200, 'sync-mount script received clock');
  assert.ok(resA.posted.some((m) => m.type === 'penguin-ack'), 'sync-mount script sent penguin-ack');
  assert.ok(resA.drawCalls.some((c) => c === 'text:海屿你'), 'sync-mount script actually drew lyric text');

  // Pattern B: setTimeout(mount, 0) + if (cv) return + window-only listener (海屿你.js)
  const timeoutMountScript = `
    (function () {
      var cv = null, ctx = null, doc = null, pos = 0;
      function mount() {
        if (cv) return;
        cv = document.createElement('canvas');
        cv.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647';
        (document.body || document.documentElement).appendChild(cv);
        ctx = cv.getContext('2d');
        requestAnimationFrame(draw);
      }
      function draw() {
        if (!ctx) return;
        ctx.clearRect(0, 0, 1280, 720);
        if (doc && doc.lines && doc.lines.length) ctx.fillText(doc.lines[0].text, 100, 100);
      }
      window.addEventListener('message', function (e) {
        var d = e.data;
        if (!d || !d.type) return;
        if (d.type === 'penguin-clock') pos = d.positionMs;
        else if (d.type === 'penguin-lyric') doc = d.doc;
      });
      setInterval(function () {
        chrome.webview.postMessage({ type: 'penguin-ack', positionMs: pos, seen: 0, version: 'penguin.lyric/1' });
      }, 700);
      window.penguinLyric = {
        setDoc: function (d) { doc = d; },
        setClock: function (m) { pos = m.positionMs; },
        position: function () { return pos; },
        hasDoc: function () { return !!doc; }
      };
      if (document.body) mount(); else document.addEventListener('DOMContentLoaded', mount);
      setTimeout(mount, 0);
    })();
  `;
  const resB = runEarlyInjectionHarness(timeoutMountScript);
  assert.equal(resB.bodyChildren.length, 1, 'setTimeout(mount,0) pattern mounted canvas cleanly');
  assert.ok(resB.fakeWin.penguinLyric.hasDoc(), 'setTimeout(mount,0) script received lyric doc');
  assert.ok(resB.drawCalls.some((c) => c === 'text:海屿你'), 'setTimeout(mount,0) script rendered frames instead of blank canvas');

  // Pattern C: throwing script reports penguin-lyric-error
  const resErr = runEarlyInjectionHarness('throw new Error("boom-test");');
  assert.ok(resErr.posted.some((m) => m.type === 'penguin-lyric-error' && /boom-test/.test(m.message)),
    'runtime errors inside injected script are reported via penguin-lyric-error');
});

test('UI mood accent falls back to entry.style and refreshes when music tick flips playing to true', () => {
  const coreJs = read('ui/js/core.js');
  const musicJs = read('ui/js/views-music.js');

  const props = new Map();
  const classes = new Set();
  const logs = [];

  const stubWin = {
    PW: {},
    innerHeight: 775,
    performance: { now: () => 1000 },
    matchMedia: () => ({ matches: false }),
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    chrome: {
      webview: {
        postMessage(raw) {
          const msg = JSON.parse(raw);
          if (msg.cmd === 'log') logs.push(msg.text);
        },
      },
    },
    addEventListener() {},
    document: {
      documentElement: {
        classList: {
          toggle(name, force) {
            if (force === undefined) {
              if (classes.has(name)) classes.delete(name); else classes.add(name);
            } else if (force) classes.add(name); else classes.delete(name);
          },
          contains: (name) => classes.has(name),
        },
        style: {
          setProperty(k, v) { props.set(k, v); },
          removeProperty(k) { props.delete(k); },
          getPropertyValue(k) { return props.get(k) || ''; },
        },
      },
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
    },
  };
  stubWin.window = stubWin;
  stubWin.self = stubWin;

  const ctx = vm.createContext(stubWin);
  vm.runInContext(coreJs, ctx);

  let currentEntry = null;
  stubWin.PW.lyricLibrary = () => ({ currentId: currentEntry ? currentEntry.id : '', entries: currentEntry ? [currentEntry] : [] });
  stubWin.PW.lyricEntry = (id) => (currentEntry && currentEntry.id === id ? currentEntry : null);
  stubWin.PW.aiEntryNow = () => null;
  stubWin.PW.itemById = (id) => (id === 'wall-1' ? { id: 'wall-1', thumb: 'thumb://1' } : null);
  stubWin.PW.setTickBase = () => {};
  stubWin.PW.ensureProgressLoop = () => {};
  stubWin.PW.paintPosition = () => {};
  stubWin.PW.interpPos = () => 0;
  stubWin.PW.updateLyrics = () => {};
  // Re-bind PW.itemById inside core closure isn't needed since core.js reads its local itemById; inject cache directly
  stubWin.PW.S.items = [{ id: 'wall-1', thumb: 'thumb://1' }];
  stubWin.PW.S.current = 'wall-1';
  stubWin.PW.ui.wallSampleCache['thumb://1'] = { lum: 0.3, hex: '#8c97ab' };
  stubWin.PW.ui.view = 'music';

  vm.runInContext(musicJs, ctx);

  // 1) Rebuilt entry without mood JSON but with // MOOD: 甜 -> source=mood-style when playing
  currentEntry = { id: 'e1', file: '海屿你.js', style: '甜 · 副歌加强', mood: null };
  stubWin.PW.S.music = { playing: false, positionMs: 0, durationMs: 180000, track: { source: 'wy', id: '1973665667', name: '海屿你' } };
  stubWin.PW.applyMoodAccent();
  assert.match(logs[logs.length - 1], /source=wallpaper hex=#8c97ab/,
    'before MediaOpened (playing=false), music view shows wallpaper accent');

  // Tick arrives with playing=true -> must trigger applyMoodAccent() and switch to song mood-style
  stubWin.PW.applyMusicTick({ positionMs: 250, playing: true, durationMs: 180000 });
  assert.match(logs[logs.length - 1], /source=mood-style hex=#f5a8c0/,
    'playing flip in applyMusicTick switches accent to song style mood (#f5a8c0)');
  const sweetNeon = props.get('--neon-a');

  // 2) Switch to another song with // MOOD: 燃 -> neon color changes distinctly
  currentEntry = { id: 'e2', file: '私奔.js', style: '燃 · 106 BPM · 副歌加强', mood: null };
  stubWin.PW.applyMoodAccent();
  assert.match(logs[logs.length - 1], /source=mood-style hex=#ff7a1a/,
    'switching to 燃 song changes accent to #ff7a1a');
  assert.notEqual(props.get('--neon-a'), sweetNeon, 'neon-a changes between 甜 and 燃');

  // 3) Entry with explicit mood.palette[1] still wins with source=mood
  currentEntry = { id: 'e3', file: '定制.js', style: '甜', mood: { palette: ['#102030', '#1f6f9f', '#ffffff'], arousal: 0.7 } };
  stubWin.PW.applyMoodAccent();
  assert.match(logs[logs.length - 1], /source=mood hex=#1f6f9f/,
    'explicit mood.palette[1] takes priority as source=mood');

  // 4) No mood and no style -> M35 D-A3 fallback (removes --accent)
  currentEntry = null;
  stubWin.PW.S.current = '';
  stubWin.PW.applyMoodAccent();
  assert.equal(stubWin.document.documentElement.style.getPropertyValue('--accent'), '', 'no mood/style/wallpaper falls back to CSS --accent-fallback');
  assert.match(logs[logs.length - 1], /source=fallback/);
});
