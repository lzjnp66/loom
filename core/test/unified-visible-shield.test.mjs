/**
 * 统一可见过盾窗口（Unified Visible Shield）自动化回归测试：
 *   1. webview-fetch.mjs：首次撞盾发 directShield:true、已过盾域发 directShield:false、Cookie 失效自动清理缓存；
 *   2. video.search：单源搜索传 interactive:true + directShield:true，多源搜索传 interactive:false + directShield:true；
 *   3. reader-proxy.mjs：未过盾图床撞盾传 interactive:true + directShield:true，已过盾图床保持 interactive:false + directShield:false；
 *   4. views-video.js + views-video-player.js 沙盒：收到 videoSniffPromoted 保持静默并显示「显示嗅探窗口」按钮，点击后发 showSniffWindow；
 *   5. C# 5 语法红线与统一可见过盾窗静态契约（CreateVisibleShieldWindow / DirectShield / RecentPassedSeconds / PromoteToInteractiveOnUi / InteractivePromoted / 严禁 .click()）及 ui/js/views-*.js <= 850 行。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';

import { openStore } from '../store.mjs';
import { createWebViewBridge } from '../webview-fetch.mjs';
import { createVideo } from '../video.mjs';
import { createReaderProxy } from '../reader-proxy.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');

function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

function makeMockReq(method, url) {
  const req = new EventEmitter();
  req.method = method;
  req.url = url;
  req.headers = {};
  return req;
}

function makeMockRes() {
  const chunks = [];
  const headers = {};
  return {
    statusCode: 200,
    headers,
    setHeader(k, v) { headers[String(k).toLowerCase()] = v; },
    writeHead(sc, h) {
      this.statusCode = sc;
      if (h) for (const [k, v] of Object.entries(h)) this.setHeader(k, v);
    },
    end(b) { if (b) chunks.push(Buffer.isBuffer(b) ? b : Buffer.from(String(b))); },
    text() { return Buffer.concat(chunks).toString('utf8'); },
  };
}

function makeVideoSource(id, host) {
  return {
    schema: 'penguin.video.source/1',
    id,
    name: '测试影视-' + id,
    enabled: true,
    baseUrl: 'https://' + host,
    allowedHosts: [host],
    headers: {},
    search: {
      url: '{{baseUrl}}/search?wd={{key}}&pg={{page}}',
      list: '.item',
      name: 'a@text',
      detailId: 'a@href',
    },
    detail: {
      url: '{{baseUrl}}/detail/{{detailId}}',
      name: 'h1@text',
      lines: ['默认'],
      episodes: [['第1集${{baseUrl}}/play/1.m3u8']],
    },
  };
}

test('UNIFIED-SHIELD-1: webview-fetch directShield 路由与过期清理', async () => {
  const payloads = [];
  let forceExpire = false;

  const bridge = createWebViewBridge({
    url: 'http://127.0.0.1:45688/fetch',
    token: 'tok-u1',
    requestImpl: async (payload) => {
      payloads.push(payload);
      if (forceExpire) {
        return {
          ok: false,
          statusCode: 403,
          url: payload.url,
          headers: { server: 'cloudflare', 'cf-mitigated': 'challenge' },
          bodyBase64: Buffer.from('<title>Just a moment...</title>', 'utf8').toString('base64'),
          cfChallenge: true,
        };
      }
      return {
        ok: true,
        statusCode: 200,
        url: payload.url,
        headers: { 'content-type': 'text/html; charset=utf-8' },
        bodyBase64: Buffer.from('<html><body>ok</body></html>', 'utf8').toString('base64'),
        cfChallenge: false,
      };
    },
  });

  // 1. 直连首次撞盾 -> directShield:true
  const first = await bridge.fetchWithShield({
    url: 'https://cf-unified.example/page/1',
    allowedHosts: ['cf-unified.example'],
    sourceId: 's1',
    interactive: true,
    fetchAllowedFn: async () => ({
      url: 'https://cf-unified.example/page/1',
      statusCode: 403,
      headers: { server: 'cloudflare', 'cf-mitigated': 'challenge' },
      body: '<title>Just a moment...</title>',
    }),
  });
  assert.equal(first.statusCode, 200);
  assert.equal(payloads.length, 1);
  assert.equal(payloads[0].directShield, true);
  assert.equal(payloads[0].interactive, true);
  assert.equal(bridge.isHostShielded('cf-unified.example'), true);

  // 2. 已过盾域二次请求 -> directShield:false
  const second = await bridge.fetchWithShield({
    url: 'https://cf-unified.example/page/2',
    allowedHosts: ['cf-unified.example'],
    sourceId: 's1',
    interactive: true,
    fetchAllowedFn: async () => { throw new Error('不应走直连'); },
  });
  assert.equal(second.statusCode, 200);
  assert.equal(payloads.length, 2);
  assert.equal(payloads[1].directShield, false);

  // 3. Cookie 过期再次返回 cfChallenge -> 清除 shieldedHosts 缓存
  forceExpire = true;
  const expired = await bridge.fetchWithShield({
    url: 'https://cf-unified.example/page/3',
    allowedHosts: ['cf-unified.example'],
    sourceId: 's1',
    interactive: false,
    fetchAllowedFn: async () => { throw new Error('不应走直连'); },
  });
  assert.equal(expired.cfChallenge, true);
  assert.equal(bridge.isHostShielded('cf-unified.example'), false);
});

test('UNIFIED-SHIELD-2: video.search 单源弹可见窗、多源后台静默', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-u-vid-'));
  const store = openStore(':memory:');
  const payloads = [];

  const bridge = createWebViewBridge({
    url: 'http://127.0.0.1:45689/fetch',
    token: 'tok-u2',
    requestImpl: async (payload) => {
      payloads.push(payload);
      const html = '<div class="item"><a href="/detail/1">片名</a></div>';
      return {
        ok: true,
        statusCode: 200,
        url: payload.url,
        headers: { 'content-type': 'text/html; charset=utf-8' },
        bodyBase64: Buffer.from(html, 'utf8').toString('base64'),
        cfChallenge: false,
      };
    },
  });

  const transport = async (targetUrl) => ({
    statusCode: 200,
    headers: { 'content-type': 'text/html; charset=utf-8' },
    body: '<title>人机验证</title>',
    url: targetUrl,
  });

  fs.writeFileSync(path.join(tmpDir, 'v1.json'), JSON.stringify(makeVideoSource('v1', 'v1.cf.example')), 'utf8');
  fs.writeFileSync(path.join(tmpDir, 'v2.json'), JSON.stringify(makeVideoSource('v2', 'v2.cf.example')), 'utf8');

  const video = createVideo({
    store,
    sourcesDir: tmpDir,
    enabled: true,
    transport,
    webviewBridge: bridge,
  });

  try {
    // 单源搜索 -> interactive:true + directShield:true
    payloads.length = 0;
    const singleRes = await video.search({ query: '星际', sourceIds: ['v1'] });
    assert.equal(singleRes.ok, true);
    assert.equal(payloads.length, 1);
    assert.equal(payloads[0].interactive, true);
    assert.equal(payloads[0].directShield, true);

    // 多源并发搜索（清理已记忆态后验证未过盾分支） -> interactive:false + directShield:true
    bridge.clearHostShielded('v1.cf.example');
    payloads.length = 0;
    const multiRes = await video.search({ query: '星际' });
    assert.equal(multiRes.ok, true);
    assert.equal(payloads.length, 2);
    assert.ok(payloads.every((p) => p.interactive === false && p.directShield === true));
  } finally {
    video.close();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('UNIFIED-SHIELD-3: reader-proxy 未过盾图床撞盾走可见窗、已过盾图床静默走桥', async () => {
  const payloads = [];
  const bridge = createWebViewBridge({
    url: 'http://127.0.0.1:45690/fetch',
    token: 'tok-u3',
    requestImpl: async (payload) => {
      payloads.push(payload);
      return {
        ok: true,
        statusCode: 200,
        url: payload.url,
        headers: { 'content-type': 'image/png' },
        bodyBase64: Buffer.from('PNG_OK', 'utf8').toString('base64'),
        cfChallenge: false,
      };
    },
  });

  const proxy = createReaderProxy({
    getSource: () => ({
      source: {
        id: 'comic-u',
        name: '测试漫画',
        allowedHosts: ['img1.cf.example', 'img2.cf.example'],
        headers: {},
      },
    }),
    webviewBridge: bridge,
    transport: async () => ({
      statusCode: 403,
      headers: { server: 'cloudflare', 'cf-mitigated': 'challenge' },
      body: Buffer.from('<title>Just a moment...</title>', 'utf8'),
    }),
  });

  // 1. 未过盾图床直连撞盾 -> 改走可见窗 (interactive:true, directShield:true)
  const req1 = makeMockReq('GET', '/v1/reader/image?sourceId=comic-u&url=' + encodeURIComponent('https://img1.cf.example/1.png'));
  const res1 = makeMockRes();
  await proxy.handleImageProxy(req1, res1, new URL('http://127.0.0.1' + req1.url));
  assert.equal(res1.statusCode, 200);
  assert.equal(res1.text(), 'PNG_OK');
  assert.equal(payloads.length, 1);
  assert.equal(payloads[0].interactive, true);
  assert.equal(payloads[0].directShield, true);

  // 2. 已过盾图床 -> 保持静默走桥 (interactive:false, directShield:false)
  bridge.markHostShielded('img2.cf.example', 'comic-u');
  const proxyNoTransport = createReaderProxy({
    getSource: () => ({
      source: {
        id: 'comic-u',
        name: '测试漫画',
        allowedHosts: ['img2.cf.example'],
        headers: {},
      },
    }),
    webviewBridge: bridge,
  });
  const req2 = makeMockReq('GET', '/v1/reader/image?sourceId=comic-u&url=' + encodeURIComponent('https://img2.cf.example/2.png'));
  const res2 = makeMockRes();
  await proxyNoTransport.handleImageProxy(req2, res2, new URL('http://127.0.0.1' + req2.url));
  assert.equal(res2.statusCode, 200);
  assert.equal(payloads.length, 2);
  assert.equal(payloads[1].interactive, false);
  assert.equal(payloads[1].directShield, false);
});

test('UNIFIED-SHIELD-4: 前端 views-video + views-video-player 处理 videoSniffPromoted 与按需显示按钮', () => {
  const box = { innerHTML: '' };
  let renderCount = 0;
  const sentMsgs = [];
  const sandbox = {
    Math, Number, String, Boolean, Array, Object, JSON, Date, RegExp, Error, Promise,
    parseInt, parseFloat, isNaN, isFinite, encodeURIComponent,
    window: null,
    addEventListener: () => {},
    document: {
      activeElement: null,
      fullscreenElement: null,
      getElementById: (id) => (id === 'content' ? box : null),
      querySelector: () => null,
      documentElement: { classList: { toggle: () => {} } },
    },
    chrome: { webview: { postMessage: (raw) => sentMsgs.push(JSON.parse(raw)) } },
    fetch: async () => ({ status: 200, text: async () => '{}' }),
  };
  sandbox.window = sandbox;
  vm.runInNewContext(read('ui/js/core.js'), sandbox);
  sandbox.PW.$ = (id) => (id === 'content' ? box : null);
  sandbox.PW.esc = (s) => String(s || '');
  sandbox.PW.toast = () => {};
  sandbox.PW.log = () => {};
  sandbox.PW.switchHtml = () => '';
  vm.runInNewContext(read('ui/js/views-video.js'), sandbox);
  const origRenderVideo = sandbox.PW.renderVideo;
  sandbox.PW.renderVideo = () => {
    renderCount++;
    if (origRenderVideo) origRenderVideo();
  };
  vm.runInNewContext(read('ui/js/views-video-player.js'), sandbox);

  const PW = sandbox.PW;
  PW.ui.view = 'video';
  PW.ui.video.detail = { sourceId: 'kk', detailId: 'd1' };
  PW.ui.video.sniffReqId = 'sniff-promo-1';
  PW.ui.video.sniffing = true;
  PW.ui.video.sniffInteractive = false;
  PW.ui.video.sniffChallenge = false;

  const handled = PW.handleVideoMessage({
    type: 'videoSniffPromoted',
    reqId: 'sniff-promo-1',
    reason: '人机验证',
  });
  assert.equal(handled, true);
  assert.equal(PW.ui.video.sniffChallenge, true);
  assert.equal(PW.ui.video.sniffInteractive, false);
  assert.ok(renderCount >= 1);

  const silentHtml = PW.videoPlayerStageHtml();
  assert.ok(silentHtml.includes('显示嗅探窗口') && silentHtml.includes('data-video-player="sniffShield"'));

  sentMsgs.length = 0;
  assert.equal(PW.handleVideoPlayerClick({ dataset: { videoPlayer: 'sniffShield' } }), true);
  assert.equal(PW.ui.video.sniffInteractive, true);
  assert.ok(sentMsgs.some((m) => m.cmd === 'video' && m.action === 'showSniffWindow' && m.reqId === 'sniff-promo-1'));
  const revealedHtml = PW.videoPlayerStageHtml();
  assert.ok(revealedHtml.includes('已显示嗅探窗口'));
});

test('UNIFIED-SHIELD-5: C# 5 红线、统一可见窗静态契约与 ui/js/views-*.js <= 850 行', () => {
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
    assert.ok(!/\bnameof\s*\(/.test(stripped), rel + ' 严禁 C# 6 nameof');
    assert.ok(!/UseShellExecute\s*=\s*true/i.test(src), rel + ' 严禁 UseShellExecute=true');
    assert.ok(!/\bMessageBox\.Show\b/.test(src), rel + ' 严禁裸 MessageBox.Show');
  }

  const bridgeCs = read('src/ReaderWebViewBridge.cs');
  for (const sym of [
    'VisibleShieldWindowParts',
    'CreateVisibleShieldWindow',
    'DirectShield',
    'RecentPassedSeconds',
    'RecordRecentPassed',
    'IsRecentlyPassed',
  ]) {
    assert.ok(bridgeCs.includes(sym), 'ReaderWebViewBridge.cs missing ' + sym);
  }
  assert.ok(!/\.click\s*\(/i.test(bridgeCs), 'ReaderWebViewBridge.cs 严禁自动点击验证码');

  const snifferCs = read('src/VideoSniffer.cs');
  for (const sym of [
    'InteractivePromoted',
    'PromoteToInteractiveOnUi',
    'ShowCurrentWindow',
    'ReaderWebViewBridge.CreateVisibleShieldWindow',
    'cf-mitigated',
  ]) {
    assert.ok(snifferCs.includes(sym), 'VideoSniffer.cs missing ' + sym);
  }

  const mainVideoCs = read('src/MainWindow.Video.cs');
  assert.ok(mainVideoCs.includes('InteractivePromoted += OnVideoSniffPromoted'));
  assert.ok(mainVideoCs.includes('"videoSniffPromoted"'));
  assert.ok(mainVideoCs.includes('"showSniffWindow"'));

  const uiDir = path.join(ROOT, 'ui', 'js');
  for (const file of fs.readdirSync(uiDir).filter((f) => /^views-.*\.js$/i.test(f))) {
    const lines = fs.readFileSync(path.join(uiDir, file), 'utf8').split(/\r?\n/).length;
    assert.ok(lines <= 850, `ui/js/${file} 超出 850 行红线 (${lines} 行)`);
  }
});
