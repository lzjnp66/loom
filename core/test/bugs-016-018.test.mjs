/* BUG-016 ~ BUG-018 回归测试：
 *   - BUG-016: AI 工作台统一收口书源/漫画源与影视源 AI 写源、跳转联动与 click 委托
 *   - BUG-017: 小说与漫画阅读进度实时快照、离页 flush、重开恢复与重复入架不丢进度
 *   - BUG-018: 灵动岛桌面投放/小窗可拖动进度条 seek 全链路与 C# 5 / 动画红线
 * Run with: node --test --test-timeout=15000 core/test/bugs-016-018.test.mjs
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import { openStore } from '../store.mjs';
import { createReader } from '../reader.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function toCamel(dataAttr) {
  return dataAttr.replace(/^data-/, '').replace(/-([a-z0-9])/g, (_, ch) => ch.toUpperCase());
}

function makeTarget(attrs, extra = {}) {
  const dataset = {};
  for (const [k, v] of Object.entries(attrs || {})) {
    if (k.startsWith('data-')) dataset[toCamel(k)] = String(v);
  }
  return Object.assign({
    dataset,
    closest(selector) {
      for (const part of selector.split(',')) {
        const m = part.trim().match(/^\[(data-[a-z0-9-]+)\]$/);
        if (!m) continue;
        const key = toCamel(m[1]);
        if (Object.prototype.hasOwnProperty.call(dataset, key)) return this;
      }
      return null;
    },
  }, extra);
}

function createDomSandbox({ withViewport = false } = {}) {
  const elements = new Map();
  const docListeners = {};
  const winListeners = {};
  const sent = [];
  const toasts = [];
  let hostListener = null;
  let viewportMissing = false;

  const makeEl = (id = '') => {
    const subEls = new Map();
    return {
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
      clientHeight: 200,
      scrollWidth: 400,
      clientWidth: 400,
      onscroll: null,
      onload: null,
      onerror: null,
      dataset: {},
      classList: {
        _set: new Set(),
        add(...c) { c.forEach((x) => this._set.add(x)); },
        remove(...c) { c.forEach((x) => this._set.delete(x)); },
        toggle(c, force) {
          if (force === undefined) { if (this._set.has(c)) this._set.delete(c); else this._set.add(c); }
          else if (force) this._set.add(c);
          else this._set.delete(c);
        },
        contains(c) { return this._set.has(c); },
      },
      style: { setProperty() {}, removeProperty() {}, display: '' },
      attrs: {},
      setAttribute(k, v) { this.attrs[k] = String(v); },
      getAttribute(k) { return this.attrs[k] || null; },
      addEventListener() {},
      closest() { return null; },
      querySelector(sel) {
        if (!subEls.has(sel)) subEls.set(sel, makeEl(id + '>' + sel));
        return subEls.get(sel);
      },
      querySelectorAll() { return []; },
      appendChild() {},
      remove() {},
      focus() {},
      setSelectionRange() {},
      scrollIntoView() {},
      getBoundingClientRect() { return { width: 400, height: 225, top: 700, bottom: 772, left: 0, right: 400 }; },
    };
  };

  const getEl = (id) => {
    if (id === 'rdViewport' && viewportMissing) return null;
    if (withViewport && id === 'rdViewport' && !elements.has(id)) {
      const vp = makeEl(id);
      vp.scrollHeight = 1000;
      vp.clientHeight = 200;
      elements.set(id, vp);
    }
    if (!elements.has(id)) elements.set(id, makeEl(id));
    return elements.get(id);
  };

  const sandbox = {
    Math, Number, String, Boolean, Array, Object, JSON, Date, RegExp, Error, Promise,
    parseInt, parseFloat, isNaN, isFinite, encodeURIComponent, decodeURIComponent, URLSearchParams,
    CSS: { escape: (s) => String(s), supports: () => false },
    performance: { now: () => 1000 },
    fetch: () => Promise.resolve({ status: 200, text: () => Promise.resolve('{"ok":true}') }),
    setTimeout, clearTimeout,
    setInterval: () => 1, clearInterval: () => {},
    requestAnimationFrame: () => 0, cancelAnimationFrame: () => {},
    location: { search: '' },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    Image: function () { return {}; },
    innerHeight: 860,
    window: null,
    addEventListener(type, fn) {
      if (!winListeners[type]) winListeners[type] = [];
      winListeners[type].push(fn);
    },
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
      addEventListener(type, fn) {
        if (!docListeners[type]) docListeners[type] = [];
        docListeners[type].push(fn);
      },
    },
    chrome: {
      webview: {
        postMessage: (raw) => sent.push(JSON.parse(raw)),
        addEventListener: (_ev, fn) => { hostListener = fn; },
      },
    },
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
  for (const rel of scripts) {
    vm.runInContext(read(rel), ctx, { filename: rel });
  }
  sandbox.PW.toast = (msg, level) => toasts.push({ msg, level: level || 'info' });
  hostListener({ data: Object.assign({ type: 'state' }, sandbox.PW.mockState()) });
  sandbox.PW.S.core = { ready: true, baseUrl: 'http://127.0.0.1:19999', token: 'tok' };

  const dispatchClick = (attrs) => {
    const target = makeTarget(attrs);
    for (const fn of (docListeners.click || [])) fn({ target });
  };

  return {
    sandbox,
    PW: sandbox.PW,
    elements,
    getEl,
    docListeners,
    winListeners,
    sent,
    toasts,
    dispatchClick,
    setViewportMissing(v) { viewportMissing = !!v; if (v) elements.delete('rdViewport'); },
    wireApiMock(readerHandler, videoHandler) {
      if (readerHandler) sandbox.PW.readerApi = readerHandler;
      if (videoHandler) sandbox.PW.videoApi = videoHandler;
      sandbox.fetch = (url, opts) => {
        const u = new URL(String(url));
        const apiPath = u.pathname + u.search;
        const reqOpts = Object.assign({}, opts || {});
        if (typeof reqOpts.body === 'string') {
          try { reqOpts.body = JSON.parse(reqOpts.body); } catch { /* ignore */ }
        }
        const handler = apiPath.startsWith('/v1/video/') ? videoHandler : readerHandler;
        const p = handler ? handler(apiPath, reqOpts) : Promise.resolve({ ok: true });
        return Promise.resolve(p).then((obj) => ({
          status: 200,
          text: () => Promise.resolve(JSON.stringify(obj || {})),
        }));
      };
    },
  };
}

