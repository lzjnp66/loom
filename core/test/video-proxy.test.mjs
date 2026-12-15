import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createVideoProxy, filterM3u8Ads, rewriteM3u8 } from '../video-proxy.mjs';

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
        const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
        this.body = Buffer.concat([this.body, b]);
      }
    },
    text() { return this.body.toString('utf8'); },
    json() { return JSON.parse(this.text()); },
  };
}

function makeMockReq(method = 'GET', headers = {}) {
  const req = new EventEmitter();
  req.method = method;
  req.headers = headers;
  return req;
}

test('filterM3u8Ads 剔除 #EXT-X-DISCONTINUITY 夹心插播广告与 patterns 命中切片', () => {
  const m3u8 = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    '#EXT-X-TARGETDURATION:10',
    '#EXTINF:10.0,',
    'https://cdn.example.com/movie/seg1.ts',
    '#EXTINF:10.0,',
    'https://cdn.example.com/movie/seg2.ts',
    '#EXTINF:10.0,',
    'https://cdn.example.com/movie/seg3.ts',
    '#EXT-X-DISCONTINUITY',
    '#EXTINF:5.0,',
    'https://ad.example.com/promo/ad1.ts',
    '#EXTINF:5.0,',
    'https://ad.example.com/promo/ad2.ts',
    '#EXT-X-DISCONTINUITY',
    '#EXTINF:10.0,',
    'https://cdn.example.com/movie/seg4.ts',
    '#EXTINF:10.0,',
    'https://cdn.example.com/movie/seg5.ts',
    '#EXT-X-ENDLIST',
  ].join('\n');

  const res = filterM3u8Ads(m3u8, 'https://cdn.example.com/movie/index.m3u8', {
    discontinuity: true,
    patterns: [],
  });
  assert.equal(res.removedCount, 2);
  assert.equal(res.removedDurationSec, 10);
  assert.ok(!res.text.includes('ad1.ts'));
  assert.ok(!res.text.includes('ad2.ts'));
  assert.ok(res.text.includes('seg1.ts'));
  assert.ok(res.text.includes('seg4.ts'));

  const patRes = filterM3u8Ads(m3u8, 'https://cdn.example.com/movie/index.m3u8', {
    discontinuity: false,
    patterns: ['/promo/'],
  });
  assert.equal(patRes.removedCount, 2);
  assert.ok(!patRes.text.includes('ad1.ts'));
});

test('rewriteM3u8 改写分片/KEY/MAP/Master 变体，且校验白名单拦截越界 CDN', () => {
  const media = [
    '#EXTM3U',
    '#EXT-X-KEY:METHOD=AES-128,URI="keys/k.key"',
    '#EXT-X-MAP:URI="/init/mp4.m4s"',
    '#EXTINF:6.0,',
    'seg01.ts',
    '#EXT-X-ENDLIST',
  ].join('\n');

  const out = rewriteM3u8(media, 'https://v.cdn.example.com/stream/index.m3u8', {
    proxyPrefix: '/v1/video/hls?token=tok&sid=s1',
    allowedHosts: ['*.cdn.example.com'],
    sourceId: 's-demo',
  });

  assert.ok(out.text.includes('URI="/v1/video/hls?token=tok&sid=s1&u=' + encodeURIComponent('https://v.cdn.example.com/stream/keys/k.key') + '"'));
  assert.ok(out.text.includes('URI="/v1/video/hls?token=tok&sid=s1&u=' + encodeURIComponent('https://v.cdn.example.com/init/mp4.m4s') + '"'));
  assert.ok(out.text.includes('/v1/video/hls?token=tok&sid=s1&u=' + encodeURIComponent('https://v.cdn.example.com/stream/seg01.ts')));

  const badMedia = '#EXTM3U\n#EXTINF:5.0,\nhttps://rogue-cdn.bad.net/seg.ts\n#EXT-X-ENDLIST';
  assert.throws(
    () => rewriteM3u8(badMedia, 'https://v.cdn.example.com/index.m3u8', {
      proxyPrefix: '/v1/video/hls?token=tok&sid=s1',
      allowedHosts: ['*.cdn.example.com'],
      sourceId: 's-demo',
    }),
    (err) => err.code === 'HOST_BLOCKED' && err.blockedHost === 'rogue-cdn.bad.net'
  );
});

