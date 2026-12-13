/* 阅读/影视提速与影视嗅探修复专项回归测试（perf-and-sniff）：
 *   1. 书籍详情 initialTocPages=1 首屏秒开 + 缓存命中 + 默认完整目录向后兼容
 *   2. 搜小说 / 搜影视分源渐进渲染、searchSeq 防串台、单源筛选、详情后台补齐目录与 timeoutMs 透传
 *   3. video-proxy.mjs 接入系统代理（HTTP 转发与 HTTPS CONNECT 隧道）
 *   4. allowSourceHost 与 /v1/video/sources/allow-host 公网加白持久化、私网/回环硬拦截及播放器一键重试
 *   5. C# 5 语法红线、ReaderWebViewBridge.cs / VideoSniffer.cs 静态契约与 ui/js/views-*.js <= 850 行校验
 * Run with: node --test --test-timeout=15000 core/test/perf-and-sniff.test.mjs
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';

import { openStore } from '../store.mjs';
import { createReader } from '../reader.mjs';
import { createVideo } from '../video.mjs';
import { createVideoProxy } from '../video-proxy.mjs';
import { createApi } from '../api.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const publicLookup = async () => ({ address: '93.184.216.34', family: 4 });

function makeMockReq(method, url, headers = {}, bodyObj = null) {
  const req = new EventEmitter();
  req.method = method;
  req.url = url;
  req.headers = Object.assign({}, headers);
  req.destroy = () => {};
  process.nextTick(() => {
    if (bodyObj !== null) req.emit('data', Buffer.from(JSON.stringify(bodyObj), 'utf8'));
    req.emit('end');
  });
  return req;
}

function makeMockRes() {
  return {
    statusCode: 0,
    headers: {},
    body: Buffer.alloc(0),
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    writeHead(status, hdrs) {
      this.statusCode = status;
      if (hdrs) Object.assign(this.headers, hdrs);
    },
    end(chunk) {
      if (chunk) {
        const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
        this.body = Buffer.concat([this.body, b]);
      }
    },
    text() { return this.body.toString('utf8'); },
    json() { return this.body.length ? JSON.parse(this.body.toString('utf8')) : null; },
  };
}

function buildTocPageHtml(page, totalPages, perPage = 20) {
  const start = (page - 1) * perPage + 1;
  const links = [];
  for (let i = 0; i < perPage; i++) {
    const ch = start + i;
    links.push(`<li><a href="/ch/${ch}.html">第${ch}章 章节-${ch}</a></li>`);
  }
  const nextHtml = page < totalPages
    ? `<div class="listpage"><a class="next" href="/book/1/p_${page + 1}.html">下一页</a></div>`
    : '';
  return `<!doctype html><html><body><h1>夜无疆</h1><span class="author">辰东</span><div class="toc"><ul>${links.join('')}</ul></div>${nextHtml}</body></html>`;
}

test('PERF-1: 书籍详情 initialTocPages=1 首屏仅抓 1 页、toc() 补齐后命中缓存且默认仍全量抓取', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-perf-1-'));
  const store = openStore(':memory:');
  let fetchCount = 0;

  const reader = createReader({
    store,
    sourcesDir: tmpDir,
    enabled: true,
    lookup: publicLookup,
    transport: async (targetUrl) => {
      fetchCount++;
      const u = new URL(targetUrl);
      if (u.pathname === '/book/1/') {
        return { statusCode: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, body: buildTocPageHtml(1, 45, 20) };
      }
      const m = u.pathname.match(/^\/book\/1\/p_(\d+)\.html$/);
      if (m) {
        return { statusCode: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, body: buildTocPageHtml(Number(m[1]), 45, 20) };
      }
      return { statusCode: 404, headers: {}, body: 'not found' };
    },
  });

  try {
    reader.importSources([{
      schema: 'penguin.book.source/1',
      id: 'fast-toc',
      name: '分屏测试源',
      type: 'text',
      enabled: true,
      baseUrl: 'https://fast.books.test',
      allowedHosts: ['fast.books.test'],
      detail: { name: '@css:h1@text', author: '@css:.author@text', tocUrl: '' },
      toc: { list: '@css:.toc li a', name: '@text', url: '@href', nextPage: '@css:.listpage a.next@href' },
      content: { text: '@css:#content@text' },
    }]);

    // 1. 首屏仅拉 1 页即刻返回（fetchCount = 1），tocPartial = true
    const fastDet = await reader.detail({ sourceId: 'fast-toc', detailUrl: 'https://fast.books.test/book/1/', initialTocPages: 1 });
    assert.equal(fetchCount, 1);
    assert.equal(fastDet.chapterCount, 20);
    assert.equal(fastDet.tocPartial, true);
    assert.equal(fastDet.tocTruncated, false);

    // 2. 紧接调用 reader.toc() 补齐 900 章并写入完整缓存
    const fullToc = await reader.toc({ sourceId: 'fast-toc', tocUrl: fastDet.tocUrl });
    assert.equal(fullToc.chapters.length, 900);
    assert.equal(fetchCount, 46);

    // 3. 再次调用 detail({ initialTocPages: 1 }) 直接命中完整缓存返回 900 章，不再爬剩余分页
    const cachedDet = await reader.detail({ sourceId: 'fast-toc', detailUrl: 'https://fast.books.test/book/1/', initialTocPages: 1 });
    assert.equal(fetchCount, 47); // 仅重取详情页本身，目录直接命中完整缓存
    assert.equal(cachedDet.chapterCount, 900);
    assert.equal(cachedDet.tocPartial, false);

    // 4. 默认 initialTocPages=0 仍抓满全目录
    const rawDet = await reader.detail({ sourceId: 'fast-toc', detailUrl: 'https://fast.books.test/book/1/' });
    assert.equal(rawDet.chapterCount, 900);
  } finally {
    reader.close();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('PERF-2: 搜小说/搜影视分源渐进渲染、searchSeq 防串台、单源切换、详情后台补齐与 timeoutMs 透传', async () => {
  // 2A. 后端 timeoutMs 透传与源 timeoutMs 取小校验
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-perf-2-'));
  const store = openStore(':memory:');
  const seenTimeouts = [];
  const reader = createReader({
    store,
    sourcesDir: tmpDir,
    enabled: true,
    lookup: publicLookup,
    transport: async (url, opts) => {
      seenTimeouts.push({ url, timeoutMs: opts.timeoutMs });
      return { statusCode: 200, headers: { 'content-type': 'text/html' }, body: '<div class="b"><a href="/d/1">书A</a></div>' };
    },
  });
  try {
    reader.importSources([{
      schema: 'penguin.book.source/1',
      id: 'to-src',
      name: '超时透传源',
      type: 'text',
      enabled: true,
      timeoutMs: 12000,
      baseUrl: 'https://to.books.test',
      allowedHosts: ['to.books.test'],
      search: { url: '{{baseUrl}}/s?q={{key}}', list: '@css:.b', name: '@css:a@text', detailUrl: '@css:a@href' },
    }]);
    await reader.search({ query: '测试', timeoutMs: 8000 });
    assert.equal(seenTimeouts[0].timeoutMs, 8000);
  } finally {
    reader.close();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 2B. 前端 vm 沙盒：分源渐进渲染 + searchSeq 防串台 + 详情后台补齐
  const box = { innerHTML: '' };
  const requestedReaderUrls = [];
  const requestedVideoUrls = [];
  const sandbox = {
    Math, Number, String, Boolean, Array, Object, JSON, Date, RegExp, Error, Promise,
    parseInt, parseFloat, isNaN, isFinite, encodeURIComponent, setTimeout, clearTimeout,
    window: null,
    addEventListener: () => {},
    document: {
      activeElement: null,
      getElementById: (id) => (id === 'content' ? box : null),
      querySelector: () => null,
      documentElement: { classList: { toggle: () => {} } },
    },
    chrome: { webview: { postMessage: () => {} } },
  };
  sandbox.window = sandbox;
  vm.runInNewContext(read('ui/js/core.js'), sandbox);
  sandbox.PW.$ = (id) => (id === 'content' ? box : null);
  sandbox.PW.esc = (s) => String(s || '');
  sandbox.PW.toast = () => {};
  sandbox.PW.log = () => {};
  sandbox.PW.switchHtml = () => '';
  sandbox.PW.videoPlayerStageHtml = () => '';
  sandbox.PW.handleVideoPlayerClick = () => false;
  sandbox.PW.handleVideoPlayerChange = () => false;
  sandbox.PW.handleVideoPlayerInput = () => false;
  sandbox.PW.videoPlayEpisode = () => {};

  vm.runInNewContext(read('ui/js/views-reader-page.js'), sandbox);
  vm.runInNewContext(read('ui/js/views-reader.js'), sandbox);
  vm.runInNewContext(read('ui/js/views-video.js'), sandbox);
  sandbox.PW.videoApi = async (reqPath) => {
    requestedVideoUrls.push(reqPath);
    const u = new URL('http://127.0.0.1' + reqPath);
    const sid = u.searchParams.get('sourceIds');
    if (sid === 'v-slow') {
      await new Promise((r) => setTimeout(r, 70));
      return { ok: true, results: [{ sourceId: 'v-slow', sourceName: '慢影源', detailId: '2', name: '慢剧' }], sourceStatus: [{ sourceId: 'v-slow', sourceName: '慢影源', ok: true, count: 1, ms: 70 }] };
    }
    await new Promise((r) => setTimeout(r, 10));
    return { ok: true, results: [{ sourceId: 'v-fast', sourceName: '快影源', detailId: '1', name: '快剧' }], sourceStatus: [{ sourceId: 'v-fast', sourceName: '快影源', ok: true, count: 1, ms: 10 }] };
  };
  sandbox.PW.readerApi = async (reqPath) => {
    requestedReaderUrls.push(reqPath);
    if (reqPath.startsWith('/v1/reader/search')) {
      const u = new URL('http://127.0.0.1' + reqPath);
      const q = u.searchParams.get('q');
      const sid = u.searchParams.get('sourceIds');
      if (sid === 'slow') {
        await new Promise((r) => setTimeout(r, 80));
        return { ok: true, results: [{ sourceId: 'slow', sourceName: '慢源', name: q + '-慢书', detailUrl: '/s1' }], sourceStatus: [{ sourceId: 'slow', sourceName: '慢源', ok: true, count: 1, ms: 80 }] };
      }
      await new Promise((r) => setTimeout(r, 10));
      return { ok: true, results: [{ sourceId: 'fast', sourceName: '快源', name: q + '-快书', detailUrl: '/f1' }], sourceStatus: [{ sourceId: 'fast', sourceName: '快源', ok: true, count: 1, ms: 10 }] };
    }
    if (reqPath.startsWith('/v1/reader/detail')) {
      return { ok: true, sourceId: 'fast', sourceName: '快源', detailUrl: '/f1', tocUrl: '/f1', name: '秒开书', tocPartial: true, chapters: [{ index: 0, title: '第1章' }] };
    }
    if (reqPath.startsWith('/v1/reader/toc')) {
      await new Promise((r) => setTimeout(r, 20));
      return { ok: true, chapters: [{ index: 0, title: '第1章' }, { index: 1, title: '第2章' }], tocTruncated: false };
    }
    return { ok: true };
  };
  sandbox.PW.renderAll = sandbox.PW.renderReader;

  const PW = sandbox.PW;
  PW.ui.view = 'reader';
  PW.ui.reader.initialized = true;
  PW.ui.reader.sources = [
    { id: 'fast', name: '快源', enabled: true, search: { url: 'x' } },
    { id: 'slow', name: '慢源', enabled: true, search: { url: 'y' } },
  ];

  // 快源先出结果，慢源尚未返回时 DOM 已有快书卡片
  PW.runProgressiveReaderSearch('旧词');
  await new Promise((r) => setTimeout(r, 25));
  assert.ok(box.innerHTML.includes('旧词-快书'), '快源结果应立即渲染，不等慢源');
  assert.ok(box.innerHTML.includes('正在搜索剩余书源'));

  // 趁慢源未回，立即发起新搜索；旧慢源返回不得污染新结果
  PW.runProgressiveReaderSearch('新词');
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(box.innerHTML.includes('新词-快书'));
  assert.ok(box.innerHTML.includes('新词-慢书'));
  assert.ok(!box.innerHTML.includes('旧词-慢书'), '旧 searchSeq 结果不得串台');

  // 单源筛选生效
  requestedReaderUrls.length = 0;
  PW.handleReaderChange({ id: 'rdSearchSource', value: 'fast' });
  PW.runProgressiveReaderSearch('单源测试');
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(requestedReaderUrls.length, 1);
  assert.ok(requestedReaderUrls[0].includes('sourceIds=fast'));

  // 书籍详情首屏秒开 + 后台补齐
  PW.openReaderOnlineDetailFast('fast', '/f1');
  await new Promise((r) => setTimeout(r, 5));
  assert.ok(box.innerHTML.includes('后台补齐全部目录中'));
  assert.ok(box.innerHTML.includes('第1章'));
  await new Promise((r) => setTimeout(r, 35));
  assert.ok(box.innerHTML.includes('共 2 章'));
  assert.ok(box.innerHTML.includes('第2章'));

  // 影视分源渐进渲染 + 单源筛选
  PW.ui.view = 'video';
  PW.ui.video.initialized = true;
  PW.ui.video.sources = [
    { id: 'v-fast', name: '快影源', enabled: true, search: { url: 'x' } },
    { id: 'v-slow', name: '慢影源', enabled: true, search: { url: 'y' } },
  ];
  PW.handleVideoClick({ dataset: { videoAction: 'searchRun' } }); // empty query noop
  PW.ui.video.searchQuery = '流浪地球';
  PW.handleVideoClick({ dataset: { videoAction: 'searchRun' } });
  await new Promise((r) => setTimeout(r, 25));
  assert.ok(box.innerHTML.includes('快剧'), '影视快源应先显示');
  await new Promise((r) => setTimeout(r, 70));
  assert.ok(box.innerHTML.includes('慢剧'));

  requestedVideoUrls.length = 0;
  PW.handleVideoChange({ id: 'vidSearchSource', value: 'v-fast' });
  PW.handleVideoClick({ dataset: { videoAction: 'searchRun' } });
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(requestedVideoUrls.length, 1);
  assert.ok(requestedVideoUrls[0].includes('sourceIds=v-fast'));
});

test('PERF-3: video-proxy.mjs 支持代理转发 HTTP 流与 HTTPS CONNECT 隧道', async () => {
  const seen = [];
  let rejectConnect = false;

  const mockClients = {
    httpRequest(opts, cb) {
      const req = new EventEmitter();
      req.setTimeout = () => {};
      req.destroy = () => {};
      req.end = () => {
        if (opts.method === 'CONNECT') {
          seen.push({ type: 'connect', path: opts.path, auth: opts.headers['proxy-authorization'] || '' });
          const sock = new EventEmitter();
          sock.destroyed = false;
          sock.destroy = () => { sock.destroyed = true; };
          sock.unshift = () => {};
          process.nextTick(() => {
            req.emit('connect', { statusCode: rejectConnect ? 407 : 200 }, sock, Buffer.alloc(0));
          });
          return;
        }
        seen.push({ type: 'http', path: opts.path, auth: opts.headers['proxy-authorization'] || '' });
        const stream = new PassThrough();
        stream.statusCode = 200;
        stream.headers = { 'content-type': 'application/vnd.apple.mpegurl' };
        process.nextTick(() => {
          cb(stream);
          stream.end('#EXTM3U\n#EXTINF:5.0,\nhttp://cdn.example.com/seg1.ts\n#EXT-X-ENDLIST\n');
        });
      };
      return req;
    },
    tlsConnect({ socket, servername }) {
      seen.push({ type: 'tls', servername });
      const ts = new EventEmitter();
      ts.destroyed = false;
      ts.destroy = () => { ts.destroyed = true; };
      return ts;
    },
    httpsRequest(_url, opts, cb) {
      seen.push({ type: 'https', hasConn: typeof opts.createConnection === 'function' });
      const req = new EventEmitter();
      req.destroy = () => {};
      req.end = () => {
        const stream = new PassThrough();
        stream.statusCode = 200;
        stream.headers = { 'content-type': 'application/vnd.apple.mpegurl' };
        process.nextTick(() => {
          cb(stream);
          stream.end('#EXTM3U\n#EXTINF:6.0,\nhttps://secure-cdn.example.com/seg1.ts\n#EXT-X-ENDLIST\n');
        });
      };
      return req;
    },
  };

  const proxy = createVideoProxy({ proxyUrl: 'http://user:pass@127.0.0.1:7890', requestClients: mockClients });

  // 1. HTTP m3u8 经代理转发（带 Proxy-Authorization）并重写分片地址
  const httpSess = proxy.createSession({
    sourceId: 's-proxy',
    url: 'http://cdn.example.com/live/list.m3u8',
    allowedHosts: ['cdn.example.com'],
  });
  const req1 = new EventEmitter();
  req1.method = 'GET';
  req1.headers = {};
  const res1 = makeMockRes();
  await proxy.handle(req1, res1, new URL('http://127.0.0.1/v1/video/hls?sid=' + httpSess.sessionId), 'tok');
  assert.equal(res1.statusCode, 200);
  assert.ok(res1.text().includes('/v1/video/hls?token=tok&sid=' + httpSess.sessionId));
  assert.equal(seen[0].type, 'http');
  assert.equal(seen[0].path, 'http://cdn.example.com/live/list.m3u8');
  assert.equal(seen[0].auth, 'Basic dXNlcjpwYXNz');

  // 2. HTTPS m3u8 经 CONNECT + TLS 隧道拉取成功
  const httpsSess = proxy.createSession({
    sourceId: 's-proxy',
    url: 'https://secure-cdn.example.com/live/list.m3u8',
    allowedHosts: ['secure-cdn.example.com'],
  });
  const req2 = new EventEmitter();
  req2.method = 'GET';
  req2.headers = {};
  const res2 = makeMockRes();
  await proxy.handle(req2, res2, new URL('http://127.0.0.1/v1/video/hls?sid=' + httpsSess.sessionId), 'tok');
  assert.equal(res2.statusCode, 200);
  assert.ok(seen.some((x) => x.type === 'connect' && x.path === 'secure-cdn.example.com:443' && x.auth === 'Basic dXNlcjpwYXNz'));
  assert.ok(seen.some((x) => x.type === 'tls' && x.servername === 'secure-cdn.example.com'));
  assert.ok(res2.text().includes('/v1/video/hls?token=tok&sid=' + httpsSess.sessionId));

  // 3. CONNECT 407 拒绝时干净返回 502 错误
  rejectConnect = true;
  const req3 = new EventEmitter();
  req3.method = 'GET';
  req3.headers = {};
  const res3 = makeMockRes();
  await proxy.handle(req3, res3, new URL('http://127.0.0.1/v1/video/hls?sid=' + httpsSess.sessionId), 'tok');
  assert.equal(res3.statusCode, 502);
  assert.match(res3.json().error, /代理 CONNECT 失败：HTTP 407/);
});

test('SNIFF-1: allowSourceHost / /v1/video/sources/allow-host 与播放器一键加白重试', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-sniff-allow-'));
  const store = openStore(':memory:');
  const video = createVideo({ store, sourcesDir: tmpDir, enabled: true });
  const api = createApi({ store, token: 'tok', startedAt: Date.now(), version: 'test/1', video, videoEnabled: true });

  try {
    video.importSources([{
      schema: 'penguin.video.source/1',
      id: 'kk-sniff',
      name: '嗅探源',
      baseUrl: 'https://www.kk.example',
      allowedHosts: ['www.kk.example'],
      play: { mode: 'sniff' },
    }]);

    // 1. 拒绝私网/回环加入白名单
    for (const badHost of ['127.0.0.1', 'localhost', '192.168.1.10', '10.0.0.5', 'badhost']) {
      const reqBad = makeMockReq('POST', '/v1/video/sources/allow-host', { 'x-penguin-token': 'tok' }, { sourceId: 'kk-sniff', host: badHost });
      const resBad = makeMockRes();
      await api(reqBad, resBad);
      assert.equal(resBad.statusCode, 400);
    }

    // 2. 公网 CDN 域名加白成功并持久化落盘
    const reqOk = makeMockReq('POST', '/v1/video/sources/allow-host', { 'x-penguin-token': 'tok' }, { sourceId: 'kk-sniff', host: 'cdn.player.example' });
    const resOk = makeMockRes();
    await api(reqOk, resOk);
    assert.equal(resOk.statusCode, 200);
    const body = resOk.json();
    assert.equal(body.ok, true);
    assert.ok(body.allowedHosts.includes('cdn.player.example'));
    const diskJson = JSON.parse(fs.readFileSync(path.join(tmpDir, 'kk-sniff.json'), 'utf8'));
    assert.ok(diskJson.allowedHosts.includes('cdn.player.example'));

    // 3. 前端 views-video-player.js 沙盒：嗅探命中未加白域 -> 展示一键加白按钮 -> 点击后复用 pendingSniffHit 直接建会话
    const apiCalls = [];
    const postedMessages = [];
    const sandbox = {
      Math, Number, String, Boolean, Array, Object, JSON, Date, RegExp, Error, Promise, parseInt, parseFloat, isNaN, isFinite, encodeURIComponent,
      window: null,
      addEventListener: () => {},
      document: { activeElement: null, fullscreenElement: null, getElementById: () => null, querySelector: () => null, documentElement: { classList: { toggle: () => {} } } },
      chrome: { webview: { postMessage: (raw) => { try { postedMessages.push(JSON.parse(raw)); } catch { postedMessages.push(raw); } } } },
      fetch: async (url, opts) => {
        const parsedBody = opts && opts.body ? JSON.parse(opts.body) : null;
        apiCalls.push({ url, body: parsedBody });
        if (url.includes('/v1/video/sources/allow-host')) {
          return { status: 200, text: async () => JSON.stringify({ ok: true, host: parsedBody.host, sources: [] }) };
        }
        if (url.includes('/v1/video/session')) {
          return { status: 200, text: async () => JSON.stringify({ ok: true, sessionId: 's-new', proxyPath: '/v1/video/hls?sid=s-new', isHls: true }) };
        }
        if (url.includes('/v1/video/shield')) {
          return { status: 200, text: async () => JSON.stringify({ ok: true, sourceId: parsedBody && parsedBody.sourceId }) };
        }
        if (url.includes('/v1/video/play')) {
          return { status: 200, text: async () => JSON.stringify({ ok: true, mode: 'sniff', sourceId: parsedBody && parsedBody.sourceId, pageUrl: (parsedBody && parsedBody.episodeUrl) || 'https://www.kk.example/play/next.html', match: '\\.m3u8', timeoutMs: 25000, allowedHosts: ['www.kk.example'], headers: {} }) };
        }
        return { status: 200, text: async () => '{}' };
      },
    };
    sandbox.window = sandbox;
    vm.runInNewContext(read('ui/js/core.js'), sandbox);
    sandbox.PW.$ = () => null;
    sandbox.PW.esc = (s) => String(s || '');
    sandbox.PW.toast = () => {};
    sandbox.PW.log = () => {};
    sandbox.PW.renderVideo = () => {};
    vm.runInNewContext(read('ui/js/views-video-player.js'), sandbox);

    const PW = sandbox.PW;
    PW.S.core = { ready: true, baseUrl: 'http://127.0.0.1:4680', token: 'tok' };
    PW.ui.video.detail = { sourceId: 'kk-sniff', detailId: '1', name: '测试剧' };
    PW.ui.video.sniffReqId = 'req-s1';
    PW.ui.video.sniffing = true;

    PW.handleVideoSniffResult({
      reqId: 'req-s1',
      ok: false,
      url: 'https://cdn.player.example/stream.m3u8',
      contentType: 'application/vnd.apple.mpegurl',
      headers: { Referer: 'https://jx.example/', Cookie: 'tk=1' },
      blockedHost: 'cdn.player.example',
      error: '检测到播放域名 cdn.player.example 未在白名单中',
    });

    assert.equal(PW.ui.video.blockedHost, 'cdn.player.example');
    assert.ok(PW.videoPlayerStageHtml().includes('data-video-player="allowBlockedHost"'));

    PW.handleVideoPlayerClick({ dataset: { videoPlayer: 'allowBlockedHost' } });
    await new Promise((r) => setTimeout(r, 25));

    assert.ok(apiCalls.some((c) => c.url.includes('/v1/video/sources/allow-host') && c.body.host === 'cdn.player.example'));
    const sessCall = apiCalls.find((c) => c.url.includes('/v1/video/session'));
    assert.ok(sessCall, '点击加白后应直接复用 pendingSniffHit 建会话秒播');
    assert.equal(sessCall.body.url, 'https://cdn.player.example/stream.m3u8');
    assert.equal(sessCall.body.headers.Cookie, 'tk=1');
    assert.equal(PW.ui.video.sessionId, 's-new');

    // 4. 嗅探触发人机验证 -> 展示可见窗口过盾/嗅探与切下一线路按钮 -> 点击 sniffShield 直接发 interactive=true videoSniff
    PW.ui.video.detail = {
      sourceId: 'kk-sniff',
      detailId: '1',
      name: '测试剧',
      lines: ['地址2', 'FF无广'],
      episodes: [
        [{ name: '第1集', url: 'https://www.kk.example/play/1-1.html' }],
        [{ name: '第1集', url: 'https://www.kk.example/play/6-1.html' }],
      ],
    };
    PW.ui.video.lineIndex = 0;
    PW.ui.video.epIndex = 0;
    PW.ui.video.sniffLastReq = {
      sourceId: 'kk-sniff',
      pageUrl: 'https://www.kk.example/play/1-1.html',
      match: '\\.m3u8',
      timeoutMs: 25000,
      allowedHosts: ['www.kk.example'],
      headers: {},
    };
    PW.ui.video.sniffReqId = 'req-ch';
    PW.ui.video.sniffPageUrl = 'https://www.kk.example/play/1-1.html';
    PW.ui.video.sniffing = true;
    PW.handleVideoSniffResult({
      reqId: 'req-ch',
      ok: false,
      challengeRequired: true,
      error: '播放页触发人机验证（人机验证），请点击「可见窗口过盾/嗅探」',
    });
    assert.equal(PW.ui.video.sniffChallenge, true);
    const stageHtml = PW.videoPlayerStageHtml();
    assert.ok(stageHtml.includes('data-video-player="sniffShield"'));
    assert.ok(stageHtml.includes('data-video-player="nextLine"'));

    postedMessages.length = 0;
    PW.handleVideoPlayerClick({ dataset: { videoPlayer: 'sniffShield' } });
    const interactiveCmd = postedMessages.find((m) => m && m.cmd === 'videoSniff');
    assert.ok(interactiveCmd, '点击 sniffShield 应发送 videoSniff 指令');
    assert.equal(interactiveCmd.interactive, true);
    assert.equal(interactiveCmd.timeoutMs, 120000);
    assert.equal(interactiveCmd.sourceId, 'kk-sniff');
    assert.equal(interactiveCmd.pageUrl, 'https://www.kk.example/play/1-1.html');
    assert.equal(PW.ui.video.sniffing, true);
    assert.equal(PW.ui.video.sniffInteractive, true);

    // 5. lastSniffHit 复用：二级 HLS 切片域名拦截放行后免二次嗅探直建会话
    PW.handleVideoSniffResult({
      reqId: PW.ui.video.sniffReqId,
      ok: true,
      url: 'https://cdn.player.example/master.m3u8',
      contentType: 'application/vnd.apple.mpegurl',
      headers: { Cookie: 'ck=2' },
    });
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(PW.ui.video.lastSniffHit.url, 'https://cdn.player.example/master.m3u8');

    apiCalls.length = 0;
    PW.ui.video.blockedHost = 'ts.cdn.example';
    PW.ui.video.pendingSniffHit = null;
    PW.handleVideoPlayerClick({ dataset: { videoPlayer: 'allowBlockedHost' } });
    await new Promise((r) => setTimeout(r, 25));
    assert.ok(apiCalls.some((c) => c.url.includes('/v1/video/sources/allow-host') && c.body.host === 'ts.cdn.example'));
    const replaySess = apiCalls.find((c) => c.url.includes('/v1/video/session'));
    assert.ok(replaySess, '加白二级切片域名后应直接复用 lastSniffHit 建会话');
    assert.equal(replaySess.body.url, 'https://cdn.player.example/master.m3u8');

    // 6. 切下一线路按钮：lineIndex 从 0 切换到 1 并触发 /v1/video/play
    apiCalls.length = 0;
    PW.handleVideoPlayerClick({ dataset: { videoPlayer: 'nextLine' } });
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(PW.ui.video.lineIndex, 1);
    const nextPlayCall = apiCalls.find((c) => c.url.includes('/v1/video/play'));
    assert.ok(nextPlayCall && nextPlayCall.body.lineIndex === 1);
  } finally {
    video.close();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('SNIFF-2: C# 5 语法红线、WebView2 桥接/嗅探静态契约与前端 <= 850 行红线', () => {
  for (const rel of ['src/ReaderWebViewBridge.cs', 'src/VideoSniffer.cs', 'src/MainWindow.Video.cs']) {
    const src = read(rel);
    const stripped = src
      .replace(/\/\/.*$/gm, '')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/"(?:\\.|[^"\\])*"/g, '""');
    assert.ok(!/\$""/.test(stripped), rel + ' 严禁 C# 6 字符串插值');
    assert.ok(!/\?\./.test(stripped), rel + ' 严禁 C# 6 ?. 运算符');
    assert.ok(!/\?\?=/.test(stripped), rel + ' 严禁 C# 8 ??= 运算符');
    assert.ok(!/\bout\s+var\b/.test(stripped), rel + ' 严禁 C# 7 out var');
    assert.ok(!/UseShellExecute\s*=\s*true/i.test(src), rel + ' 严禁 UseShellExecute=true');
    assert.ok(!/\bMessageBox\.Show\b/.test(src), rel + ' 严禁裸 MessageBox.Show');
  }

  const bridgeCs = read('src/ReaderWebViewBridge.cs');
  assert.ok(bridgeCs.includes('CaptureTcs'), 'ReaderWebViewBridge.cs 应包含 CaptureTcs 主文档即停');
  assert.ok(bridgeCs.includes('core.Stop()'), 'ReaderWebViewBridge.cs 应主动 Stop 丢弃慢广告子资源');
  assert.ok(bridgeCs.includes('OffscreenIdleSeconds = 180'), 'OffscreenIdleSeconds 应提升至 180s');

  const snifferCs = read('src/VideoSniffer.cs');
  for (const sym of [
    'LooksLikeM3u8Bytes',
    'CookieManager.GetCookiesAsync',
    'AddScriptToExecuteOnDocumentCreatedAsync',
    'IsPrivateOrLoopbackHost',
    'CompleteWithCapturedStreamAsync',
    'ChallengeRequired',
    'IsWrapperParserUrl',
    'HasMediaContentDisposition',
    'IsLargeRangeMediaStream',
    'IsHumanVerifyTitle',
    '__pwSniffBridge',
    'video: sniff timeout',
    'player_aaaa',
    'BuildTimeoutDomDiagScript',
    'pendingReqs',
    'win.Width = 1280;',
    'loading',
    'FrameCreated',
    'Interactive',
    '__pwSniffChallenge',
    'refPolicy',
  ]) {
    assert.ok(snifferCs.includes(sym), 'VideoSniffer.cs missing ' + sym);
  }
  assert.ok(!snifferCs.includes('wrappedFetch') && !snifferCs.includes('wrappedOpen'), 'VideoSniffer.cs 不得篡改 fetch/XHR 原型');
  const mainVideoCs = read('src/MainWindow.Video.cs');
  assert.ok(mainVideoCs.includes('msg["challengeRequired"] = res.ChallengeRequired;'));
  assert.ok(mainVideoCs.includes('req.Interactive = Bool(message, "interactive");'));

  const uiDir = path.join(ROOT, 'ui', 'js');
  for (const file of fs.readdirSync(uiDir).filter((f) => /^views-.*\.js$/i.test(f))) {
    const lines = fs.readFileSync(path.join(uiDir, file), 'utf8').split(/\r?\n/).length;
    assert.ok(lines <= 850, `ui/js/${file} 超出 850 行红线 (${lines} 行)`);
  }
});