test('BUG-016: AI 工作台统一整合书源/影视源 AI 写源与双向跳转联动', async () => {
  const indexHtml = read('ui/index.html');
  assert.match(indexHtml, /data-view="ai"[\s\S]*动画生成与写源/);

  const appJs = read('ui/app.js');
  const m = appJs.match(/document\.addEventListener\("click",\s*function\s*\(event\)\s*\{\s*var target = event\.target\.closest\("([^"]+)"\)/);
  assert.ok(m, 'ui/app.js click closest(...) selector found');
  assert.ok(m[1].includes('[data-ai-tab]') && m[1].includes('[data-ai-jump]'));

  const env = createDomSandbox();
  const { PW, getEl, dispatchClick } = env;

  env.wireApiMock(
    (apiPath) => {
      if (apiPath === '/v1/reader/shelf') return Promise.resolve({ ok: true, shelf: [] });
      if (apiPath === '/v1/reader/sources') return Promise.resolve({ ok: true, sources: [{ id: 'rs1', name: '测试书源', baseUrl: 'https://www.example.com', enabled: true, type: 'text', allowedHosts: ['www.example.com'] }], subscriptions: [] });
      if (apiPath === '/v1/reader/replace-rules') return Promise.resolve({ ok: true, rules: [] });
      return Promise.resolve({ ok: true });
    },
    (apiPath) => {
      if (apiPath === '/v1/video/sources') return Promise.resolve({ ok: true, sources: [{ id: 'vs1', name: '测试影视源', baseUrl: 'https://api.example.com', enabled: true, allowedHosts: ['api.example.com'], play: { mode: 'direct' } }], subscriptions: [] });
      if (apiPath === '/v1/video/history') return Promise.resolve({ ok: true, history: [] });
      if (apiPath === '/v1/video/favorites') return Promise.resolve({ ok: true, favorites: [] });
      return Promise.resolve({ ok: true });
    }
  );

  // 1. 阅读与影视主栏不再渲染独立的「写源工作台」子标签，源管理页含跳转入口
  PW.ui.view = 'reader';
  PW.ui.reader.subTab = 'sources';
  PW.renderAll();
  let html = getEl('content').innerHTML;
  assert.ok(!html.includes('data-rd-tab="studio"'), 'reader sub-tabs should not show standalone studio tab');
  assert.ok(html.includes('data-ai-jump="reader-source"'), 'reader sources page links to AI Workbench');

  PW.ui.view = 'video';
  PW.ui.video.subTab = 'sources';
  PW.renderAll();
  html = getEl('content').innerHTML;
  assert.ok(!html.includes('data-video-tab="studio"'), 'video sub-tabs should not show standalone studio tab');
  assert.ok(html.includes('data-ai-jump="video-source"'), 'video sources page links to AI Workbench');

  // 2. 从源管理跳转进 AI 工作台并切换 3 个子标签
  dispatchClick({ 'data-ai-jump': 'reader-source' });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(PW.ui.view, 'ai');
  assert.equal(PW.ui.aiSubTab, 'reader-source');
  assert.ok(getEl('content').innerHTML.includes('data-ai-tab="reader-source"'));
  assert.ok(getEl('content').innerHTML.includes('rdStudioJson'));

  dispatchClick({ 'data-ai-tab': 'video-source' });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(PW.ui.view, 'ai');
  assert.equal(PW.ui.aiSubTab, 'video-source');
  assert.ok(getEl('content').innerHTML.includes('vidStudioJson'));

  dispatchClick({ 'data-ai-tab': 'lyric' });
  assert.equal(PW.ui.aiSubTab, 'lyric');
  assert.ok(getEl('content').innerHTML.includes('ai-hero'));

  // 3. 在阅读器源卡片点击编辑/AI 改写时，自动跳转并载入到 AI 工作台书源写源区
  PW.ui.view = 'reader';
  PW.ui.reader.subTab = 'sources';
  dispatchClick({ 'data-rd-act': 'editSrc', 'data-rd-id': 'rs1' });
  assert.equal(PW.ui.view, 'ai');
  assert.equal(PW.ui.aiSubTab, 'reader-source');
  assert.equal(PW.ui.reader.studio.sourceId, 'rs1');

  // 4. 在影视源卡片点击编辑/调试时，自动跳转并载入到 AI 工作台影视写源区
  PW.ui.view = 'video';
  PW.ui.video.subTab = 'sources';
  dispatchClick({ 'data-video-edit': 'vs1' });
  assert.equal(PW.ui.view, 'ai');
  assert.equal(PW.ui.aiSubTab, 'video-source');
  assert.equal(PW.ui.video.studio.sourceId, 'vs1');

  // 5. 在 AI 工作台内收到 AI 写源回调能够刷新视图
  PW.handleVideoStudioMessage({
    type: 'videoAiAssistResult',
    ok: true,
    usedModel: 'test-model',
    promptVersion: 'v1',
    json: JSON.stringify({ schema: 'penguin.video.source/1', id: 'vs-ai', name: 'AI新源', baseUrl: 'https://api.example.com', allowedHosts: ['api.example.com'], play: { mode: 'direct' } }),
  });
  assert.ok(getEl('content').innerHTML.includes('vs-ai'));
});

test('BUG-017: 后端重复入架保留进度 + 前端防抖前离页 flush、重开恢复与漫画翻页持久化', async () => {
  // 1. 后端 store/reader：addToShelf 重复入架返回已有 progress 且不覆盖书架进度
  const store = openStore(':memory:');
  const reader = createReader({ store, enabled: true });
  try {
    const added1 = reader.addToShelf({
      sourceId: 's1',
      detailUrl: 'https://www.example.com/book/1',
      name: '凡人修仙传',
      chapterCount: 100,
    });
    assert.equal(added1.ok, true);
    assert.equal(added1.book.progress, null);

    reader.saveProgress({
      bookId: added1.id,
      chapterIndex: 7,
      chapterTitle: '第8章',
      chapterUrl: 'https://www.example.com/ch/8',
      charOffset: 1200,
      scrollRatio: 0.42,
    });

    const added2 = reader.addToShelf({
      sourceId: 's1',
      detailUrl: 'https://www.example.com/book/1',
      name: '凡人修仙传',
      chapterCount: 105,
    });
    assert.equal(added2.ok, true);
    assert.equal(added2.book.progress.chapterIndex, 7);
    assert.ok(Math.abs(added2.book.progress.scrollRatio - 0.42) < 0.001);
  } finally {
    reader.close();
    store.close();
  }

  // 2. 前端沙盒：验证滚动后 <350ms 立即返回书架、DOM 卸载时 flush 真实 scrollRatio、再次打开准确恢复
  const env = createDomSandbox({ withViewport: true });
  const { PW, getEl, dispatchClick } = env;
  const savedProgressByBook = new Map();
  const chapters = [
    { index: 0, title: '第一章', url: 'https://www.example.com/c0' },
    { index: 1, title: '第二章', url: 'https://www.example.com/c1' },
    { index: 2, title: '第三章', url: 'https://www.example.com/c2' },
  ];
  const shelfBook = {
    id: 'bk-text-1',
    kind: 'online',
    bookType: 'text',
    sourceId: 's1',
    detailUrl: 'https://www.example.com/b1',
    name: '测试小说',
    progress: null,
  };
  const comicBook = {
    id: 'bk-comic-1',
    kind: 'online',
    bookType: 'comic',
    sourceId: 's2',
    detailUrl: 'https://www.example.com/c-book',
    name: '测试漫画',
    progress: null,
  };

  env.wireApiMock((apiPath, opts) => {
    if (apiPath === '/v1/reader/shelf' && (!opts || opts.method !== 'POST')) {
      return Promise.resolve({ ok: true, shelf: [shelfBook, comicBook] });
    }
    if (apiPath === '/v1/reader/sources' || apiPath === '/v1/reader/replace-rules') {
      return Promise.resolve({ ok: true, sources: [], subscriptions: [], rules: [] });
    }
    if (apiPath.startsWith('/v1/reader/toc')) {
      return Promise.resolve({ ok: true, chapters });
    }
    if (apiPath.startsWith('/v1/reader/progress') && (!opts || opts.method !== 'POST')) {
      const u = new URL('http://local' + apiPath);
      const bid = u.searchParams.get('bookId') || '';
      return Promise.resolve({ ok: true, progress: savedProgressByBook.get(bid) || null });
    }
    if (apiPath === '/v1/reader/progress' && opts && opts.method === 'POST') {
      const p = Object.assign({}, opts.body);
      savedProgressByBook.set(p.bookId, p);
      return Promise.resolve({ ok: true, progress: p });
    }
    if (apiPath === '/v1/reader/chapter') {
      const b = opts.body || {};
      if (b.bookId === 'bk-comic-1') {
        return Promise.resolve({
          ok: true,
          bookId: b.bookId,
          sourceId: 's2',
          bookType: 'comic',
          chapterIndex: b.chapterIndex,
          title: '第 ' + (b.chapterIndex + 1) + ' 话',
          images: ['https://img.example.com/1.jpg', 'https://img.example.com/2.jpg', 'https://img.example.com/3.jpg', 'https://img.example.com/4.jpg', 'https://img.example.com/5.jpg'],
        });
      }
      return Promise.resolve({
        ok: true,
        bookId: b.bookId,
        sourceId: 's1',
        bookType: 'text',
        chapterIndex: b.chapterIndex,
        title: '第 ' + (b.chapterIndex + 1) + ' 章',
        content: '第一段正文。\n第二段正文。\n第三段正文。',
      });
    }
    if (apiPath === '/v1/reader/shelf' && opts && opts.method === 'POST') {
      const existing = shelfBook;
      existing.progress = savedProgressByBook.get(existing.id) || null;
      return Promise.resolve({ ok: true, book: existing, shelf: [existing, comicBook] });
    }
    return Promise.resolve({ ok: true });
  });

  PW.ui.view = 'reader';
  PW.ui.reader.shelf = [shelfBook, comicBook];

  // 打开小说第 0 章 -> 切到第 1 章 -> 滚动到 50% -> 立刻点「返回书架」（不等待 350ms 定时器）
  dispatchClick({ 'data-rd-open': 'bk-text-1', 'data-rd-kind': 'shelf' });
  await new Promise((r) => setTimeout(r, 20));
  dispatchClick({ 'data-rd-act': 'nextCh' });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(PW.ui.reader.chapterIndex, 1);

  const vp = getEl('rdViewport');
  vp.scrollHeight = 1000;
  vp.clientHeight = 200;
  vp.scrollTop = 400; // ratio = 400 / 800 = 0.5
  assert.equal(typeof vp.onscroll, 'function', 'text scroll mode binds vp.onscroll');
  vp.onscroll();

  // 模拟返回书架前 DOM 已被销毁（#rdViewport 消失），且 350ms 防抖未触发
  env.setViewportMissing(true);
  dispatchClick({ 'data-rd-act': 'backShelf' });
  await new Promise((r) => setTimeout(r, 10));

  const savedText = savedProgressByBook.get('bk-text-1');
  assert.ok(savedText, 'progress must be flushed immediately on backShelf');
  assert.equal(savedText.chapterIndex, 1);
  assert.ok(Math.abs(savedText.scrollRatio - 0.5) < 0.001, 'scrollRatio 0.5 must not be clobbered to 0');
  assert.equal(shelfBook.progress.chapterIndex, 1, 'shelf card progress updated synchronously');
  assert.ok(getEl('content').innerHTML.includes('第二章'), 'shelf card shows latest chapter title');

  // 模拟重启/重新打开：清掉内存中的 book.progress，再打开书架书籍应从 /v1/reader/progress 准确恢复
  env.setViewportMissing(false);
  shelfBook.progress = null;
  PW.ui.reader.book = null;
  dispatchClick({ 'data-rd-open': 'bk-text-1', 'data-rd-kind': 'shelf' });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(PW.ui.reader.chapterIndex, 1);
  assert.ok(Math.abs(PW.ui.reader.scrollRatio - 0.5) < 0.001);
  assert.equal(getEl('rdViewport').scrollTop, 400);

  // 详情页点「加入书架并阅读」应续读已有进度而非强制归 0
  PW.ui.reader.detail = { sourceId: 's1', detailUrl: 'https://www.example.com/b1', name: '测试小说', chapters };
  dispatchClick({ 'data-rd-act': 'addAndRead' });
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(PW.ui.reader.chapterIndex, 1);
  assert.ok(Math.abs(PW.ui.reader.scrollRatio - 0.5) < 0.001);

  // 漫画单页翻页持久化与恢复
  PW.ui.reader.comicMode = 'single';
  dispatchClick({ 'data-rd-open': 'bk-comic-1', 'data-rd-kind': 'shelf' });
  await new Promise((r) => setTimeout(r, 25));
  dispatchClick({ 'data-rd-act': 'comicNext' });
  dispatchClick({ 'data-rd-act': 'comicNext' });
  dispatchClick({ 'data-rd-act': 'backShelf' });
  await new Promise((r) => setTimeout(r, 15));

  const savedComic = savedProgressByBook.get('bk-comic-1');
  assert.ok(savedComic, 'comic page progress flushed');
  assert.ok(Math.abs(savedComic.scrollRatio - 0.5) < 0.001, 'page 2 of 5 -> ratio 0.5');

  comicBook.progress = null;
  PW.ui.reader.comicPageIdx = 0;
  dispatchClick({ 'data-rd-open': 'bk-comic-1', 'data-rd-kind': 'shelf' });
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(PW.ui.reader.comicPageIdx, 2, 'reopening comic restores page index 2');
});

test('BUG-018: 灵动岛桌面投放/小窗进度条拖拽 seek 全链路与 C# 5 红线', () => {
  const csFiles = [
    'src/DynamicIslandStore.cs',
    'src/DynamicIslandWindow.cs',
    'src/DynamicIsland.cs',
    'src/MainWindow.Island.cs',
    'src/MainWindow.Video.cs',
    'src/VideoSurfacePage.cs',
  ];
  for (const rel of csFiles) {
    const src = read(rel);
    const stripped = src
      .replace(/\/\/.*$/gm, '')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/"(?:\\.|[^"\\])*"/g, '""');
    assert.ok(!/\$""/.test(stripped), `${rel} must obey C# 5 (no interpolated strings)`);
    assert.ok(!/\?\./.test(stripped), `${rel} must obey C# 5 (no ?.)`);
    assert.ok(!/\?\?=/.test(stripped), `${rel} must obey C# 5 (no ??=)`);
    assert.ok(!/\bout\s+var\b/.test(stripped), `${rel} must obey C# 5 (no out var)`);
    assert.ok(!/\bnameof\s*\(/.test(stripped), `${rel} must obey C# 5 (no nameof)`);
    assert.ok(!/\busing\s+var\b/.test(stripped), `${rel} must obey C# 5 (no using var)`);
  }

  const storeCs = read('src/DynamicIslandStore.cs');
  assert.ok(storeCs.includes('ComputeSeekRatio(') && storeCs.includes('ComputeSeekSeconds(') && storeCs.includes('FormatMediaTime('));

  const winCs = read('src/DynamicIslandWindow.cs');
  assert.ok(!winCs.includes('WidthProperty') && !winCs.includes('HeightProperty'), 'no Width/Height frame animation');
  assert.ok(winCs.includes('VideoSeekRequested') && winCs.includes('_videoSeekHost') && winCs.includes('_videoSeeking'));
  assert.ok(winCs.includes('CaptureMouse()') && winCs.includes('ReleaseMouseCapture()'));
  assert.ok(winCs.includes('|| _videoSeeking'), 'ScheduleCollapseCheck & TryAutoCollapse must guard _videoSeeking');

  const islandCs = read('src/DynamicIsland.cs');
  assert.ok(islandCs.includes('RequestVideoSeek') && islandCs.includes('_window.VideoSeekRequested +='));
  assert.ok(islandCs.includes('DynamicIslandPolicy.ComputeSeekSeconds'));

  const mainIslandCs = read('src/MainWindow.Island.cs');
  assert.ok(mainIslandCs.includes('RequestVideoSeek +=') && mainIslandCs.includes('SeekVideoPlayback('));

  const mainVideoCs = read('src/MainWindow.Video.cs');
  assert.ok(mainVideoCs.includes('public void SeekVideoPlayback(double seconds, string origin)'));
  assert.ok(mainVideoCs.includes('SendCommandToDetached("seek", extra)'));
  assert.ok(mainVideoCs.includes('SendVideoRemote("detachedProgress", prog)'));

  const surfCs = read('src/VideoSurfacePage.cs');
  assert.ok(surfCs.includes("else{ pendingSeek=st; }"), 'VideoSurfacePage queues early seek before metadata load');
});