test('createVideoProxy：会话头隔离、302 跳转拦截、m3u8 越界分片返回 403、Range 透传', async () => {
  let seenReqHeaders = null;
  const proxy = createVideoProxy({
    transport: async (target, opts) => {
      seenReqHeaders = opts.headers;
      if (target === 'https://cdn.example.com/play.m3u8') {
        return {
          statusCode: 200,
          headers: { 'content-type': 'application/vnd.apple.mpegurl' },
          body: '#EXTM3U\n#EXTINF:5.0,\nhttps://cdn.example.com/chunk1.ts\n#EXT-X-ENDLIST',
        };
      }
      if (target === 'https://cdn.example.com/bad-list.m3u8') {
        return {
          statusCode: 200,
          headers: { 'content-type': 'application/vnd.apple.mpegurl' },
          body: '#EXTM3U\n#EXTINF:5.0,\nhttps://blocked.evil.org/chunk.ts\n#EXT-X-ENDLIST',
        };
      }
      if (target === 'https://cdn.example.com/redirect-out') {
        return { statusCode: 302, headers: { location: 'https://blocked.evil.org/video.mp4' }, body: '' };
      }
      if (target === 'https://cdn.example.com/chunk1.ts') {
        return {
          statusCode: 206,
          headers: { 'content-type': 'video/mp2t', 'content-range': 'bytes 0-3/10' },
          body: Buffer.from([1, 2, 3, 4]),
        };
      }
      return { statusCode: 404, headers: {}, body: '' };
    },
  });

  // 1. 会话 URL 不含敏感请求头，但上游收到 Cookie / Referer
  const sess = proxy.createSession({
    sourceId: 'src1',
    url: 'https://cdn.example.com/play.m3u8',
    headers: { Referer: 'https://www.example.com/', Cookie: 'secret_sess=xyz' },
    allowedHosts: ['*.example.com'],
  });
  assert.ok(!sess.proxyPath.includes('secret_sess'));
  assert.ok(!sess.proxyPath.includes('Referer'));

  const res1 = makeMockRes();
  await proxy.handle(makeMockReq('GET'), res1, new URL('http://127.0.0.1' + sess.proxyPath), 'tok');
  assert.equal(res1.statusCode, 200);
  assert.equal(seenReqHeaders.cookie, 'secret_sess=xyz');
  assert.equal(seenReqHeaders.referer, 'https://www.example.com/');
  assert.ok(res1.text().includes('/v1/video/hls?token=tok&sid=' + sess.sessionId));

  // 2. 分片 Range 透传 206
  const resSeg = makeMockRes();
  await proxy.handle(
    makeMockReq('GET', { range: 'bytes=0-3' }),
    resSeg,
    new URL(`http://127.0.0.1${sess.proxyPath}&u=${encodeURIComponent('https://cdn.example.com/chunk1.ts')}`),
    'tok'
  );
  assert.equal(resSeg.statusCode, 206);
  assert.equal(resSeg.headers['content-range'], 'bytes 0-3/10');
  assert.equal(seenReqHeaders.range, 'bytes=0-3');

  // 3. m3u8 内部引用越界域名 -> 403 + blockedHost
  const resBadList = makeMockRes();
  await proxy.handle(
    makeMockReq('GET'),
    resBadList,
    new URL(`http://127.0.0.1${sess.proxyPath}&u=${encodeURIComponent('https://cdn.example.com/bad-list.m3u8')}`),
    'tok'
  );
  assert.equal(resBadList.statusCode, 403);
  assert.equal(resBadList.json().blockedHost, 'blocked.evil.org');

  // 4. 302 跳越界域名 -> 403 + blockedHost
  const res302 = makeMockRes();
  await proxy.handle(
    makeMockReq('GET'),
    res302,
    new URL(`http://127.0.0.1${sess.proxyPath}&u=${encodeURIComponent('https://cdn.example.com/redirect-out')}`),
    'tok'
  );
  assert.equal(res302.statusCode, 403);
  assert.equal(res302.json().blockedHost, 'blocked.evil.org');
});

test('filterM3u8Ads 为同组 patterns 广告剔除切点插入 #EXT-X-DISCONTINUITY', () => {
  const m3u8 = [
    '#EXTM3U',
    '#EXT-X-TARGETDURATION:6',
    '#EXTINF:6.0,',
    'https://cdn.example.com/v/seg1.ts',
    '#EXTINF:5.0,',
    'https://cdn.example.com/promo/ad1.ts',
    '#EXTINF:6.0,',
    'https://cdn.example.com/v/seg2.ts',
    '#EXT-X-ENDLIST',
  ].join('\n');

  const res = filterM3u8Ads(m3u8, 'https://cdn.example.com/v/index.m3u8', {
    discontinuity: false,
    patterns: ['/promo/'],
  });
  assert.equal(res.removedCount, 1);
  assert.ok(res.text.includes('#EXT-X-DISCONTINUITY'), 'removed segment gap should insert discontinuity');
});

test('createVideoProxy：收到响应头后清除建连超时，并在上游中断/下游关闭时清理流', async () => {
  const setTimeouts = [];
  let destroyedCount = 0;
  let fakeUpstream = null;

  const proxy = createVideoProxy({
    proxyUrl: '',
    requestClients: {
      httpRequest: (_url, _opts, cb) => {
        const callback = typeof _opts === 'function' ? _opts : cb;
        const req = new EventEmitter();
        req.setTimeout = (ms) => { setTimeouts.push(ms); };
        req.destroy = () => {};
        req.end = () => {
          fakeUpstream = new EventEmitter();
          fakeUpstream.statusCode = 200;
          fakeUpstream.headers = { 'content-type': 'video/mp4', 'content-length': '1000' };
          fakeUpstream.resume = () => {};
          fakeUpstream.destroy = () => { destroyedCount++; };
          fakeUpstream.pipe = (dest) => { fakeUpstream._piped = dest; };
          callback(fakeUpstream);
        };
        return req;
      },
    },
  });

  const sess = proxy.createSession({
    sourceId: 'src-live',
    url: 'http://media.example.com/movie.mp4',
    allowedHosts: ['media.example.com'],
  });

  const downRes = Object.assign(new EventEmitter(), {
    statusCode: 0,
    headers: {},
    writableEnded: false,
    destroyed: false,
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    writeHead(s) { this.statusCode = s; },
    end() { this.writableEnded = true; },
    destroy() { this.destroyed = true; },
  });

  await proxy.handle(makeMockReq('GET'), downRes, new URL('http://127.0.0.1' + sess.proxyPath), 'tok');
  assert.deepEqual(setTimeouts, [15000, 0], 'connect timeout must be cleared once response headers arrive');

  fakeUpstream.emit('error', new Error('ECONNRESET'));
  assert.equal(downRes.destroyed, true, 'upstream error should destroy downstream response');

  downRes.writableEnded = false;
  downRes.emit('close');
  assert.equal(destroyedCount, 1, 'downstream close before end should destroy upstream stream');
});
