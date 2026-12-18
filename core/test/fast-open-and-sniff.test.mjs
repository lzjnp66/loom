/**
 * 影视播放直开/快升可见窗 & 阅读已有缓存秒开直读回归测试：
 *   1. video.play() 在已过盾域返回 recommendInteractive:true，未过盾域返回 false；
 *   2. views-video-player.js 沙盒：默认一律后台静默嗅探（interactive:false），界面仅留「显示嗅探窗口」按钮按需呼出（showSniffWindow）；
 *   3. reader.toc({ cachedOnly:true }) / reader.chapter() / reader.cacheChapters() 在断网/撞盾环境下 0 网络请求秒开已缓存章节与目录、零新增表；未缓存缺 URL 自动补目录；
 *   4. views-reader.js + views-reader-page.js 沙盒：openShelfBook 走 cachedOnly=1 秒开上次阅读章节与 scrollRatio，后台 interactive=0 补目录不重置阅读状态；
 *   5. VideoSniffer.cs C# 5 红线与快速升窗契约（_promoteTimer / AutoPromoteAfterNavMs / AutoPromoteHardMs）及 views-*.js <= 850 行。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import { openStore } from '../store.mjs';
import { createWebViewBridge } from '../webview-fetch.mjs';
import { createVideo } from '../video.mjs';
import { createReader } from '../reader.mjs';
import { createApi } from '../api.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');

function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

function makeDomSandbox() {
  const elements = new Map();
  const makeEl = (id) => {
    const subEls = new Map();
    return {
      id: id || '',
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
      scrollHeight: 2000,
      clientHeight: 500,
      clientWidth: 800,
      scrollWidth: 800,
      onscroll: null,
      onload: null,
      onerror: null,
      style: { setProperty() {}, removeProperty() {}, display: '' },
      attrs: {},
      setAttribute(k, v) { this.attrs[k] = String(v); },
      getAttribute(k) { return this.attrs[k] || null; },
      dataset: {},
      classList: {
        _set: new Set(),
        add(...c) { c.forEach((x) => this._set.add(x)); },
        remove(...c) { c.forEach((x) => this._set.delete(x)); },
        toggle(k, force) { if (force === undefined) { if (this._set.has(k)) this._set.delete(k); else this._set.add(k); } else if (force) this._set.add(k); else this._set.delete(k); },
        contains(k) { return this._set.has(k); },
      },
      addEventListener: () => {},
      closest: () => null,
      querySelector(sel) {
        if (!subEls.has(sel)) subEls.set(sel, makeEl(id + '>' + sel));
        return subEls.get(sel);
      },
      querySelectorAll: () => [],
      appendChild: () => {},
      remove: () => {},
      focus: () => {},
      setSelectionRange: () => {},
      scrollIntoView: () => {},
      getBoundingClientRect() { return { width: 400, height: 225, top: 700, bottom: 772, left: 0, right: 400 }; },
    };
  };
  for (const id of ['content', 'rdViewport', 'rdArticle']) elements.set(id, makeEl(id));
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
    localStorage: { getItem: () => '', setItem: () => {} },
    window: null,
    addEventListener: () => {},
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
      addEventListener: () => {},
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
  return { sandbox, PW: sandbox.PW, elements, sent };
}

test('FAST-1: video.play 为已过盾嗅探源返回 recommendInteractive:true，未过盾返回 false', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-fast-vid-'));
  const store = openStore(':memory:');
  const bridge = createWebViewBridge({ url: 'http://127.0.0.1:45691/fetch', token: 't1', requestImpl: async () => ({}) });

  fs.writeFileSync(path.join(tmpDir, 'kk.json'), JSON.stringify({
    schema: 'penguin.video.source/1',
    id: 'kk',
    name: '嗅探源',
    enabled: true,
    baseUrl: 'https://www.kk.example',
    allowedHosts: ['www.kk.example'],
    play: { mode: 'sniff', match: '\\.m3u8', timeoutMs: 25000 },
  }), 'utf8');

  const video = createVideo({ store, sourcesDir: tmpDir, enabled: true, webviewBridge: bridge });
  try {
    const r1 = await video.play({ sourceId: 'kk', episodeUrl: 'https://www.kk.example/play/1.html' });
    assert.equal(r1.mode, 'sniff');
    assert.equal(r1.recommendInteractive, false);

    bridge.markHostShielded('www.kk.example', 'kk');
    const r2 = await video.play({ sourceId: 'kk', episodeUrl: 'https://www.kk.example/play/2.html' });
    assert.equal(r2.mode, 'sniff');
    assert.equal(r2.recommendInteractive, true);
  } finally {
    video.close();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('FAST-2: views-video-player.js 默认后台静默嗅探，仅留「显示嗅探窗口」按钮按需呼出', async () => {
  const { sandbox, PW, sent } = makeDomSandbox();
  PW.ui.view = 'video';
  PW.ui.video.detail = {
    sourceId: 'kk-src',
    detailId: 'd1',
    name: '测试剧',
    lines: ['线路1'],
    episodes: [[
      { name: '第1集', url: 'https://www.kk.example/play/1-1.html' },
      { name: '第2集', url: 'https://www.kk.example/play/1-2.html' },
    ]],
  };

  let nextRecommend = true;
  sandbox.fetch = async (url) => {
    const u = new URL(String(url));
    if (u.pathname === '/v1/video/play') {
      return {
        status: 200,
        text: async () => JSON.stringify({
          ok: true,
          mode: 'sniff',
          sourceId: PW.ui.video.detail.sourceId,
          pageUrl: 'https://www.kk.example/play/ep.html',
          match: '\\.m3u8',
          timeoutMs: 15000,
          recommendInteractive: nextRecommend,
          allowedHosts: ['www.kk.example'],
          headers: {},
        }),
      };
    }
    return { status: 200, text: async () => JSON.stringify({ ok: true }) };
  };

  // 1. 即使 recommendInteractive:true，默认仍后台静默嗅探（interactive:false），并展示「显示嗅探窗口」按钮
  sent.length = 0;
  PW.videoPlayEpisode(0);
  await new Promise((r) => setTimeout(r, 20));
  const cmd1 = sent.find((m) => m && m.cmd === 'videoSniff');
  assert.ok(cmd1);
  assert.equal(cmd1.interactive, false);
  assert.ok(cmd1.timeoutMs >= 25000);
  const banner1 = PW.videoPlayerStageHtml();
  assert.ok(banner1.includes('data-video-player="sniffShield"') && banner1.includes('显示嗅探窗口'));

  // 2. 收到 videoSniffPromoted 后仍保持后台静默（sniffChallenge=true, sniffInteractive=false），等待用户按需点显示
  PW.handleVideoMessage({ type: 'videoSniffPromoted', reqId: PW.ui.video.sniffReqId, reason: 'auto' });
  assert.equal(PW.ui.video.sniffChallenge, true);
  assert.equal(PW.ui.video.sniffInteractive, false);

  // 3. 点击「显示嗅探窗口」仅向宿主发送 showSniffWindow 呼出当前后台窗口（不重开嗅探）
  sent.length = 0;
  const reqIdBeforeReveal = PW.ui.video.sniffReqId;
  assert.equal(PW.handleVideoPlayerClick({ dataset: { videoPlayer: 'sniffShield' } }), true);
  const showCmd = sent.find((m) => m && m.cmd === 'video' && m.action === 'showSniffWindow');
  assert.ok(showCmd);
  assert.equal(showCmd.reqId, reqIdBeforeReveal);
  assert.equal(PW.ui.video.sniffInteractive, true);

  // 4. 切第 2 集：仍默认后台静默（interactive:false）
  nextRecommend = false;
  sent.length = 0;
  PW.videoPlayEpisode(1);
  await new Promise((r) => setTimeout(r, 20));
  const cmd2 = sent.find((m) => m && m.cmd === 'videoSniff');
  assert.ok(cmd2);
  assert.equal(cmd2.interactive, false);

  // 5. 嗅探结束报错后再次点击「显示嗅探窗口」，直接发起 visible 重试（interactive:true）
  PW.handleVideoMessage({ type: 'videoSniffResult', reqId: PW.ui.video.sniffReqId, ok: false, error: '嗅探超时', challengeRequired: true });
  assert.equal(PW.ui.video.sniffing, false);
  sent.length = 0;
  assert.equal(PW.handleVideoPlayerClick({ dataset: { videoPlayer: 'sniffShield' } }), true);
  const retryCmd = sent.find((m) => m && m.cmd === 'videoSniff');
  assert.ok(retryCmd);
  assert.equal(retryCmd.interactive, true);
});

test('FAST-3: 阅读离线缓存目录与正文 0 网络秒开、不新加 SQLite 表且缺 URL 自动补目录', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-fast-rd-'));
  const store = openStore(':memory:');
  const baseTables = store.db.prepare("select name from sqlite_master where type='table' order by name").all().map((r) => r.name);

  let netCalls = 0;
  let blockNetwork = true;
  const transport = async (targetUrl) => {
    netCalls++;
    if (blockNetwork) throw new Error('网络断开或撞盾');
    if (targetUrl.includes('/book/1')) {
      return {
        statusCode: 200,
        url: targetUrl,
        headers: { 'content-type': 'text/html; charset=utf-8' },
        body: '<div class="toc"><a href="/ch/0">第1章 缘起</a><a href="/ch/1">第2章 启程</a><a href="/ch/2">第3章 远行</a></div>',
      };
    }
    return {
      statusCode: 200,
      url: targetUrl,
      headers: { 'content-type': 'text/html; charset=utf-8' },
      body: '<div id="content">联网补全章节正文</div>',
    };
  };

  fs.writeFileSync(path.join(tmpDir, 'src1.json'), JSON.stringify({
    schema: 'penguin.book.source/1',
    id: 'src1',
    name: '测试源',
    enabled: true,
    bookType: 'text',
    baseUrl: 'https://book.example',
    allowedHosts: ['book.example'],
    toc: { list: '@css:.toc a', name: '@text', url: '@href' },
    content: { text: '@css:#content@text' },
  }), 'utf8');

  const reader = createReader({ store, sourcesDir: tmpDir, enabled: true, transport });
  const api = createApi({ store, token: 'api-t', startedAt: Date.now(), version: 'test/1', reader, readerEnabled: true });

  try {
    const added = reader.addToShelf({
      sourceId: 'src1',
      detailUrl: 'https://book.example/book/1',
      tocUrl: 'https://book.example/book/1',
      bookType: 'text',
      name: '缓存仙途',
      chapterCount: 3,
    });
    const bookId = added.book.id;
    store.putBookChapterCache({ bookId, chapterIndex: 0, chapterUrl: 'https://book.example/ch/0', title: '第1章 缘起', content: '第一章正文缓存' });
    store.putBookChapterCache({ bookId, chapterIndex: 1, chapterUrl: 'https://book.example/ch/1', title: '第2章 启程', content: '第二章正文缓存' });
    reader.saveProgress({ bookId, chapterIndex: 1, chapterTitle: '第2章 启程', chapterUrl: 'https://book.example/ch/1', scrollRatio: 0.65 });

    // 验证仅建标准 5 张阅读表，零新增表
    const afterTables = store.db.prepare("select name from sqlite_master where type='table' order by name").all().map((r) => r.name);
    assert.equal(afterTables.length - baseTables.length, 5);

    // 1. 断网状态下 /v1/reader/toc?cachedOnly=1 0 网络返回离线缓存目录
    netCalls = 0;
    const reqToc = { method: 'GET', url: '/v1/reader/toc?bookId=' + encodeURIComponent(bookId) + '&cachedOnly=1', headers: { 'x-penguin-token': 'api-t' }, on() {} };
    let tocResBody = '';
    const resToc = { statusCode: 200, setHeader() {}, writeHead(sc) { this.statusCode = sc; }, end(b) { tocResBody = String(b || ''); } };
    await api(reqToc, resToc);
    const tocJson = JSON.parse(tocResBody);
    assert.equal(tocJson.ok, true);
    assert.equal(tocJson.fromCacheOnly, true);
    assert.equal(tocJson.chapters.length, 3);
    assert.equal(tocJson.chapters[1].cached, true);
    assert.equal(tocJson.chapters[1].title, '第2章 启程');
    assert.equal(netCalls, 0);

    // 2. 断网状态下读取第 2 章（不传 chapterUrl 也能直命中缓存正文，0 网络请求）
    const chRes = await reader.chapter({ bookId, chapterIndex: 1 });
    assert.equal(chRes.ok, true);
    assert.equal(chRes.cached, true);
    assert.equal(chRes.content, '第二章正文缓存');
    assert.equal(netCalls, 0);

    // 3. 预缓存区间 [0..1] 全在缓存中时，cacheChapters 0 网络请求直接返回
    const preRes = await reader.cacheChapters({ bookId, startIndex: 0, count: 2 });
    assert.equal(preRes.newlyCached, 0);
    assert.equal(netCalls, 0);

    // 4. 恢复网络后，读未缓存的第 3 章（不传 chapterUrl），自动补齐目录并抓取正文
    blockNetwork = false;
    const ch2 = await reader.chapter({ bookId, chapterIndex: 2 });
    assert.equal(ch2.ok, true);
    assert.equal(ch2.cached, false);
    assert.equal(ch2.content, '联网补全章节正文');
    assert.ok(netCalls >= 2);
  } finally {
    reader.close();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('FAST-4: 前端 openShelfBook 点击有缓存小说秒开上次章节并恢复 scrollRatio，后台补目录不打断阅读', async () => {
  const { sandbox, PW, elements } = makeDomSandbox();
  PW.ui.view = 'reader';
  const shelfBook = {
    id: 'bk-cached-1',
    kind: 'online',
    bookType: 'text',
    sourceId: 'src1',
    detailUrl: 'https://book.example/book/1',
    name: '缓存仙途',
    cachedCount: 2,
    chapterCount: 5,
    progress: { bookId: 'bk-cached-1', chapterIndex: 1, chapterTitle: '第2章', chapterUrl: 'https://book.example/ch/1', scrollRatio: 0.72 },
  };
  PW.ui.reader.shelf = [shelfBook];

  let resolveBgToc;
  const apiCalls = [];
  sandbox.fetch = (url, opts) => {
    const u = new URL(String(url));
    const apiPath = u.pathname + u.search;
    const body = opts && typeof opts.body === 'string' ? JSON.parse(opts.body) : undefined;
    apiCalls.push({ apiPath, body });
    const respond = (obj) => Promise.resolve({ status: 200, text: async () => JSON.stringify(obj) });
    if (apiPath.includes('cachedOnly=1')) {
      return respond({
        ok: true,
        fromCacheOnly: true,
        chapters: [
          { index: 0, title: '第1章', url: 'https://book.example/ch/0', cached: true },
          { index: 1, title: '第2章', url: 'https://book.example/ch/1', cached: true },
          { index: 2, title: '第3章', url: '', cached: false },
          { index: 3, title: '第4章', url: '', cached: false },
          { index: 4, title: '第5章', url: '', cached: false },
        ],
      });
    }
    if (apiPath.includes('interactive=0')) {
      return new Promise((r) => {
        resolveBgToc = (obj) => r({ status: 200, text: async () => JSON.stringify(obj) });
      });
    }
    if (apiPath.startsWith('/v1/reader/progress')) {
      return respond({ ok: true, progress: shelfBook.progress });
    }
    if (apiPath === '/v1/reader/chapter') {
      return respond({
        ok: true,
        bookId: 'bk-cached-1',
        chapterIndex: 1,
        title: '第2章',
        content: '缓存章节第一段\n缓存章节第二段',
        cached: true,
      });
    }
    return respond({ ok: true });
  };

  // 即使后台完整目录尚未返回，openShelfBook 也已经立即打开第 2 章并恢复 0.72 滚动比
  PW.handleReaderClick({ dataset: { rdOpen: 'bk-cached-1', rdKind: 'shelf' } });
  await new Promise((r) => setTimeout(r, 30));

  assert.equal(PW.ui.reader.subTab, 'read');
  assert.equal(PW.ui.reader.loading, false);
  assert.equal(PW.ui.reader.chapterIndex, 1);
  assert.equal(PW.ui.reader.chapterData.content, '缓存章节第一段\n缓存章节第二段');
  const vp = elements.get('rdViewport');
  assert.equal(vp.scrollTop, Math.round((2000 - 500) * 0.72));
  assert.ok(apiCalls.some((c) => c.apiPath.includes('cachedOnly=1')));
  assert.ok(apiCalls.some((c) => c.apiPath.includes('interactive=0')));

  // 后台目录返回后静默补全章节 URL，不触发重新拉章，也不重置 scrollTop
  const beforeCalls = apiCalls.length;
  resolveBgToc({
    ok: true,
    chapters: [
      { index: 0, title: '第1章 缘起', url: 'https://book.example/ch/0', cached: true },
      { index: 1, title: '第2章 启程', url: 'https://book.example/ch/1', cached: true },
      { index: 2, title: '第3章 远行', url: 'https://book.example/ch/2', cached: false },
      { index: 3, title: '第4章 入城', url: 'https://book.example/ch/3', cached: false },
      { index: 4, title: '第5章 破局', url: 'https://book.example/ch/4', cached: false },
    ],
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(apiCalls.length, beforeCalls);
  assert.equal(PW.ui.reader.chapters[4].url, 'https://book.example/ch/4');
  assert.equal(PW.ui.reader.tocFromCacheOnly, false);
  assert.equal(vp.scrollTop, Math.round((2000 - 500) * 0.72));
});

test('FAST-5: VideoSniffer.cs C# 5 红线与快速升窗契约及 views-*.js <= 850 行', () => {
  const snifferCs = read('src/VideoSniffer.cs');
  const stripped = snifferCs
    .replace(/\/\/.*$/gm, '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/"(?:\\.|[^"\\])*"/g, '""');
  assert.ok(!/\$""/.test(stripped), 'VideoSniffer.cs 严禁 C# 6 字符串插值');
  assert.ok(!/\?\./.test(stripped), 'VideoSniffer.cs 严禁 C# 6 ?. 运算符');
  assert.ok(!/\?\?=/.test(stripped), 'VideoSniffer.cs 严禁 C# 8 ??= 运算符');
  assert.ok(!/\bout\s+var\b/.test(stripped), 'VideoSniffer.cs 严禁 C# 7 out var');
  assert.ok(!/\bnameof\s*\(/.test(stripped), 'VideoSniffer.cs 严禁 C# 6 nameof');

  for (const sym of ['_promoteTimer', 'StopPromoteTimer', 'AutoPromoteAfterNavMs', 'AutoPromoteHardMs']) {
    assert.ok(snifferCs.includes(sym), 'VideoSniffer.cs missing ' + sym);
  }

  const uiDir = path.join(ROOT, 'ui', 'js');
  for (const file of fs.readdirSync(uiDir).filter((f) => /^views-.*\.js$/i.test(f))) {
    const lines = fs.readFileSync(path.join(uiDir, file), 'utf8').split(/\r?\n/).length;
    assert.ok(lines <= 850, `ui/js/${file} 超出 850 行红线 (${lines} 行)`);
  }
});
